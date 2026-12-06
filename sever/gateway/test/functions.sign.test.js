// Contrato gateway <-> nó Android COM assinatura. O nó falso abaixo se comporta como FunctionsRequestHandler.kt:
// verifica Ed25519 (texto canônico escrito À MÃO aqui, espelhando Protocol.kt — não importa do gateway, para pegar divergência),
// recusa replay (reqId repetido), responde unknown_bundle, e implementa backup/restauração em memória.
// Rodar: node gateway/test/functions.sign.test.js <pasta do projeto vagalun.toml>
const http = require('http'), path = require('path'), os = require('os'), crypto = require('crypto');
process.env.FUNCTIONS_DATA_FILE = path.join(os.tmpdir(), 'fn-sign-' + Date.now() + '.json');
process.env.FUNCTIONS_GATEWAY_KEY_FILE = path.join(os.tmpdir(), 'fn-sign-key-' + Date.now() + '.json');
const content = require('../content');
const fsign = require('../functionsSign');

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const unb58 = (s) => { let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); let h = n.toString(16); if (h.length % 2) h = '0' + h; const b = Buffer.from(h, 'hex'); const z = s.match(/^1*/)[0].length; return Buffer.concat([Buffer.alloc(z), b]); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const verify = (pubB58, text, sigB64) => { const raw = unb58(pubB58); const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.verify(null, Buffer.from(text), crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }), Buffer.from(sigB64, 'base64')); };

const TRUSTED = fsign.pubkey();                       // o que o dono cadastraria na tela Config do app
const seen = new Set(), known = new Map(), log = [];  // reqIds vistos; bundleHash -> {tenantId}
let db = Buffer.from('SQLite format 3\0' + 'x'.repeat(100000)); const snaps = {}; let shift = 0;   // shift = relógio do nó adiantado/atrasado (ms)
const fresh = (ts) => Math.abs(Date.now() + shift - ts) <= 120000;

const node = {
  async request(nodeId, h, payload) {
    payload = payload || Buffer.alloc(0); log.push(h.op);
    const bad = (detail) => ({ header: { ok: false, err: 'bad_signature', detail } });
    if (h.op === 'invoke') {
      const text = ['vagalun-invoke-v1', h.tenantId, h.siteId, h.epoch, h.reqId, h.method, h.path, h.qs, h.maxMs, h.ts, sha(payload)].join('\n');
      if (h.gw !== TRUSTED || !fresh(h.ts) || !verify(h.gw, text, h.sig)) return bad('invoke signature');
      if (typeof h.qs !== 'string') return bad('qs ausente');
      if (!known.has(h.bundleHash)) return { header: { ok: false, err: 'unknown_bundle' } };   // contrato do FUNCTIONS.md (antes do replay: sem efeito colateral)
      if (seen.has('inv:' + h.reqId)) return bad('replayed request'); seen.add('inv:' + h.reqId);
      return { header: { ok: true, status: 200, headers: { 'content-type': 'application/json' }, cpuMs: 1 }, payload: Buffer.from(JSON.stringify({ qs: h.qs, query: h.query, site: h.siteId, hdrs: h.headers, got: payload.length })) };
    }
    if (h.op === 'fn_deploy') {
      const text = ['vagalun-fn-deploy-v2', h.tenantId, h.siteId || '', h.version, h.bundleHash, sha(payload), h.ts].join('\n');
      if (h.gw !== TRUSTED || !fresh(h.ts) || !verify(h.gw, text, h.sig)) return bad('deploy signature');
      if (seen.has('dep:' + h.sig)) return bad('replayed request'); seen.add('dep:' + h.sig);
      if (!JSON.parse(payload.toString()).files) return { header: { ok: false, err: 'bad_request' } };
      known.set(h.bundleHash, { tenantId: h.tenantId, siteId: h.siteId }); return { header: { ok: true } };
    }
    // operações de dono (o dono registrado = gateway)
    const op = h.op.replace('fn_', '');
    const args = op === 'backup_get' ? [String(h.offset), String(h.length)] : op === 'restore_put' ? [h.uploadId, String(h.offset), String(h.total), h.fullSha256, String(h.last), sha(payload)] : [];
    const text = ['vagalun-fn-op-v1', op, h.tenantId, h.ts, ...args].join('\n');
    if (h.owner !== TRUSTED || !fresh(h.ts) || !verify(h.owner, text, h.sig)) return bad(op + ' signature');
    if (seen.has('op:' + h.sig)) return bad('replayed request'); seen.add('op:' + h.sig);
    if (op === 'backup_info') { snaps.s = Buffer.from(db); return { header: { ok: true, size: snaps.s.length, sha256: sha(snaps.s), maxChunk: 512 * 1024 } }; }
    if (op === 'backup_get') return { header: { ok: true }, payload: snaps.s.subarray(h.offset, h.offset + h.length) };
    if (op === 'restore_put') { snaps.up = Buffer.concat([snaps.up && h.offset ? snaps.up : Buffer.alloc(0), payload]);
      if (!h.last) return { header: { ok: true } }; if (sha(snaps.up) !== h.fullSha256) return { header: { ok: false, err: 'bad_signature' } }; db = snaps.up; return { header: { ok: true, restored: true } }; }
    return { header: { ok: false, err: 'bad_request' } };
  },
};
content.getRelayClient = async () => node;
const { server } = require('../gateway');
const HOST = 'vagalun-market.localhost';
let port, fails = 0;
const call = (method, p, body, extra = {}, host = HOST) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, ...extra } }, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ s: res.statusCode, h: res.headers, b: Buffer.concat(c) })); });
  r.on('error', reject); if (body) r.write(body); r.end(); });
