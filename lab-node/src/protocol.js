'use strict';
// Porta de protocol/Protocol.kt. Os textos canônicos assinados DEVEM ficar idênticos aos do app e do gateway (functionsSign.js).
const ERR = {
  BUSY: ['busy', 503], LOW_BATTERY: ['low_battery', 503], THERMAL: ['thermal', 503], TIMEOUT: ['timeout', 504], OOM: ['oom', 507], QUOTA: ['quota', 507],
  SANDBOX_VIOLATION: ['sandbox_violation', 403], BAD_SIGNATURE: ['bad_signature', 401], STALE_EPOCH: ['stale_epoch', 409],
  SCRIPT_ERROR: ['script_error', 500], NOT_FOUND: ['not_found', 404], BAD_REQUEST: ['bad_request', 400], FORBIDDEN: ['forbidden', 403],
  NETWORK: ['network_not_allowed', 503], HOST_FAIL: ['host_fail', 502], UNKNOWN_BUNDLE: ['unknown_bundle', 409],
};
class ProtocolError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const E = (code, msg) => new ProtocolError(code, msg);

const ID_RE = /^[a-z0-9][a-z0-9-]{2,39}$/, SITE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const validId = (s) => typeof s === 'string' && ID_RE.test(s);
const validSite = (s) => typeof s === 'string' && SITE_RE.test(s);

const Canon = {
  invoke: (h, bodySha) => ['vagalun-invoke-v1', h.tenantId, h.siteId, String(h.epoch), h.reqId, h.method, h.path, h.query, String(h.maxMs), String(h.ts), bodySha].join('\n'),
  fnManifest: (tenant, site, version, pkgSha, ownerB58) => ['vagalun-fn-v1', tenant, site, String(version), pkgSha, 'main.lua', ownerB58].join('\n'),
  op: (op, tenant, ts, ...args) => ['vagalun-fn-op-v1', op, tenant, String(ts), ...args].join('\n'),
  deployBundle: (tenant, site, version, bundleHash, bodySha, ts) => ['vagalun-fn-deploy-v2', tenant, site, String(version), bundleHash, bodySha, String(ts)].join('\n'),
  response: (reqId, status, bodySha) => ['vagalun-invoke-resp-v1', reqId, String(status), bodySha].join('\n'),
};

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const hasCtl = (s, nl) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (nl ? (c === 10 || c === 13) : c < 0x20) return true; } return false; };
const optLong = (v, d) => { const n = Number(v); return v === undefined || v === null || v === '' || !Number.isFinite(n) ? d : Math.trunc(n); };

function parseInvoke(j) {
  const bad = (m) => { throw E('BAD_REQUEST', m); };
  const tenantId = String(j.tenantId ?? ''); if (!validId(tenantId)) bad('invalid tenantId');
  const siteId = String(j.siteId ?? ''); if (!validSite(siteId)) bad('invalid siteId');
  const method = String(j.method ?? 'GET').toUpperCase(); if (!METHODS.has(method)) bad('invalid method');
  const path = String(j.path ?? '/');
  if (!path || path.length > 2048 || !path.startsWith('/') || hasCtl(path, false)) bad('invalid path');
  const query = j.qs !== undefined ? String(j.qs ?? '') : (typeof j.query === 'string' ? j.query : '');
  if (query.length > 4096 || query.includes('\n')) bad('invalid query');
  const reqId = String(j.reqId ?? ''); if (!reqId || reqId.length > 64 || reqId.includes('\n')) bad('invalid reqId');
  const epoch = j.leaseEpoch !== undefined ? optLong(j.leaseEpoch, -1) : optLong(j.epoch, -1); if (epoch < 0) bad('invalid epoch');
  const ts = optLong(j.ts, -1); if (ts <= 0) bad('invalid ts');
  const headers = {}; let total = 0, count = 0;
  if (j.headers && typeof j.headers === 'object') {
    for (const k of Object.keys(j.headers)) {
      const key = k.toLowerCase(), v = String(j.headers[k] ?? '');
      if (HOP.has(key)) continue;
      total += key.length + v.length; count++;
      if (count > 32 || total > 8192 || hasCtl(v, true) || hasCtl(key, true)) bad('headers rejected');
      headers[key] = v;
    }
  }
  const gw = String(j.gw ?? ''), sig = String(j.sig ?? '');
  if (!gw || !sig) throw E('BAD_SIGNATURE', 'missing gw/sig');
  return { tenantId, siteId, epoch, reqId, method, path, query, headers, maxMs: optLong(j.maxMs, 0), ts, gw, sig, bundleHash: String(j.bundleHash ?? ''), version: optLong(j.version, 0) };
}

const Fx = {
  HEADER: 'x-vagalun-fx', MAX_LEG_BODY: 400 * 1024,
  PATHS: new Set(['/_fx/resume', '/_fx/hook', '/_fx/done']),
  isLeg: (p) => Fx.PATHS.has(p),
  guard(method, path) {
    if (!path.split('/').includes('_fx')) return;
    if (!Fx.isLeg(path)) throw E('BAD_REQUEST', 'reserved path');
    if (method !== 'POST') throw E('BAD_REQUEST', 'fx legs require POST');
  },
};
module.exports = { ERR, ProtocolError, E, validId, validSite, Canon, parseInvoke, Fx };
