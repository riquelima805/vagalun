'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'));
for (const f of ['functions.js', 'egress.js']) fs.copyFileSync(path.join(__dirname, f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'mime.js'), "exports.guess = () => 'text/plain';");
fs.writeFileSync(path.join(tmp, 'rateLimit.js'), "exports.rateLimited = () => false; exports.clientIp = () => '203.0.113.9';");
fs.writeFileSync(path.join(tmp, 'content.js'), 'exports.getRelayClient = async () => globalThis.__relay;');
fs.writeFileSync(path.join(tmp, 'functionsSign.js'), "exports.signInvoke = (b, qs, body) => ({ ...b, qs, reqId: require('crypto').randomUUID(), sig: 'x' }); exports.signDeploy = (h) => ({ ...h, sig: 'x' }); exports.pubkey = () => 'PK';");
Object.assign(process.env, { FUNCTIONS_DATA_FILE: path.join(tmp, 'f.json'), FUNCTIONS_QUEUE_FILE: path.join(tmp, 'q.json'), FUNCTIONS_SECRETS_FILE: path.join(tmp, 's.json'), FUNCTIONS_SECRET_KEY: 'x'.repeat(40), FUNCTIONS_LAB_NODES: 'A' });
const functions = require(path.join(tmp, 'functions.js'));
const GOOD = 'Bearer abcdef0123456789abcdef';
let luaSaw = 0;
globalThis.__relay = { async request(node, h, body) {
  if (h.op === 'fn_deploy') return { header: { ok: true } };
  if (h.path === '/api/vl-upload-auth') { luaSaw++; return { header: { ok: true, status: h.headers.authorization === GOOD ? 200 : 401 }, payload: Buffer.alloc(0) }; }
  return { header: { ok: true, status: 404 }, payload: Buffer.alloc(0) };
} };
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p.startsWith('/admin/functions/')) return functions.handleAdmin(req, res, p);
  if (!(await functions.tryHandle(req, res, p))) { res.writeHead(404); res.end('nada'); }
});
let port;
const call = (method, p, { host = 'loja.test', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ port, host: '127.0.0.1', method, path: p, headers: { host, ...headers } }, (res) => {
    const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => { const text = Buffer.concat(parts).toString(); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text }); });
  }); r.on('error', reject); if (body !== undefined) r.write(body); r.end();
});
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  const r = await call('POST', '/admin/functions/deploy', { host: 'x', body: JSON.stringify({ domain: 'loja.test', manifest: { entry: 'main.lua', routes: { '/api/*': 'fn' },
    egress: { mp: { preset: 'mercadopago', secret: 'MP_TOKEN' } }, hooks: { mp: { scheme: 'mercadopago', secret: 'MP_WH', fn: 'hook_mp' } } }, files: { 'main.lua': Buffer.from('-- lua').toString('base64') } }) });
  assert.equal(r.status, 200, r.text);
});
test.after(() => { server.close(); setTimeout(() => process.exit(0), 50).unref(); });
const post = (body, auth = GOOD) => call('POST', '/api/vl-secrets', { headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('sem Authorization nem chega ao nó', async () => {
  const n = luaSaw; const r = await call('GET', '/api/vl-secrets');
  assert.equal(r.status, 401); assert.equal(luaSaw, n);
});
test('token que o nó recusa -> 401 e nada é gravado', async () => {
  const r = await post({ set: { MP_TOKEN: 'APP_USR-123456789' } }, 'Bearer ffffffffffffffff');
  assert.equal(r.status, 401);
  const g = await call('GET', '/api/vl-secrets', { headers: { authorization: GOOD } });
  assert.deepEqual(g.json.secrets, { MP_TOKEN: false, MP_WH: false });
});
test('lojista autenticado grava, consulta (só flags) e o valor nunca volta', async () => {
  const r = await post({ set: { MP_TOKEN: 'APP_USR-123456789', MP_WH: 'whsec_abcdefgh' } });
  assert.equal(r.status, 200); assert.deepEqual(r.json.secrets, { MP_TOKEN: true, MP_WH: true });
  assert.ok(!r.text.includes('APP_USR') && !r.text.includes('whsec'));
  await new Promise((x) => setTimeout(x, 400));
  assert.ok(!fs.readFileSync(path.join(tmp, 's.json'), 'utf8').includes('APP_USR'), 'segredo em claro no disco');
  const a = await call('GET', '/admin/functions/secrets?domain=loja.test', { host: 'x' });
  assert.deepEqual(a.json.missing, []);
});
test('rejeita nome fora do manifest, valor curto/com espaço e remove funciona', async () => {
  assert.equal((await post({ set: { OUTRO: 'abcdefghij' } })).status, 400);
  assert.equal((await post({ set: { MP_TOKEN: 'curto' } })).status, 400);
  assert.equal((await post({ set: { MP_TOKEN: 'tem espaco aqui' } })).status, 400);
  const r = await post({ remove: ['MP_WH'] });
  assert.deepEqual(r.json.secrets, { MP_TOKEN: true, MP_WH: false });
});