const check = (name, cond, info = '') => { console.log((cond ? 'ok   ' : 'FALHA') + ' ' + name + (cond ? '' : ' -> ' + info)); if (!cond) fails++; };
const admin = (p, obj) => call('POST', p, JSON.stringify(obj), { 'content-type': 'application/json' }, '127.0.0.1');

server.listen(0, '127.0.0.1', async () => {
  port = server.address().port;
  const { execFile } = require('child_process'); const proj = path.resolve(process.argv[2] || '.');   // assíncrono: o servidor roda neste mesmo processo
  const out = await new Promise((ok, no) => execFile('node', [path.join(__dirname, '../../tools/fn-deploy.cjs'), proj, '--domain', HOST, '--gateway', 'http://127.0.0.1:' + port, '--nodes', 'lab-node-1'], (e, o, er) => (e ? no(new Error(er || e.message)) : ok(o))));
  check('deploy no gateway', /ok: /.test(out), out);
  let r = await call('GET', '/api/ola?a=1%202&b=x&flag');
  const j = JSON.parse(r.b.toString() || '{}');
  check('invoke assinado aceito pelo nó (unknown_bundle -> fn_deploy assinado -> invoke com reqId NOVO)', r.s === 200 && j.qs === 'a=1%202&b=x&flag', r.s + ' ' + r.b);
  check('sequência de ops: invoke, fn_deploy, invoke', log.join(',') === 'invoke,fn_deploy,invoke', log.join(','));
  check('qs crua preservada e query objeto enviada', j.query && j.query.a === '1 2' && j.query.b === 'x', JSON.stringify(j.query));
  check('siteId = domínio (o nó aceita ponto no siteId)', j.site === HOST, j.site);
  check('x-forwarded-for chega ao nó', typeof j.hdrs['x-forwarded-for'] === 'string', JSON.stringify(j.hdrs));
  const reqs = []; const orig = node.request; node.request = async (n, h, p) => { if (h.op === 'invoke') reqs.push(h.reqId + '|' + h.sig); return orig(n, h, p); };
  for (let i = 0; i < 3; i++) await call('POST', '/api/x', 'corpo' + i);
  check('cada invoke usa reqId e assinatura distintos (nada de replay)', new Set(reqs.map((x) => x.split('|')[0])).size === 3 && new Set(reqs.map((x) => x.split('|')[1])).size === 3, reqs.join(','));
  node.request = orig;
  const big = await call('GET', '/api/x?' + 'a'.repeat(5000)); check('query string > 4096 => 414', big.s === 414, big.s);
  const bodyA = await call('POST', '/api/echo', 'x'.repeat(5000)); check('corpo é coberto pela assinatura (5000 bytes ok)', JSON.parse(bodyA.b).got === 5000, bodyA.b.toString());
  const st = JSON.parse((await call('GET', '/admin/functions/status', null, {}, '127.0.0.1')).b.toString()); check('status expõe gatewayPubkey para colar na Config do app', st.gatewayPubkey === TRUSTED, JSON.stringify(st).slice(0, 100));
  // nó que não confia nessa chave => bad_signature visível
  shift = 600000; r = await call('GET', '/api/ola'); check('relógio do nó 10 min fora => 502 bad_signature (erro claro, não trava)', r.s === 502 && /bad_signature/.test(r.b.toString()), r.s + r.b); shift = 0;
  // backup / restauração
  const before = Buffer.from(db); const bk = await admin('/admin/functions/backup', { domain: HOST });
  check('backup pelo admin: bytes e sha256 conferem', bk.s === 200 && Buffer.compare(bk.b, before) === 0 && bk.h['x-backup-sha256'] === sha(before), bk.s + ' ' + bk.b.length);
  db = Buffer.from('CORROMPIDO'); const rs = await call('POST', '/admin/functions/restore?domain=' + HOST, before, { 'content-type': 'application/octet-stream' }, '127.0.0.1');
  check('restauração pelo admin devolve o banco original (em chunks assinados)', rs.s === 200 && JSON.parse(rs.b).restored === true && Buffer.compare(db, before) === 0, rs.s + ' ' + rs.b);
  check('backup de domínio inexistente => 404', (await admin('/admin/functions/backup', { domain: 'nao.existe' })).s === 404);
  console.log(fails ? `\n${fails} FALHA(S)` : '\ntudo certo'); process.exit(fails ? 1 : 0);
});
