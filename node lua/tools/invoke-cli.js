#!/usr/bin/env node
// CLI de teste: faz o papel de GATEWAY e de DONO DE SITE falando com o nó pelo relay do signaling (sever/server.js, sem alterá-lo).
// Node >= 22 (WebSocket nativo). Chaves de TESTE geradas aqui em tools/.cli-keys.json (ignorado pelo git).
//   node tools/invoke-cli.js keys
//   node tools/invoke-cli.js --url wss://… --node lab-xxxxxxxxxxxx deploy  --tenant meu-site --file main.lua
//   node tools/invoke-cli.js --url … --node … invoke  --tenant meu-site --method POST --path /x --query a=1 --body '{"n":1}'
//   node tools/invoke-cli.js --url … --node … backup  --tenant meu-site --out meu-site.sqlite
//   node tools/invoke-cli.js --url … --node … restore --tenant meu-site --file meu-site.sqlite
//   node tools/invoke-cli.js --url … --node … delete|status --tenant meu-site
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(buf) {
  let zeros = 0; while (zeros < buf.length && buf[zeros] === 0) zeros++;
  let n = BigInt('0x' + (buf.toString('hex') || '0')), s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  return '1'.repeat(zeros) + s;
}
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

function loadKeys() {
  const f = path.join(__dirname, '.cli-keys.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const mk = () => { const { privateKey } = crypto.generateKeyPairSync('ed25519'); const j = privateKey.export({ format: 'jwk' }); return { d: j.d, x: j.x }; };
  const k = { gateway: mk(), owner: mk(), conn: mk() };
  fs.writeFileSync(f, JSON.stringify(k, null, 2), { mode: 0o600 });
  return k;
}
const priv = (k) => crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: k.d, x: k.x }, format: 'jwk' });
const pubB58 = (k) => b58(Buffer.from(k.x, 'base64url'));
const sign = (k, text) => crypto.sign(null, Buffer.from(text, 'utf8'), priv(k)).toString('base64');

// textos canônicos: IDÊNTICOS a protocol/Protocol.kt (Canon)
const canon = {
  invoke: (h, sha) => ['vagalun-invoke-v1', h.tenantId, h.siteId, h.epoch, h.reqId, h.method, h.path, h.query, h.maxMs, h.ts, sha].join('\n'),
  fn: (t, s, v, pkg, owner) => ['vagalun-fn-v1', t, s, v, pkg, 'main.lua', owner].join('\n'),
  op: (op, t, ts, ...args) => ['vagalun-fn-op-v1', op, t, ts, ...args].join('\n'),
};
module.exports = { b58, canon, sha256hex };
if (require.main !== module) return;

const argv = process.argv.slice(2); const opt = {}; const pos = [];
for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i]; else pos.push(argv[i]); }
const cmd = pos[0]; const keys = loadKeys();
if (cmd === 'keys' || !cmd) {
  console.log('Cole na tela Config do app:\n  Gateways autorizados:   ' + pubB58(keys.gateway) + '\n  Donos de site autorizados: ' + pubB58(keys.owner));
  process.exit(0);
}
if (!opt.url || !opt.node) { console.error('faltam --url e --node'); process.exit(2); }
const tenant = opt.tenant; const site = 'site-' + (tenant || '').slice(0, 30);
const connId = 'labcli-' + sha256hex(pubB58(keys.conn)).slice(0, 10);

const ws = new WebSocket(opt.url);
let reqN = Math.floor(Math.random() * 1e6); const pending = new Map();
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.type === 'relay_response' && pending.has(m.requestId)) { pending.get(m.requestId)(m); pending.delete(m.requestId); }
  else if (m.type === 'relay_error' && pending.has(m.requestId)) { pending.get(m.requestId)({ header: { ok: false, code: 'relay_error', err: m.reason }, payloadBase64: '' }); pending.delete(m.requestId); }
  else if (m.type === 'error') console.error('[signaling]', m.reason, m.detail || '');
});
function call(header, body = Buffer.alloc(0), timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const id = ++reqN; const t = setTimeout(() => { pending.delete(id); reject(new Error('timeout aguardando o nó')); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); resolve({ header: m.header, body: Buffer.from(m.payloadBase64 || '', 'base64') }); });
    ws.send(JSON.stringify({ type: 'relay', to: opt.node, requestId: id, header, payloadBase64: body.toString('base64') }));
  });
}
const ownerOp = (op, extra = {}, args = []) => {
  const ts = Date.now();
  return { op: 'fn_' + op, tenantId: tenant, owner: pubB58(keys.owner), ts, sig: sign(keys.owner, canon.op(op, tenant, ts, ...args)), ...extra };
};
const CHUNK = 512 * 1024;

