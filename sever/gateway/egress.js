'use strict';
// Vagalun Functions — EGRESS: tudo que o backend Lua (sem internet) precisa do mundo externo passa por aqui.
//   1. Cofre de segredos por tenant (AES-256-GCM). O Lua NUNCA vê a chave: o gateway injeta na hora da chamada.
//   2. Chamada HTTP genérica para "alvos" declarados no manifest (base fixa; o Lua só escolhe método/caminho/corpo).
//      Anti-SSRF: só IP público (checado NA CONEXÃO, vale contra DNS rebinding), só https:443, sem redirect.
//   3. Verificação de assinatura de webhook por esquema (stripe, mercadopago, svix, hmac genérico, token, none).
// Esquemas e presets foram escritos a partir da documentação dos provedores e NÃO foram testados contra eles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const { rateLimited } = require('./rateLimit');

const SECRETS_FILE = process.env.FUNCTIONS_SECRETS_FILE || path.join(__dirname, 'data', 'functions-secrets.json');
const RAWKEY = process.env.FUNCTIONS_SECRET_KEY || '';
const KEY = RAWKEY.length >= 32 ? crypto.createHash('sha256').update(RAWKEY).digest() : null;
const MAX_REQ = 256 * 1024, MAX_RESP = 1024 * 1024, MAX_TO_LUA = 200 * 1024;
const dev = () => process.env.FUNCTIONS_EGRESS_DEV === '1';   // só testes: libera http e IP privado
const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/, SECRET_RE = /^[A-Z][A-Z0-9_]{1,63}$/, IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HDR_RE = /^[a-z0-9-]{1,64}$/;

