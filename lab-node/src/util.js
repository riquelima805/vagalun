'use strict';
const crypto = require('crypto');
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

function b58enc(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0')), out = '';
  while (n > 0n) { out = ALPHA[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function b58dec(s) {
  if (typeof s !== 'string' || !s) return null;
  let n = 0n, zeros = 0;
  for (const c of s) { const i = ALPHA.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  for (const c of s) { if (c === '1') zeros++; else break; }
  let hex = n.toString(16); if (hex === '0') hex = ''; if (hex.length % 2) hex = '0' + hex;
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, 'hex')]);
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const sha256hex = (b) => sha256(b).toString('hex');

// Ed25519 (node:crypto). Cache pequeno de chaves públicas (como o cache LRU do Ed25519.kt).
const pubCache = new Map();
function pubKeyObj(raw) {
  const k = raw.toString('hex'); let o = pubCache.get(k);
  if (o) { pubCache.delete(k); pubCache.set(k, o); return o; }
  o = crypto.createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' });
  pubCache.set(k, o); if (pubCache.size > 64) pubCache.delete(pubCache.keys().next().value);
  return o;
}
function verifyB58(pubB58, message, sigB64) {
  try {
    const pub = b58dec(pubB58); if (!pub || pub.length !== 32) return false;
    const sig = Buffer.from(String(sigB64), 'base64'); if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.from(message, 'utf8'), pubKeyObj(pub), sig);
  } catch { return false; }
}
function privFromSeed(seed) { return crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' }); }
function pubRawFromPriv(priv) { const d = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }); return d.subarray(d.length - 32); }

// Frames binários little-endian (iguais ao vwire.h do vl-host)
class W {
  constructor() { this.a = []; }
  u8(v) { this.a.push(Buffer.from([v & 255])); return this; }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.a.push(b); return this; }
  i64(v) { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(Math.trunc(Number(v)))); this.a.push(b); return this; }
  str(s) { const b = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf8'); this.u32(b.length); this.a.push(b); return this; }
  done() { return Buffer.concat(this.a); }
}
class R {
  constructor(b) { this.b = b; this.p = 0; }
  need(n) { if (this.p + n > this.b.length) throw new Error('frame truncado'); }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  i64() { this.need(8); const v = Number(this.b.readBigInt64LE(this.p)); this.p += 8; return v; }
  str() { const n = this.u32(); this.need(n); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  s() { return this.str().toString('utf8'); }
}

class Mutex {
  constructor() { this.q = Promise.resolve(); }
  lock() { let rel; const p = new Promise((r) => { rel = r; }); const prev = this.q; this.q = prev.then(() => p); return prev.then(() => rel); }
}
// Semáforo (pedidos simultâneos por site). exclusive() pega todas as permissões (deploy/restore/delete).
class TenantLock {
  constructor(n) { this.n = Math.max(1, n); this.free = this.n; this.w = []; this.ex = new Mutex(); }
  _acq() { if (this.free > 0) { this.free--; return Promise.resolve(); } return new Promise((r) => this.w.push(r)); }
  _rel() { const nx = this.w.shift(); if (nx) nx(); else this.free++; }
  async shared(fn) { await this._acq(); try { return await fn(); } finally { this._rel(); } }
  async exclusive(fn) {
    const r = await this.ex.lock();
    try { for (let i = 0; i < this.n; i++) await this._acq(); try { return await fn(); } finally { for (let i = 0; i < this.n; i++) this._rel(); } }
    finally { r(); }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
module.exports = { b58enc, b58dec, sha256, sha256hex, verifyB58, privFromSeed, pubRawFromPriv, W, R, Mutex, TenantLock, sleep, log };
