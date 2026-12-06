'use strict';
// Roda: node --test test/fx.test.js   (a partir da pasta vagalun-fx/)
// Monta uma cópia do gateway numa pasta temporária com stubs de content/mime/rateLimit/functionsSign,
// sobe um relay falso (que faz o papel do nó Android), um provedor HTTP falso e um servidor HTTP com tryHandle.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-'));
for (const f of ['functions.js', 'egress.js']) fs.copyFileSync(path.join(__dirname, '..', 'gateway', f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'mime.js'), "exports.guess = () => 'text/plain';");
fs.writeFileSync(path.join(tmp, 'rateLimit.js'), "exports.rateLimited = () => false; exports.clientIp = () => '203.0.113.9';");
fs.writeFileSync(path.join(tmp, 'content.js'), 'exports.getRelayClient = async () => globalThis.__relay;');
fs.writeFileSync(path.join(tmp, 'functionsSign.js'),
  "exports.signInvoke = (base, qs, body) => ({ ...base, qs, reqId: require('crypto').randomUUID(), sig: 'x' });" +
  "exports.signDeploy = (h) => ({ ...h, sig: 'x' }); exports.pubkey = () => 'PUBKEY';");
Object.assign(process.env, {
  FUNCTIONS_DATA_FILE: path.join(tmp, 'f.json'), FUNCTIONS_QUEUE_FILE: path.join(tmp, 'q.json'), FUNCTIONS_SECRETS_FILE: path.join(tmp, 's.json'),
  FUNCTIONS_SECRET_KEY: 'x'.repeat(40), FUNCTIONS_EGRESS_DEV: '1', FUNCTIONS_LAB_NODES: 'A,B', FUNCTIONS_FX_BACKOFF_MS: '100,100,100',
});
const functions = require(path.join(tmp, 'functions.js'));
const egress = require(path.join(tmp, 'egress.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(30); } return false; };
const b64 = (s) => Buffer.from(s).toString('base64');
const EMPTY = Buffer.alloc(0);

// ───── provedor falso ─────
const provider = { hits: [], emailCalls: 0 };
const providerSrv = http.createServer((req, res) => {
  const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => {
    const body = Buffer.concat(parts).toString();
    provider.hits.push({ method: req.method, url: req.url, headers: req.headers, body });
    const json = (st, o) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/v1/payments') return json(201, { id: 'pay_1', qr: '000201xyz' });
    if (req.url === '/emails') return ++provider.emailCalls === 1 ? json(500, { err: 'boom' }) : json(200, { id: 'em_1' });
    if (req.url.endsWith('/redir')) { res.writeHead(302, { location: 'http://169.254.169.254/' }); return res.end(); }
    json(404, {});
  });
});

// ───── nó falso (faz o papel do Lua) ─────
const nodeLog = [], known = new Set(), hookTries = {};
let deploys = 0;
const fx1 = { calls: [{ id: 'pay', target: 'mp', method: 'POST', path: '/v1/payments', json: { amount: 10.5 }, idem: 'order-1',
  headers: { authorization: 'Bearer evil', host: 'evil.test', 'content-type': 'application/json' } }], resume: 'after_checkout', state: { order: 1 } };
const ok = (status, extra = {}, payload = EMPTY) => ({ header: { ok: true, status, cpuMs: 3, ...extra }, payload });
globalThis.__relay = {
  async request(nodeId, header, body) {
    if (header.op === 'fn_deploy') { deploys++; known.add(nodeId); return { header: { ok: true } }; }
    if (!known.has(nodeId)) return { header: { ok: false, err: 'unknown_bundle' } };
    nodeLog.push({ nodeId, path: header.path, header: JSON.stringify(header), body: body.toString() });
    const env = header.path.startsWith('/_fx/') ? JSON.parse(body.toString()) : null;
    switch (header.path) {
      case '/api/checkout': return ok(200, { fx: fx1 });
      case '/api/loop': return ok(200, { fx: { ...fx1, resume: 'loop' } });
      case '/api/pin': return ok(200, { fx: { ...fx1, resume: 'pin' } });
      case '/api/mail': return ok(200, { fx: { queue: [{ target: 'mail', method: 'POST', path: '/emails', json: { to: 'a@b' }, idem: 'm1', done: 'mail_done', state: { n: 1 } }] } }, Buffer.from('sent'));
      case '/_fx/resume':
        if (env.fn === 'after_checkout') return ok(302, { headers: { location: 'https://pay/' + env.results.pay.json.id } });
        if (env.fn === 'loop') return ok(200, { fx: { ...fx1, resume: 'loop' } });
        if (env.fn === 'pin') return { header: { ok: false, err: 'busy' } };
        break;
      case '/_fx/hook':
        if (++hookTries[env.event_id] === 1 || !hookTries[env.event_id]) { hookTries[env.event_id] = hookTries[env.event_id] || 1; return { header: { ok: false, err: 'lua_error', detail: 'x' } }; }
        return ok(200);
      case '/_fx/done': return ok(200);
    }
    return ok(404);
  },
};

// ───── servidor HTTP = gateway.js reduzido ─────
const server = http.createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (pathname.startsWith('/admin/functions/')) return functions.handleAdmin(req, res, pathname);
  if (!(await functions.tryHandle(req, res, pathname))) { res.writeHead(404); res.end('nada'); }
});
let port;
function call(method, p, { host = 'loja.test', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ port, host: '127.0.0.1', method, path: p, headers: { host, ...headers } }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => { const text = Buffer.concat(parts).toString(); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject); if (body !== undefined) r.write(body); r.end();
  });
}
const admin = (p, o) => call('POST', '/admin/functions/' + p, { body: JSON.stringify(o) });

