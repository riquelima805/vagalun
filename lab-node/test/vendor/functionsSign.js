'use strict';
// Assinatura gateway -> nó de computação (app Android "Functions Lab"). SEM isto o nó recusa tudo com bad_signature:
// o campo `from` do relay não é confiável (qualquer um se registra como "gateway-*" no signaling sem assinatura).
// A chave pública do gateway aparece em GET /admin/functions/status (campo gatewayPubkey): cole na tela Config do app.
// Os textos canônicos têm de ser IDÊNTICOS aos de protocol/Protocol.kt (Canon) do app.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY_FILE = process.env.FUNCTIONS_GATEWAY_KEY_FILE || process.env.FUNCTIONS_KEY_FILE || path.join(__dirname, 'data', 'functions-gateway-key.json'); // NÃO versionar
const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const CHUNK = 512 * 1024;

function b58(buf) {
  let zeros = 0; while (zeros < buf.length && buf[zeros] === 0) zeros++;
  let n = BigInt('0x' + (buf.toString('hex') || '0')), s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  return '1'.repeat(zeros) + s;
}
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

let key; // { d, x } (JWK Ed25519)
function loadKey() {
  if (key) return key;
  try { key = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')); if (!key.d || !key.x) throw new Error('chave inválida'); }
  catch {
    const j = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    key = { d: j.d, x: j.x };
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    fs.writeFileSync(KEY_FILE, JSON.stringify(key), { mode: 0o600 });
    console.log('[functions] chave de assinatura do gateway criada em', KEY_FILE);
  }
  return key;
}
const priv = () => { const k = loadKey(); return crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: k.d, x: k.x }, format: 'jwk' }); };
const pubkey = () => b58(Buffer.from(loadKey().x, 'base64url'));
const sign = (text) => crypto.sign(null, Buffer.from(text, 'utf8'), priv()).toString('base64');

const canon = {
  invoke: (h, bodySha) => ['vagalun-invoke-v1', h.tenantId, h.siteId, h.epoch, h.reqId, h.method, h.path, h.qs, h.maxMs, h.ts, bodySha].join('\n'),
  deploy: (h, bodySha) => ['vagalun-fn-deploy-v2', h.tenantId, h.siteId || '', h.version, h.bundleHash, bodySha, h.ts].join('\n'),
  op: (op, tenantId, ts, ...args) => ['vagalun-fn-op-v1', op, tenantId, ts, ...args].join('\n'),
};

// completa o cabeçalho de invoke: qs crua (é ela que se assina), ts, reqId novo e assinatura. Chame UMA VEZ POR TENTATIVA
// (o nó recusa reqId repetido: replay).
function signInvoke(base, qs, body) {
  const h = { ...base, qs, reqId: crypto.randomBytes(8).toString('hex'), ts: Date.now() };
  h.gw = pubkey(); h.sig = sign(canon.invoke(h, sha256hex(body)));
  return h;
}
function signDeploy(base, body) {
  const h = { ...base, ts: Date.now() };
  h.gw = pubkey(); h.sig = sign(canon.deploy(h, sha256hex(body)));
  return h;
}
// operações "de dono" (backup/restauração/apagar): para pacotes publicados pelo gateway o dono registrado no nó é a chave do gateway.
function ownerHeader(op, tenantId, extra = {}, args = []) {
  const ts = Date.now();
  return { op: 'fn_' + op, tenantId, owner: pubkey(), ts, sig: sign(canon.op(op, tenantId, ts, ...args)), ...extra };
}
const fail = (r, what) => { const h = r.header || {}; throw new Error(`${what}: ${h.err || 'sem resposta'}${h.detail ? ' (' + h.detail + ')' : ''}`); };

// Backup consistente do SQLite do cliente (API de backup online do nó): devolve os bytes do arquivo .sqlite.
async function backup(client, nodeId, tenantId, timeout = 30000) {
  const info = await client.request(nodeId, ownerHeader('backup_info', tenantId), null, timeout);
  if (!info.header || !info.header.ok) fail(info, 'backup_info');
  const size = Number(info.header.size), parts = [];
  for (let off = 0; off < size; off += CHUNK) {
    const r = await client.request(nodeId, ownerHeader('backup_get', tenantId, { offset: off, length: CHUNK }, [String(off), String(CHUNK)]), null, timeout);
    if (!r.header || !r.header.ok) fail(r, 'backup_get');
    parts.push(r.payload || Buffer.alloc(0));
  }
  const all = Buffer.concat(parts);
  if (sha256hex(all) !== info.header.sha256) throw new Error('sha256 do backup não confere');
  return { bytes: all, sha256: info.header.sha256 };
}
// Restaura um .sqlite (o nó valida com integrity_check ANTES de trocar o banco; se falhar, o atual é mantido).
async function restore(client, nodeId, tenantId, bytes, timeout = 30000) {
  const full = sha256hex(bytes), up = crypto.randomBytes(8).toString('hex');
  let last;
  for (let off = 0; off < bytes.length; off += CHUNK) {
    const chunk = bytes.subarray(off, off + CHUNK), isLast = off + CHUNK >= bytes.length;
    last = await client.request(nodeId, ownerHeader('restore_put', tenantId, { uploadId: up, offset: off, total: bytes.length, fullSha256: full, last: isLast },
      [up, String(off), String(bytes.length), full, String(isLast), sha256hex(chunk)]), chunk, timeout);
    if (!last.header || !last.header.ok) fail(last, 'restore_put');
  }
  return last.header;
}

module.exports = { pubkey, signInvoke, signDeploy, ownerHeader, backup, restore, canon, sha256hex, b58, CHUNK };