ws.addEventListener('open', async () => {
  try {
    // o signaling exige prova de posse do nodeId (assinatura Ed25519 do próprio nodeId)
    ws.send(JSON.stringify({ type: 'register', nodeId: connId, pubkey: pubB58(keys.conn), sig: sign(keys.conn, connId) }));
    await new Promise((r) => setTimeout(r, 400));
    if (cmd === 'status') { const r = await call({ op: 'fn_status' }); console.log(r.header); }
    else if (cmd === 'deploy') {
      const code = fs.readFileSync(opt.file); const version = Number(opt.version || Date.now()); const pkg = sha256hex(code);
      const r = await call({ op: 'fn_deploy', tenantId: tenant, siteId: site, version, owner: pubB58(keys.owner), packageSha256: pkg,
        sig: sign(keys.owner, canon.fn(tenant, site, version, pkg, pubB58(keys.owner))) }, code);
      console.log(r.header);
    } else if (cmd === 'invoke') {
      const body = Buffer.from(opt.body || ''); const h = { tenantId: tenant, siteId: site, epoch: Number(opt.epoch || 0), reqId: crypto.randomUUID().slice(0, 24),
        method: (opt.method || 'GET').toUpperCase(), path: opt.path || '/', query: opt.query || '', maxMs: Number(opt.maxMs || 0), ts: Date.now() };
      const r = await call({ op: 'invoke', ...h, headers: { 'content-type': opt['content-type'] || 'application/json' }, gw: pubB58(keys.gateway), sig: sign(keys.gateway, canon.invoke(h, sha256hex(body))) }, body);
      console.log(r.header); console.log('--- corpo ---\n' + r.body.toString('utf8'));
    } else if (cmd === 'backup') {
      const info = await call(ownerOp('backup_info')); if (!info.header.ok) throw new Error(JSON.stringify(info.header));
      const size = info.header.size; const parts = [];
      for (let off = 0; off < size; off += CHUNK) {
        const r = await call(ownerOp('backup_get', { offset: off, length: CHUNK }, [String(off), String(CHUNK)])); if (!r.header.ok) throw new Error(JSON.stringify(r.header)); parts.push(r.body);
      }
      const all = Buffer.concat(parts); if (sha256hex(all) !== info.header.sha256) throw new Error('sha256 do backup não confere');
      fs.writeFileSync(opt.out, all); console.log(`backup ok: ${all.length} bytes -> ${opt.out} (sha256 ${info.header.sha256})`);
    } else if (cmd === 'restore') {
      const all = fs.readFileSync(opt.file); const full = sha256hex(all); const up = crypto.randomBytes(8).toString('hex');
      for (let off = 0; off < all.length; off += CHUNK) {
        const chunk = all.subarray(off, off + CHUNK); const last = off + CHUNK >= all.length;
        const r = await call(ownerOp('restore_put', { uploadId: up, offset: off, total: all.length, fullSha256: full, last },
          [up, String(off), String(all.length), full, String(last), sha256hex(chunk)]), chunk);
        if (!r.header.ok) throw new Error(JSON.stringify(r.header)); if (last) console.log(r.header);
      }
    } else if (cmd === 'delete') { console.log((await call(ownerOp('delete'))).header); }
    else console.error('comando desconhecido: ' + cmd);
  } catch (e) { console.error('ERRO:', e.message); process.exitCode = 1; }
  ws.close();
});
ws.addEventListener('error', (e) => { console.error('erro de conexão', e.message || ''); process.exit(1); });