test.before(async () => {
  await new Promise((r) => providerSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  const pp = providerSrv.address().port;
  const r = await admin('deploy', { domain: 'loja.test', manifest: { entry: 'main.lua', routes: { '/api/*': 'fn' }, limits: { timeout_ms: 2000 },
    egress: { mp: { base: `http://127.0.0.1:${pp}`, auth: { type: 'bearer', secret: 'MP_TOKEN' }, idemHeader: 'x-idempotency-key' },
      mail: { base: `http://127.0.0.1:${pp}`, auth: { type: 'bearer', secret: 'MAIL_KEY' } },
      sneaky: { base: `http://127.0.0.1:${pp}`, auth: { type: 'none' } } },
    hooks: { stripe: { scheme: 'stripe', secret: 'STRIPE_WH', fn: 'hook_stripe' }, pagto: { scheme: 'mercadopago', secret: 'MP_WH', fn: 'hook_mp' } } },
    files: { 'main.lua': b64('-- lua') } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.missingSecrets.sort(), ['MAIL_KEY', 'MP_TOKEN', 'MP_WH', 'STRIPE_WH']);
  assert.equal(r.json.hooks.stripe, '/_hook/stripe');
});
test.after(() => { server.close(); providerSrv.close(); setTimeout(() => process.exit(0), 100).unref(); });

test('cofre: grava segredos, lista só nomes e nunca devolve o valor', async () => {
  const r = await admin('secrets', { domain: 'loja.test', set: { MP_TOKEN: 'tok_secret_123', MAIL_KEY: 'mail_key_456', STRIPE_WH: 'whsec_test' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.names, ['MAIL_KEY', 'MP_TOKEN', 'STRIPE_WH']);
  assert.deepEqual(r.json.missing, ['MP_WH']);
  assert.ok(!r.text.includes('tok_secret_123'));
  const bad = await admin('secrets', { domain: 'loja.test', set: { 'minusculo': 'x' } });
  assert.equal(bad.status, 400);
  await sleep(300);
  assert.ok(!fs.readFileSync(path.join(tmp, 's.json'), 'utf8').includes('tok_secret_123'), 'segredo em claro no disco');
});

test('fx.call: gateway executa a chamada externa e reinvoca o nó (auto-deploy incluso)', async () => {
  const r = await call('POST', '/api/checkout', { body: '{}' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://pay/pay_1');
  assert.equal(deploys, 1, 'deveria ter reimplantado o pacote uma vez (unknown_bundle)');
  const h = provider.hits.find((x) => x.url === '/v1/payments');
  assert.equal(h.headers.authorization, 'Bearer tok_secret_123', 'o Lua não pode trocar a credencial');
  assert.equal(h.headers['x-idempotency-key'], 'order-1');
  assert.notEqual(h.headers.host, 'evil.test');
  assert.deepEqual(JSON.parse(h.body), { amount: 10.5 });
  const resume = nodeLog.find((n) => n.path === '/_fx/resume');
  assert.deepEqual(JSON.parse(resume.body).state, { order: 1 });
  assert.ok(nodeLog.every((n) => !n.body.includes('tok_secret_123') && !n.header.includes('tok_secret_123')), 'segredo vazou pro nó');
  assert.equal(nodeLog.filter((n) => n.path === '/api/checkout').length, 1, 'a 1ª perna não pode repetir');
});

test('limite de saltos: nó que pede efeito sem parar leva 502 fx_limit', async () => {
  const r = await call('POST', '/api/loop', { body: '{}' });
  assert.equal(r.status, 502);
  assert.equal(r.json.error, 'fx_limit');
});

test('após efeitos o pedido fica preso ao mesmo nó (banco é por nó): 503 e sem repetir no outro', async () => {
  const before = nodeLog.length;
  const r = await call('POST', '/api/pin', { body: '{}' });
  assert.equal(r.status, 503);
  const seenNow = nodeLog.slice(before);
  assert.equal(seenNow.filter((n) => n.path === '/api/pin').length, 1, 'repetiu a 1ª perna em outro nó');
  assert.equal(new Set(seenNow.map((n) => n.nodeId)).size, 1);
});

test('fx.queue: responde na hora, tenta de novo no provedor e avisa o Lua (done)', async () => {
  const r = await call('POST', '/api/mail', { body: '{}' });
  assert.equal(r.status, 200); assert.equal(r.text, 'sent');
  assert.ok(await until(() => nodeLog.some((n) => n.path === '/_fx/done')), 'done não chegou');
  assert.equal(provider.emailCalls, 2, 'deveria ter tentado 2x (500 e depois 200)');
  const done = JSON.parse(nodeLog.find((n) => n.path === '/_fx/done').body);
  assert.equal(done.result.status, 200); assert.deepEqual(done.state, { n: 1 });
  const mails = provider.hits.filter((x) => x.url === '/emails');
  assert.ok(mails.every((m) => m.headers['idempotency-key'] === 'm1'));
});

const stripeSig = (raw, secret = 'whsec_test', t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
test('webhook: assinatura válida entra na fila, é entregue com retry e deduplicada', async () => {
  const raw = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const r = await call('POST', '/_hook/stripe', { headers: { 'stripe-signature': stripeSig(raw), 'content-type': 'application/json' }, body: raw });
  assert.equal(r.status, 200);
  assert.ok(await until(() => nodeLog.filter((n) => n.path === '/_fx/hook').length >= 2), 'não houve retry da entrega');
  const env = JSON.parse(nodeLog.find((n) => n.path === '/_fx/hook').body);
  assert.equal(env.fn, 'hook_stripe'); assert.equal(env.event_id, 'evt_1'); assert.equal(env.json.type, 'checkout.session.completed');
  const dup = await call('POST', '/_hook/stripe', { headers: { 'stripe-signature': stripeSig(raw) }, body: raw });
  assert.equal(dup.json.duplicate, true);
  await sleep(300);
  assert.equal(nodeLog.filter((n) => n.path === '/_fx/hook').length, 2, 'duplicado não pode ser entregue de novo');
});
test('webhook: assinatura errada, antiga ou segredo ausente são recusados', async () => {
  const raw = JSON.stringify({ id: 'evt_2' });
  assert.equal((await call('POST', '/_hook/stripe', { headers: { 'stripe-signature': stripeSig(raw, 'outro') }, body: raw })).status, 401);
  assert.equal((await call('POST', '/_hook/stripe', { headers: { 'stripe-signature': stripeSig(raw, 'whsec_test', 1000) }, body: raw })).status, 401);
  assert.equal((await call('POST', '/_hook/stripe', { body: raw })).status, 401);
  assert.equal((await call('POST', '/_hook/pagto', { body: raw })).status, 503, 'MP_WH ainda não cadastrado');
});
test('rotas internas e inexistentes não são alcançáveis pelo público', async () => {
  assert.equal((await call('POST', '/_fx/resume', { body: '{}' })).status, 404);
  assert.equal((await call('POST', '/api/x/_fx/hook', { body: '{}' })).status, 404);
  assert.equal((await call('POST', '/%5Ffx/done', { body: '{}' })).status, 404);
  assert.equal((await call('POST', '/_hook/naoexiste', { body: '{}' })).status, 404);
  assert.equal((await call('GET', '/_hook/stripe')).status, 405);
});

test('esquemas de webhook: mercadopago, svix, hmac genérico, token', () => {
  const H = (o) => o;
  const b = { tenantId: 't1', manifest: {} };
  egress.vault.set('t1', 'SEC', 'segredo');
  const hmac = (algo, k, d, e) => crypto.createHmac(algo, k).update(d).digest(e);
  const now = Math.floor(Date.now() / 1000);
  // mercado pago
  const raw = Buffer.from(JSON.stringify({ id: 77, data: { id: 'ABC123' } }));
  const mf = `id:abc123;request-id:req-1;ts:${now * 1000};`;
  const cfgMp = { scheme: 'mercadopago', secret: 'SEC' };
  assert.equal(egress.verifyHook(b, cfgMp, { headers: H({ 'x-signature': `ts=${now * 1000},v1=${hmac('sha256', 'segredo', mf, 'hex')}`, 'x-request-id': 'req-1' }), raw, query: { 'data.id': 'ABC123' } }).ok, true);
  assert.equal(egress.verifyHook(b, cfgMp, { headers: H({ 'x-signature': `ts=${now * 1000},v1=${hmac('sha256', 'segredo', mf, 'hex')}`, 'x-request-id': 'req-2' }), raw, query: { 'data.id': 'ABC123' } }).ok, false);
  // svix
  const key = crypto.randomBytes(24); egress.vault.set('t1', 'SVX', 'whsec_' + key.toString('base64'));
  const sv = hmac('sha256', key, Buffer.concat([Buffer.from(`msg_1.${now}.`), raw]), 'base64');
  const r1 = egress.verifyHook(b, { scheme: 'svix', secret: 'SVX' }, { headers: { 'svix-id': 'msg_1', 'svix-timestamp': String(now), 'svix-signature': `v1,AAAA v1,${sv}` }, raw });
  assert.equal(r1.ok, true); assert.equal(r1.eventId, 'msg_1');
  // hmac genérico (estilo GitHub/Meta)
  const gh = 'sha256=' + hmac('sha256', 'segredo', raw, 'hex');
  assert.equal(egress.verifyHook(b, { scheme: 'hmac', secret: 'SEC', header: 'X-Hub-Signature-256', prefix: 'sha256=' }, { headers: { 'x-hub-signature-256': gh }, raw }).ok, true);
  assert.equal(egress.verifyHook(b, { scheme: 'hmac', secret: 'SEC', header: 'x-sig', encoding: 'base64' }, { headers: { 'x-sig': hmac('sha256', 'segredo', raw, 'base64') }, raw }).ok, true);
  // token fixo
  assert.equal(egress.verifyHook(b, { scheme: 'token', secret: 'SEC', header: 'x-token' }, { headers: { 'x-token': 'segredo' }, raw }).ok, true);
  assert.equal(egress.verifyHook(b, { scheme: 'token', secret: 'SEC', header: 'x-token' }, { headers: { 'x-token': 'errado' }, raw }).ok, false);
});

test('anti-SSRF: IPs privados, caminhos maliciosos, redirect e destinos bloqueados', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1'])
    assert.equal(egress.isPublicIp(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(egress.isPublicIp(ip), true, ip);

  const b = { tenantId: 't1', domain: 'd', manifest: { egress: { mp: { base: `http://127.0.0.1:${providerSrv.address().port}/api/` } } } };
  for (const p of ['/v1/../admin', '//evil.com/x', '/a?b=1', '/%2e%2e/x', '@evil.com', 'http://evil.com/', '/a\\b', '/a#x'])
    assert.equal((await egress.call(b, { target: 'mp', path: p })).err, 'bad_request', p);
  assert.equal((await egress.call(b, { target: 'nao_declarado', path: '/' })).err, 'egress_not_allowed');
  const redir = await egress.call(b, { target: 'mp', path: '/redir' });   // não segue redirect
  assert.equal(redir.status, 302);

  process.env.FUNCTIONS_EGRESS_DEV = '';   // modo produção
  try {
    const prod = { tenantId: 't1', domain: 'd', manifest: { egress: { x: { base: 'https://localhost' }, y: { base: 'http://example.com' }, z: { base: 'https://127.0.0.1' } } } };
    assert.equal((await egress.call(prod, { target: 'x', path: '/' })).err, 'blocked', 'localhost resolve pra 127.0.0.1');
    assert.equal((await egress.call(prod, { target: 'y', path: '/' })).err, 'blocked');
    assert.equal((await egress.call(prod, { target: 'z', path: '/' })).err, 'blocked');
    for (const [name, base] of [['a', 'http://example.com'], ['b', 'https://127.0.0.1'], ['c', 'https://localhost'], ['d', 'https://api.x.com:8443'], ['e', 'https://u:p@api.x.com']])
      assert.ok(egress.validateFx({ egress: { [name]: { base } } }).error, base);
    assert.ok(!egress.validateFx({ egress: { pay: { preset: 'stripe', secret: 'STRIPE_KEY' } } }).error);
  } finally { process.env.FUNCTIONS_EGRESS_DEV = '1'; }
});

test('presets e codificação: stripe usa form aninhado; basic/header/query de autenticação', async () => {
  const pp = providerSrv.address().port;
  egress.vault.set('t1', 'KEY1', 'chave');
  const mk = (auth) => ({ tenantId: 't1', domain: 'd', manifest: { egress: { s: { base: `http://127.0.0.1:${pp}`, encoding: 'form', auth } } } });
  provider.hits.length = 0;
  await egress.call(mk({ type: 'basic', secret: 'KEY1' }), { target: 's', method: 'POST', path: '/v1/payments', json: { amount: 5, items: [{ id: 'a' }], meta: { o: 1 } } });
  await egress.call(mk({ type: 'header', name: 'access_token', secret: 'KEY1' }), { target: 's', path: '/v1/payments' });
  await egress.call(mk({ type: 'query', name: 'key', secret: 'KEY1' }), { target: 's', path: '/v1/payments' });
  const [a, b2, c] = provider.hits;
  assert.equal(a.headers.authorization, 'Basic ' + Buffer.from('chave').toString('base64'));
  assert.equal(a.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(decodeURIComponent(a.body), 'amount=5&items[0][id]=a&meta[o]=1');
  assert.equal(b2.headers.access_token, 'chave');
  assert.ok(c.url.includes('key=chave'));
});