// ───────────── cofre ─────────────
const secrets = new Map();   // `${tenantId}\0${NOME}` -> base64(iv|tag|ct)
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')))) secrets.set(k, v); } catch { /* primeira execução */ }
let sTimer;
function saveSecrets() {
  clearTimeout(sTimer);
  sTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true }); fs.writeFileSync(SECRETS_FILE, JSON.stringify(Object.fromEntries(secrets)), { mode: 0o600 }); }
    catch (e) { console.error('[egress] falha ao salvar cofre:', e.message); }
  }, 200);
  if (sTimer.unref) sTimer.unref();
}
const aad = (t, n) => Buffer.from(`${t}\0${n}`);   // amarra o texto cifrado ao "slot": não dá pra trocar um segredo por outro
const vault = {
  enabled: () => !!KEY,
  set(tenantId, name, value) {
    if (!KEY) throw new Error('FUNCTIONS_SECRET_KEY não configurada no gateway (mínimo 32 caracteres)');
    if (!SECRET_RE.test(name)) throw new Error(`nome de segredo inválido: ${name} (use MAIUSCULAS_E_NUMEROS)`);
    value = String(value);
    if (!value || value.length > 4096) throw new Error('valor do segredo vazio ou maior que 4 KB');
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
    c.setAAD(aad(tenantId, name));
    const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    secrets.set(`${tenantId}\0${name}`, Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'));
    saveSecrets();
  },
  get(tenantId, name) {
    const v = secrets.get(`${tenantId}\0${name}`);
    if (!v || !KEY) return null;
    try {
      const b = Buffer.from(v, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
      d.setAAD(aad(tenantId, name)); d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch { return null; }
  },
  del(tenantId, name) { secrets.delete(`${tenantId}\0${name}`); saveSecrets(); },
  names: (tenantId) => [...secrets.keys()].filter((k) => k.startsWith(tenantId + '\0')).map((k) => k.split('\0')[1]).sort(),
};

// ───────────── anti-SSRF ─────────────
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['2002::', 16], ['100::', 64]]) blocked.addSubnet(a, p, 'ipv6');
function isPublicIp(ip) {
  const v = net.isIP(ip);
  return !!v && !blocked.check(ip, v === 6 ? 'ipv6' : 'ipv4');   // ::ffff:a.b.c.d é tratado como o IPv4 correspondente
}
// lookup usado pelo socket: valida o IP que VAI ser usado na conexão (não um DNS consultado antes)
function safeLookup(hostname, opts, cb) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    const ok = dev() ? addrs : addrs.filter((a) => isPublicIp(a.address));
    if (!ok.length) return cb(Object.assign(new Error('destino não permitido (IP privado ou reservado)'), { code: 'EBLOCKED' }));
    if (opts && opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}

// ───────────── presets (atalhos de configuração; qualquer outro serviço usa "base" direto) ─────────────
const PRESETS = {
  mercadopago: { base: 'https://api.mercadopago.com', auth: { type: 'bearer' }, idemHeader: 'x-idempotency-key' },
  stripe: { base: 'https://api.stripe.com', auth: { type: 'bearer' }, idemHeader: 'idempotency-key', encoding: 'form' },
  resend: { base: 'https://api.resend.com', auth: { type: 'bearer' }, idemHeader: 'idempotency-key' },
  sendgrid: { base: 'https://api.sendgrid.com', auth: { type: 'bearer' } },
};
const AUTH_TYPES = new Set(['none', 'bearer', 'basic', 'header', 'query']);

function resolveTarget(manifest, name) {
  const r = manifest.egress && manifest.egress[name];
  if (!r || typeof r !== 'object') return null;
  const p = r.preset ? PRESETS[r.preset] : null;
  if (r.preset && !p) return null;
  const cfg = { ...(p || {}), ...r, auth: { type: 'none', ...((p && p.auth) || {}), ...(r.auth || {}) }, headers: { ...((p && p.headers) || {}), ...(r.headers || {}) } };
  if (r.secret && !cfg.auth.secret) cfg.auth.secret = r.secret;
  return cfg;
}

// Valida os blocos "egress" e "hooks" do manifest no deploy. Devolve { error } ou { warnings: [] }.
function validateFx(m) {
  for (const [name, r] of Object.entries(m.egress || {})) {
    if (!NAME_RE.test(name)) return { error: `egress: nome de alvo inválido "${name}" (minúsculas, números e _)` };
    if (!r || typeof r !== 'object') return { error: `egress.${name}: precisa ser um objeto` };
    if (r.preset && !PRESETS[r.preset]) return { error: `egress.${name}: preset desconhecido "${r.preset}" (${Object.keys(PRESETS).join(', ')})` };
    const cfg = resolveTarget(m, name);
    let u; try { u = new URL(cfg.base); } catch { return { error: `egress.${name}: "base" ausente ou inválida` }; }
    if (u.protocol !== 'https:' && !(dev() && u.protocol === 'http:')) return { error: `egress.${name}: base precisa ser https` };
    if (u.username || u.password || u.search || u.hash) return { error: `egress.${name}: base não pode ter credencial, query ou #` };
    if (!dev() && (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) || u.hostname === 'localhost' || (u.port && u.port !== '443'))) return { error: `egress.${name}: use um nome de domínio público na porta 443` };
    if (!AUTH_TYPES.has(cfg.auth.type)) return { error: `egress.${name}: auth.type inválido` };
    if (cfg.auth.type !== 'none' && !SECRET_RE.test(cfg.auth.secret || '')) return { error: `egress.${name}: auth precisa de "secret" (nome em MAIUSCULAS)` };
    if ((cfg.auth.type === 'header' || cfg.auth.type === 'query') && !/^[A-Za-z0-9_-]{1,64}$/.test(cfg.auth.name || '')) return { error: `egress.${name}: auth.name obrigatório` };
  }
  for (const [name, h] of Object.entries(m.hooks || {})) {
    if (!NAME_RE.test(name)) return { error: `hooks: nome inválido "${name}"` };
    if (!h || !SCHEMES[h.scheme]) return { error: `hooks.${name}: scheme inválido (${Object.keys(SCHEMES).join(', ')})` };
    if (!IDENT_RE.test(h.fn || '')) return { error: `hooks.${name}: "fn" precisa ser o nome de uma função Lua` };
    if (h.scheme !== 'none' && !SECRET_RE.test(h.secret || '')) return { error: `hooks.${name}: "secret" obrigatório (nome em MAIUSCULAS)` };
    if ((h.scheme === 'hmac' || h.scheme === 'token') && !HDR_RE.test(String(h.header || '').toLowerCase())) return { error: `hooks.${name}: "header" obrigatório para ${h.scheme}` };
    if (h.scheme === 'hmac' && h.algo && !['sha1', 'sha256', 'sha512'].includes(h.algo)) return { error: `hooks.${name}: algo inválido` };
  }
  return { warnings: [] };
}
const secretNames = (m) => {
  const s = new Set();
  for (const n of Object.keys(m.egress || {})) { const c = resolveTarget(m, n); if (c && c.auth.type !== 'none' && c.auth.secret) s.add(c.auth.secret); }
  for (const h of Object.values(m.hooks || {})) if (h.scheme !== 'none' && h.secret) s.add(h.secret);
  return [...s];
};
const missingSecrets = (b) => secretNames(b.manifest).filter((n) => !vault.get(b.tenantId, n));

