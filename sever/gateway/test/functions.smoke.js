// Smoke test do roteador de funções: nó falso no lugar do celular. Rodar: node gateway/test/functions.smoke.js <pasta do vagalun-market>
const http = require('http'), path = require('path'), os = require('os'), fs = require('fs'), { execFile } = require('child_process');
process.env.FUNCTIONS_DATA_FILE = path.join(os.tmpdir(), 'fn-smoke-' + Date.now() + '.json');
const content = require('../content');
const log = [], known = new Set();
content.getRelayClient = async () => ({ async request(node, h, payload) {
  log.push(h.op + ':' + (h.path || ''));
  if (h.op === 'fn_deploy') { known.add(h.bundleHash); return { header: { ok: true } }; }
  if (!known.has(h.bundleHash)) return { header: { ok: false, err: 'unknown_bundle' } };
  if (h.path === '/api/boom') return { header: { ok: false, err: 'timeout' } };
  if (h.path === '/api/busy') return { header: { ok: false, err: 'busy' } };
  const body = JSON.stringify({ node, path: h.path, method: h.method, got: payload ? payload.length : 0, auth: h.headers.authorization || null });
  return { header: { ok: true, status: 201, headers: { 'content-type': 'application/json', 'x-evil': 'x' }, cpuMs: 3 }, payload: Buffer.from(body) };
} });
const { server } = require('../gateway');
const HOST = 'vagalun-market.localhost';
let port, fails = 0;
const call = (method, p, body, extra = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: HOST, ...extra } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ s: res.statusCode, h: res.headers, b: Buffer.concat(c).toString() }));
  }); r.on('error', reject); if (body) r.write(body); r.end();
});
const check = (name, cond, info = '') => { console.log((cond ? 'ok   ' : 'FALHA') + ' ' + name + (cond ? '' : ' ' + info)); if (!cond) fails++; };
server.listen(0, '127.0.0.1', async () => {
  port = server.address().port;
  const gw = 'http://127.0.0.1:' + port, proj = path.resolve(process.argv[2] || '.');
  const cli = (...a) => new Promise((ok, no) => execFile('node', [path.join(__dirname, '../../tools/fn-deploy.cjs'), proj, '--domain', HOST, '--gateway', gw, ...a], (e, out, err) => (e ? no(new Error(err || e.message)) : ok(out))));
  check('deploy pelo CLI', /ok: .* v1/.test(await cli('--with-static')));
  let r = await call('GET', '/api/stats'); check('sem nó permitido => 503', r.s === 503, r.s);
  await cli('--with-static', '--nodes', 'lab-phone-1');
  r = await call('GET', '/api/stats'); const j = JSON.parse(r.b || '{}');
  check('invoke ok (status 201 do nó, sem header x-evil)', r.s === 201 && j.node === 'lab-phone-1' && !r.h['x-evil'], r.s + r.b);
  check('pacote enviado ao nó só 1 vez (unknown_bundle -> fn_deploy -> retry)', log.filter((x) => x.startsWith('fn_deploy')).length === 1 && log.filter((x) => x === 'invoke:/api/stats').length === 2, log.join(','));
  r = await call('POST', '/api/echo', 'x'.repeat(1000), { authorization: 'Bearer abc' }); check('POST com corpo e Authorization chegam ao nó', JSON.parse(r.b).got === 1000 && JSON.parse(r.b).auth === 'Bearer abc', r.b);
  r = await call('POST', '/api/echo', 'x'.repeat(300 * 1024)); check('corpo > 256 KB => 413', r.s === 413, r.s);
  r = await call('GET', '/api/boom'); check('timeout do sandbox => 504', r.s === 504, r.s);
  r = await call('GET', '/api/busy'); check('nó ocupado => 503 + Retry-After', r.s === 503 && !!r.h['retry-after'], r.s);
  r = await call('GET', '/'); check('site estático do pacote (lab)', r.s === 200 && r.b.includes('Vagalun Market'), r.s);
  r = await call('GET', '/__vgl/vagalun-player.css'); check('player oficial (/__vgl/*) não vai para o Lua do site', !log.some((x) => x.includes('/__vgl/')) && r.s !== 201, r.s + ' ' + log.join(','));
  r = await call('GET', '/fn/main.lua'); check('código Lua NÃO é público', r.s !== 200 && !r.b.includes('function handle'), r.s);
  r = await call('GET', '/admin/functions/status'); check('status lista bundle e nó', JSON.parse(r.b).nodes[0] === 'lab-phone-1' && JSON.parse(r.b).bundles[0].requests > 0, r.b.slice(0, 120));
  console.log(fails ? `\n${fails} FALHA(S)` : '\ntudo certo'); process.exit(fails ? 1 : 0);
});