// ───────────── chamada HTTP ─────────────
const fail = (err, detail) => ({ ok: false, err, detail });
const LUA_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'x-request-id', 'if-none-match', 'if-match', 'idempotency-key', 'x-idempotency-key']);
const KEEP_RESP = ['content-type', 'location', 'retry-after', 'etag', 'x-request-id', 'request-id'];
const inflight = new Map();

function formPairs(v, key, out) {
  if (v === null || v === undefined) return;
  if (Array.isArray(v)) v.forEach((x, i) => formPairs(x, `${key}[${i}]`, out));
  else if (typeof v === 'object') for (const [k, x] of Object.entries(v)) formPairs(x, key ? `${key}[${k}]` : k, out);
  else out.push([key, String(v)]);
}
function buildUrl(cfg, spec) {
  const base = new URL(cfg.base), p = String(spec.path || '');
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 2048 || /[?#\\\u0000-\u001f]/.test(p)) return null;   // query vai em spec.query
  let dec; try { dec = decodeURIComponent(p); } catch { return null; }
  if (dec.split('/').some((s) => s === '..' || s === '.') || /[\\\u0000-\u001f]/.test(dec)) return null;
  const u = new URL(base.origin + base.pathname.replace(/\/+$/, '') + p);
  if (u.origin !== base.origin) return null;
  const q = spec.query;
  if (q && typeof q === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(q)) for (const x of Array.isArray(v) ? v : [v]) {
      if (++n > 50 || !['string', 'number', 'boolean'].includes(typeof x)) return null;
      u.searchParams.append(k, String(x));
    }
  }
  return u;
}
function doRequest(u, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({ protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: u.pathname + u.search,
      method, headers, lookup: safeLookup, agent: false }, (res) => {
      const parts = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > MAX_RESP) { req.destroy(Object.assign(new Error('resposta maior que 1 MB'), { code: 'EBIG' })); return; } parts.push(c); });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(parts) }); });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('tempo esgotado'), { code: 'ETIMEOUT' })), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    if (body) req.write(body);
    req.end();
  });
}

// spec: { target, method, path, query, headers, json | form | text, idem }  ->  { ok, status, headers, text, json } | { ok:false, err, detail }
async function call(b, spec) {
  const t0 = Date.now();
  if (!spec || typeof spec !== 'object') return fail('bad_request', 'chamada inválida');
  const cfg = resolveTarget(b.manifest, String(spec.target || ''));
  if (!cfg) return fail('egress_not_allowed', `alvo "${spec.target}" não está em manifest.egress`);
  const method = String(spec.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return fail('bad_request', 'método inválido');
  const u = buildUrl(cfg, spec);
  if (!u || u.toString().length > 4096) return fail('bad_request', 'path/query inválidos');
  if (!dev() && (u.protocol !== 'https:' || (u.port && u.port !== '443') || net.isIP(u.hostname.replace(/^\[|\]$/g, '')))) return fail('blocked', 'destino não permitido');
  if (rateLimited(`fxe:${b.tenantId}`, 600, 60_000)) return fail('rate_limited', 'limite de chamadas externas por minuto');
  if ((inflight.get(b.tenantId) || 0) >= 8) return fail('busy', 'muitas chamadas externas simultâneas');

  const h = {};
  for (const [k, v] of Object.entries(spec.headers && typeof spec.headers === 'object' ? spec.headers : {})) {
    const lk = String(k).toLowerCase();
    if (LUA_HEADERS.has(lk) && typeof v === 'string' && v.length <= 1024 && !/[\r\n]/.test(v)) h[lk] = v;
  }
  for (const [k, v] of Object.entries(cfg.headers)) if (HDR_RE.test(k.toLowerCase()) && typeof v === 'string') h[k.toLowerCase()] = v.replace(/[\r\n]/g, '');
  const a = cfg.auth;
  if (a.type !== 'none') {
    const s = vault.get(b.tenantId, a.secret);
    if (!s) return fail('secret_missing', `segredo ${a.secret} não cadastrado`);
    if (a.type === 'bearer') h.authorization = `Bearer ${s}`;
    else if (a.type === 'basic') h.authorization = 'Basic ' + Buffer.from(s).toString('base64');
    else if (a.type === 'header') h[String(a.name).toLowerCase()] = s;
    else u.searchParams.set(a.name, s);
  }
  if (spec.idem !== undefined) {
    if (typeof spec.idem !== 'string' || !spec.idem || spec.idem.length > 200) return fail('bad_request', 'idem inválido');
    h[cfg.idemHeader || 'idempotency-key'] = spec.idem;
  }
  let body = null;
  if (method !== 'GET') {
    if (spec.form !== undefined || (cfg.encoding === 'form' && spec.json !== undefined)) {
      const out = []; formPairs(spec.form !== undefined ? spec.form : spec.json, '', out);
      body = Buffer.from(out.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&'));
      h['content-type'] = 'application/x-www-form-urlencoded';
    } else if (spec.json !== undefined) { body = Buffer.from(JSON.stringify(spec.json)); h['content-type'] = 'application/json'; }
    else if (typeof spec.text === 'string') { body = Buffer.from(spec.text); h['content-type'] = h['content-type'] || 'text/plain; charset=utf-8'; }
    if (body && body.length > MAX_REQ) return fail('bad_request', 'corpo maior que 256 KB');
    h['content-length'] = String(body ? body.length : 0);
  }
  h['user-agent'] = h['user-agent'] || 'Vagalun-Functions/1';

  inflight.set(b.tenantId, (inflight.get(b.tenantId) || 0) + 1);
  try {
    const r = await doRequest(u, { method, headers: h, body, timeoutMs: Math.min(Number(cfg.timeoutMs) || 10000, 20000) });
    console.log(`[fx] ${b.domain} ${cfg.preset || spec.target} ${method} ${u.pathname} -> ${r.status} ${Date.now() - t0}ms`);   // sem query: pode levar chave
    const out = { ok: true, status: r.status, headers: {} };
    for (const k of KEEP_RESP) if (typeof r.headers[k] === 'string') out.headers[k] = r.headers[k];
    if (r.buf.length > MAX_TO_LUA) return { ...out, ok: false, err: 'too_large', detail: 'resposta maior que 200 KB' };
    out.text = r.buf.toString('utf8');
    if (/json/i.test(out.headers['content-type'] || '')) { try { out.json = JSON.parse(out.text); } catch { /* não era JSON */ } }
    return out;
  } catch (e) {
    console.error(`[fx] ${b.domain} ${cfg.preset || spec.target} ${method} ${u.pathname} falhou: ${e.message}`);
    return fail(e.code === 'EBLOCKED' ? 'blocked' : e.code === 'ETIMEOUT' ? 'timeout' : 'network', e.message);
  } finally { inflight.set(b.tenantId, Math.max(0, (inflight.get(b.tenantId) || 1) - 1)); }
}
// várias chamadas em paralelo -> { id: resultado }
async function callAll(b, calls) {
  const out = {};
  await Promise.all(calls.map(async (c) => { out[c.id] = await call(b, c); }));
  return out;
}

// ───────────── webhooks de entrada ─────────────
const hmac = (algo, key, data, enc) => crypto.createHmac(algo, key).update(data).digest(enc);
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const jsonOf = (raw) => { try { return JSON.parse(raw.toString('utf8')); } catch { return null; } };
const TOL_S = 300;
const nowOk = (tsSeconds) => Math.abs(Date.now() / 1000 - Number(tsSeconds)) <= TOL_S;
const bad = (err) => ({ ok: false, err });

const SCHEMES = {
  none: () => ({ ok: true }),   // sem assinatura do provedor: o Lua DEVE reconferir o fato na API do provedor (fx.call)
  stripe({ secret, headers, raw }) {
    const kv = String(headers['stripe-signature'] || '').split(',').map((s) => s.trim().split('='));
    const t = (kv.find((p) => p[0] === 't') || [])[1], sigs = kv.filter((p) => p[0] === 'v1').map((p) => p[1]);
    if (!t || !sigs.length) return bad('assinatura ausente');
    if (!nowOk(t)) return bad('timestamp fora da tolerância');
    const exp = hmac('sha256', secret, Buffer.concat([Buffer.from(`${t}.`), raw]), 'hex');
    return sigs.some((s) => eq(exp, s)) ? { ok: true, eventId: (jsonOf(raw) || {}).id } : bad('assinatura inválida');
  },
  mercadopago({ secret, headers, raw, query }) {
    const sig = Object.fromEntries(String(headers['x-signature'] || '').split(',').map((kv) => kv.trim().split('=').map((s) => s.trim())));
    if (!sig.ts || !sig.v1) return bad('assinatura ausente');
    const ts = Number(sig.ts);
    if (!nowOk(ts > 1e12 ? ts / 1000 : ts)) return bad('timestamp fora da tolerância');
    const body = jsonOf(raw) || {}, dataId = String(query['data.id'] || (body.data && body.data.id) || ''), rid = headers['x-request-id'];
    const manifest = (dataId ? `id:${dataId.toLowerCase()};` : '') + (rid ? `request-id:${rid};` : '') + `ts:${sig.ts};`;
    return eq(hmac('sha256', secret, manifest, 'hex'), sig.v1) ? { ok: true, eventId: body.id ? `mp:${body.id}` : undefined } : bad('assinatura inválida');
  },
  svix({ secret, headers, raw }) {   // Resend, Clerk e outros
    const id = headers['svix-id'], ts = headers['svix-timestamp'], sigs = String(headers['svix-signature'] || '');
    if (!id || !ts || !sigs) return bad('assinatura ausente');
    if (!nowOk(ts)) return bad('timestamp fora da tolerância');
    const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
    const exp = hmac('sha256', key, Buffer.concat([Buffer.from(`${id}.${ts}.`), raw]), 'base64');
    return sigs.split(' ').some((s) => { const [v, sg] = s.split(','); return v === 'v1' && sg && eq(exp, sg); }) ? { ok: true, eventId: id } : bad('assinatura inválida');
  },
  hmac({ secret, headers, raw, cfg }) {   // GitHub / Meta (sha256=hex), Shopify (base64), etc.
    let got = String(headers[String(cfg.header).toLowerCase()] || '');
    if (cfg.prefix) { if (!got.startsWith(cfg.prefix)) return bad('assinatura ausente'); got = got.slice(cfg.prefix.length); }
    if (!got) return bad('assinatura ausente');
    const exp = hmac(cfg.algo || 'sha256', secret, raw, cfg.encoding === 'base64' ? 'base64' : 'hex');
    const id = cfg.idHeader && headers[String(cfg.idHeader).toLowerCase()];
    return eq(exp, got) ? { ok: true, eventId: id || undefined } : bad('assinatura inválida');
  },
  token({ secret, headers, raw, cfg }) {   // provedor que manda um token fixo num header
    const got = headers[String(cfg.header).toLowerCase()];
    return got && eq(got, secret) ? { ok: true, eventId: (jsonOf(raw) || {}).id } : bad('token inválido');
  },
};
// -> { ok, eventId?, status?, err? }
function verifyHook(b, cfg, { headers, raw, query }) {
  const fn = SCHEMES[cfg.scheme];
  if (!fn) return { ok: false, status: 500, err: 'scheme desconhecido' };
  let secret = '';
  if (cfg.scheme !== 'none') {
    secret = vault.get(b.tenantId, cfg.secret);
    if (!secret) return { ok: false, status: 503, err: 'segredo do webhook não cadastrado' };
  }
  const r = fn({ secret, headers, raw, query: query || {}, cfg });
  return r.ok ? r : { ok: false, status: 401, err: r.err };
}

module.exports = { vault, secretNames, call, callAll, resolveTarget, validateFx, missingSecrets, verifyHook, isPublicIp, PRESETS, SCHEMES: Object.keys(SCHEMES), NAME_RE, IDENT_RE };
