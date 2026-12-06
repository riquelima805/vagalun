'use strict';
// Vagalun Functions no gateway: guarda pacotes de backend (Lua) por domínio e encaminha /api/* ao nó de
// computação via relay (op 'invoke'). Protocolo com o nó: ver FUNCTIONS.md e FUNCTIONS-FX.md. Só nós da lista de permitidos recebem código.
//
// FX (novo): o Lua não tem internet. Ele PEDE efeitos e o gateway executa (egress.js):
//   - fx.call  : o nó devolve { fx: { calls, resume, state } }; o gateway faz as chamadas externas e reinvoca o nó em
//                /_fx/resume com os resultados (o nó fica livre enquanto a rede responde). Dentro do mesmo pedido do cliente.
//   - fx.queue : efeitos assíncronos (e-mail, notificação) com retry; opcionalmente avisam o Lua depois (/_fx/done).
//   - webhooks : POST /_hook/<nome> no domínio do site. O gateway confere a assinatura, grava na fila e responde 200;
//                depois entrega ao Lua (/_fx/hook) com retry até o nó aceitar.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const content = require('./content');
const mime = require('./mime');
const { rateLimited, clientIp } = require('./rateLimit');
const fsign = require('./functionsSign');   // assinatura gateway -> nó (o nó Android recusa mensagens sem ela)
const egress = require('./egress');

const DATA_FILE = process.env.FUNCTIONS_DATA_FILE || path.join(__dirname, 'data', 'functions.json');
const QUEUE_FILE = process.env.FUNCTIONS_QUEUE_FILE || path.join(__dirname, 'data', 'functions-queue.json');
const MAX_BODY = 256 * 1024, MAX_RESP = 1024 * 1024, MAX_BUNDLE = 512 * 1024, MAX_FILES = 100;
const MAX_HOPS = 4, FX_BUDGET_MS = 25_000, MAX_STATE = 16 * 1024, MAX_ENV = 400 * 1024, HOOK_MAX = 64 * 1024, QUEUE_MAX = 5000, MAX_DEAD = 200;
const BACKOFF = (process.env.FUNCTIONS_FX_BACKOFF_MS || '5000,30000,120000,600000,1800000,3600000,10800000,21600000').split(',').map(Number);
const FWD = ['authorization', 'content-type', 'accept', 'accept-language', 'user-agent', 'cookie', 'x-requested-with'];
const OUT = ['content-type', 'cache-control', 'location', 'etag', 'set-cookie'];
const HOOK_FWD_DROP = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'host', 'connection']);
const SOFT_ERR = new Set(['busy', 'low_battery', 'thermal']); // recusas do aparelho: tenta outro nó
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bundles = new Map();   // domínio -> pacote
const nodes = new Set((process.env.FUNCTIONS_LAB_NODES || '').split(',').map((s) => s.trim()).filter(Boolean));
const cooldown = new Map();  // nodeId -> ms até voltar a receber
const sticky = new Map();    // domínio -> último nó que respondeu ("casa" do banco: cada nó tem o SEU SQLite, sem replicação)
const stats = new Map();     // domínio -> contadores
const queue = new Map();     // id -> item da fila durável (efeitos e entregas)
const seen = new Map();      // `${domínio}|${hook}|${eventId}` -> ts (deduplicação de webhooks)

try {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  for (const b of d.bundles || []) bundles.set(b.domain, b);
  for (const n of d.nodes || []) nodes.add(n);
  for (const [k, v] of Object.entries(d.home || {})) sticky.set(k, v);
} catch { /* primeira execução */ }
try {
  const q = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
  for (const i of q.items || []) { i.busy = false; queue.set(i.id, i); }
  for (const [k, v] of q.seen || []) seen.set(k, v);
} catch { /* fila vazia */ }
let saveTimer, qTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify({ bundles: [...bundles.values()], nodes: [...nodes], home: Object.fromEntries(sticky) })); }
    catch (e) { console.error('[functions] falha ao salvar:', e.message); }
  }, 300);
  if (saveTimer.unref) saveTimer.unref();
}
function qsave() {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(QUEUE_FILE), { recursive: true }); fs.writeFileSync(QUEUE_FILE, JSON.stringify({ items: [...queue.values()].map(({ busy, ...i }) => i), seen: [...seen] })); }
    catch (e) { console.error('[functions] falha ao salvar a fila:', e.message); }
  }, 200);
  if (qTimer.unref) qTimer.unref();
}

function send(res, status, obj, extra = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...extra });
  res.end(b);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0, over = false;
    // passou do limite: descarta o resto (sem derrubar o socket, pra ainda dar tempo de responder 413)
    req.on('data', (c) => { n += c.length; if (over) { if (n > max * 8) req.destroy(); return; } if (n > max) { over = true; parts.length = 0; reject(new Error('corpo grande demais')); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
const stat = (d) => { if (!stats.has(d)) stats.set(d, { requests: 0, errors: 0, bytesIn: 0, bytesOut: 0, cpuMs: 0, fxCalls: 0, hooks: 0 }); return stats.get(d); };
const cleanPath = (p) => typeof p === 'string' && p.length < 200 && !p.includes('..') && !p.includes('\\') && !p.startsWith('/');
const limitMs = (b) => (b.manifest.limits && Number(b.manifest.limits.timeout_ms)) || 500;

function validate(body) {
  const domain = String(body.domain || '').toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]{1,251}[a-z0-9])$/.test(domain)) return { error: 'domínio inválido' };
  const m = body.manifest;
  if (!m || typeof m !== 'object' || typeof m.entry !== 'string') return { error: 'manifest inválido (precisa de entry)' };
  const files = body.files || {};
  const names = Object.keys(files);
  if (!names.length || names.length > MAX_FILES || !names.every(cleanPath)) return { error: 'files inválido (1 a 100 caminhos relativos)' };
  let total = 0;
  for (const n of names) total += Buffer.from(files[n], 'base64').length;
  if (total > MAX_BUNDLE) return { error: 'pacote maior que 512 KB' };
  if (!files[m.entry]) return { error: `entry ${m.entry} não está em files` };
  const routes = Object.entries(m.routes || {}).filter(([, t]) => t === 'fn').map(([p]) => p);
  if (!routes.length) return { error: 'manifest.routes precisa de ao menos uma rota com valor fn' };
  const fx = egress.validateFx(m);
  if (fx.error) return { error: fx.error };
  const h = crypto.createHash('sha256').update(JSON.stringify(m));
  for (const n of names.sort()) h.update(n + '\0').update(Buffer.from(files[n], 'base64'));
  return { bundle: { domain, siteId: String(body.siteId || domain), tenantId: crypto.createHash('sha256').update(domain).digest('hex').slice(0, 16),
    manifest: m, files, static: body.static || null, routes, hash: h.digest('hex'), version: 1, updatedAt: Date.now() } };
}
// Caminhos reservados da plataforma: o gateway responde, o pacote de funções não os vê.
const isPlatformPath = (p) => p.startsWith('/__vgl/') || p === '/vagalun-sw.js' || p.startsWith('/raw/') || p.startsWith('/p2p/');
const isFnRoute = (b, p) => b.routes.some((r) => (r.endsWith('/*') ? p.startsWith(r.slice(0, -1)) : p === r));

function pickNodes(domain) {
  const now = Date.now();
  const list = [...nodes].filter((n) => (cooldown.get(n) || 0) < now);
  const s = sticky.get(domain);
  return s && list.includes(s) ? [s, ...list.filter((n) => n !== s)] : list;
}
// Nó que tem o banco do site. Webhooks e callbacks vão SÓ pra ele (outro nó teria outro banco). Ignora cooldown: a fila já tem retry.
function homeOf(domain) {
  const s = sticky.get(domain);
  return s && nodes.has(s) ? s : ([...nodes][0] || null);
}
const setHome = (domain, nodeId) => { if (sticky.get(domain) !== nodeId) { sticky.set(domain, nodeId); save(); } };

async function deployToNode(client, nodeId, b) {
  const body = Buffer.from(JSON.stringify({ files: b.files }));
  const header = fsign.signDeploy({ op: 'fn_deploy', tenantId: b.tenantId, siteId: b.siteId, bundleHash: b.hash, version: b.version, manifest: b.manifest }, body);
  const r = await client.request(nodeId, header, body, 15000);
  if (!r.header || !r.header.ok) throw new Error('nó recusou o pacote: ' + ((r.header && (r.header.err + (r.header.detail ? ' ' + r.header.detail : ''))) || 'sem resposta'));
}

// ───────────── pernas de invoke e continuação de efeitos ─────────────
// Uma perna: invoke assinado ao nó (reimplanta o pacote se ele não conhece). reqId/ts/assinatura NOVOS a cada tentativa (o nó recusa reqId repetido).
async function leg(client, nodeId, b, base, qs, body, maxMs) {
  const mk = () => fsign.signInvoke(base, qs, body);
  let r = await client.request(nodeId, mk(), body, maxMs + 5000);
  if (r.header && r.header.err === 'unknown_bundle') {
    await deployToNode(client, nodeId, b);
    r = await client.request(nodeId, mk(), body, maxMs + 5000);
  }
  return r;
}
// Pernas internas (/_fx/resume|hook|done): o caminho reservado "_fx" nunca chega do público (tryHandle bloqueia), então o nó
// pode confiar nele (assinado como qualquer invoke) e ler o envelope JSON do corpo: { kind, fn, state, results | result | event }.
const fxBase = (b, kind, maxMs) => ({ op: 'invoke', tenantId: b.tenantId, siteId: b.siteId, version: b.version, bundleHash: b.hash, epoch: 0,
  method: 'POST', path: `/_fx/${kind}`, query: {}, headers: {}, maxMs });

// Continuação: o nó fica livre; falhas suaves tentam o MESMO nó de novo (o estado do pedido está no banco dele).
async function resumeLeg(client, nodeId, b, env, maxMs) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await leg(client, nodeId, b, fxBase(b, 'resume', maxMs), '', env, maxMs);
      if (!(r.header && SOFT_ERR.has(r.header.err))) return r;
      last = r;
    } catch (e) { last = { header: { ok: false, err: 'node_unreachable', detail: e.message } }; }
    if (i < 2) await sleep(300 * 3 ** i);
  }
  return last;
}
function checkCalls(fx) {
  if (!Array.isArray(fx.calls) || !fx.calls.length || fx.calls.length > 4) return 'fx.calls precisa ter de 1 a 4 chamadas';
  if (!egress.IDENT_RE.test(fx.resume || '')) return 'fx.resume inválido (nome de função Lua)';
  if (JSON.stringify(fx.state === undefined ? null : fx.state).length > MAX_STATE) return 'fx.state maior que 16 KB';
  const ids = new Set();
  for (const c of fx.calls) {
    if (!c || typeof c !== 'object' || !egress.IDENT_RE.test(c.id || '') || ids.has(c.id)) return 'fx.calls[].id inválido ou repetido';
    ids.add(c.id);
  }
  return null;
}
// Recebe a resposta de uma perna e, enquanto o nó pedir efeitos (fx.calls), executa e reinvoca. Nunca lança.
// r.pinned = true quando já houve salto: o estado do pedido está no banco DESTE nó, então não dá pra tentar outro.
async function drive(client, nodeId, b, r, maxMs) {
  const t0 = Date.now(), st = stat(b.domain);
  let hops = 0;
  try {
    for (;;) {
      const h = r.header || {};
      if (!h.ok) return hops ? { ...r, pinned: true } : r;
      const fx = h.fx && typeof h.fx === 'object' ? h.fx : null;
      if (fx && Array.isArray(fx.queue)) enqueueEffects(b, fx.queue);
      if (!fx || fx.calls === undefined) return hops ? { ...r, pinned: true } : r;
      if (++hops > MAX_HOPS || Date.now() - t0 > FX_BUDGET_MS) return { header: { ok: false, err: 'fx_limit', detail: 'encadeamento de efeitos passou do limite' }, pinned: true };
      const bad = checkCalls(fx);
      if (bad) return { header: { ok: false, err: 'fx_invalid', detail: bad }, pinned: true };
      st.cpuMs += Number(h.cpuMs) || 0; st.fxCalls += fx.calls.length;
      const results = await egress.callAll(b, fx.calls);
      const env = Buffer.from(JSON.stringify({ kind: 'resume', fn: fx.resume, state: fx.state === undefined ? null : fx.state, results }));
      if (env.length > MAX_ENV) return { header: { ok: false, err: 'fx_invalid', detail: 'resultados das chamadas grandes demais' }, pinned: true };
      r = await resumeLeg(client, nodeId, b, env, maxMs);
    }
  } catch (e) { return { header: { ok: false, err: 'node_unreachable', detail: e.message }, pinned: true }; }
}

async function invoke(req, res, b, pathname) {
  const ip = clientIp(req), st = stat(b.domain);
  if (rateLimited(`fn:${ip}:${b.domain}`, 100000, 60_000)) return send(res, 429, { error: 'rate limit' }, { 'Retry-After': '5' });
  let body;
  try { body = await readBody(req, MAX_BODY); } catch { return send(res, 413, { error: 'corpo grande demais (máx 256 KB)' }, { Connection: 'close' }); }
  const headers = { 'x-forwarded-for': ip };
  for (const k of FWD) if (req.headers[k]) headers[k] = String(req.headers[k]).slice(0, 2048);
  const maxMs = limitMs(b);
  const qs = new URL(req.url, 'http://x').search.slice(1);   // string crua: é ela que o nó verifica na assinatura
  if (qs.length > 4096) return send(res, 414, { error: 'query string grande demais (máx 4096)' });
  const base = { op: 'invoke', tenantId: b.tenantId, siteId: b.siteId, version: b.version, bundleHash: b.hash, epoch: 0,
    method: req.method, path: pathname, query: Object.fromEntries(new URL(req.url, 'http://x').searchParams), headers, maxMs };
  st.requests++; st.bytesIn += body.length;
  const cands = pickNodes(b.domain);
  if (!cands.length) { st.errors++; return send(res, 503, { error: 'nenhum nó de computação disponível' }, { 'Retry-After': '10' }); }
  let last = 'sem resposta';
  for (const nodeId of cands) {
    try {
      const client = await content.getRelayClient();
      let r = await leg(client, nodeId, b, base, qs, body, maxMs);
      r = await drive(client, nodeId, b, r, maxMs);   // efeitos (fx.call) são resolvidos aqui, no mesmo pedido do cliente
      const h = r.header || {};
      if (h.ok) {
        const out = r.payload || Buffer.alloc(0);
        if (out.length > MAX_RESP) { st.errors++; return send(res, 502, { error: 'resposta maior que 1 MB' }); }
        const hdr = { 'Cache-Control': 'no-store', 'Content-Length': out.length };
        for (const k of OUT) if (h.headers && typeof h.headers[k] === 'string') hdr[k] = h.headers[k].replace(/[\r\n]/g, '').slice(0, 2048);
        setHome(b.domain, nodeId); st.bytesOut += out.length; st.cpuMs += Number(h.cpuMs) || 0;
        res.writeHead(Number.isInteger(h.status) && h.status >= 100 && h.status < 600 ? h.status : 200, hdr);
        return res.end(req.method === 'HEAD' ? undefined : out);
      }
      last = h.err || 'erro';
      if (h.err === 'bad_signature') console.error('[functions] nó', nodeId, 'recusou a assinatura:', h.detail, '— cadastre a chave', fsign.pubkey(), 'na tela Config do app');
      if (SOFT_ERR.has(h.err) && !r.pinned) { cooldown.set(nodeId, Date.now() + 10_000); continue; }
      st.errors++; // erro do código do cliente ou do sandbox: outro nó daria o mesmo resultado (ou, após efeitos, o banco é deste nó)
      const unavailable = r.pinned && (SOFT_ERR.has(h.err) || h.err === 'node_unreachable');
      return send(res, h.err === 'timeout' ? 504 : unavailable ? 503 : 502, { error: h.err || 'erro', detail: h.detail }, unavailable ? { 'Retry-After': '5' } : {});
    } catch (e) { last = e.message; cooldown.set(nodeId, Date.now() + 20_000); }
  }
  st.errors++;
  send(res, 503, { error: 'nós de computação indisponíveis', detail: last }, { 'Retry-After': '10' });
}

// ───────────── fila durável: efeitos assíncronos e entregas ao Lua (webhook / done) ─────────────
// Entrega "pelo menos uma vez": o Lua deve ser idempotente (recebe event_id). Retry com backoff; esgotou -> "morta" (ver /admin/functions/queue).
function qadd(item) {
  if (queue.size >= QUEUE_MAX) return null;
  const it = { ...item, id: crypto.randomBytes(8).toString('hex'), attempts: 0, next: Date.now(), createdAt: Date.now() };
  queue.set(it.id, it); qsave(); setImmediate(pump);
  return it;
}
function enqueueEffects(b, list) {
  for (const e of list.slice(0, 8)) {
    if (!e || typeof e !== 'object' || typeof e.target !== 'string') continue;
    if (e.done !== undefined && !egress.IDENT_RE.test(e.done)) continue;
    if (JSON.stringify(e.state === undefined ? null : e.state).length > MAX_STATE) continue;
    const spec = { target: e.target, method: e.method, path: e.path, query: e.query, headers: e.headers, json: e.json, form: e.form, text: e.text, idem: e.idem };
    if (!qadd({ kind: 'effect', domain: b.domain, spec, done: e.done, state: e.state === undefined ? null : e.state })) console.error('[functions] fila cheia: efeito descartado', b.domain, e.target);
  }
}
const retryable = (r) => (r.ok ? r.status >= 500 || r.status === 429 || r.status === 408 : !['egress_not_allowed', 'bad_request', 'blocked', 'too_large'].includes(r.err));

async function deliverItem(b, it) {
  const nodeId = homeOf(b.domain);
  if (!nodeId) return { ok: false, err: 'nenhum nó de computação cadastrado' };
  const maxMs = limitMs(b);
  let env;
  if (it.deliver === 'hook') {
    const text = Buffer.from(it.raw, 'base64').toString('utf8');
    let json = null; try { json = JSON.parse(text); } catch { /* corpo não-JSON */ }
    env = { kind: 'hook', fn: it.fn, name: it.name, event_id: it.eventId, headers: it.headers, query: it.query, body: text, json };
  } else env = { kind: 'done', fn: it.fn, state: it.state === undefined ? null : it.state, result: it.result };
  const body = Buffer.from(JSON.stringify(env));
  try {
    const client = await content.getRelayClient();
    let r = await leg(client, nodeId, b, fxBase(b, it.deliver, maxMs), '', body, maxMs);
    r = await drive(client, nodeId, b, r, maxMs);
    const h = r.header || {};
    if (h.ok && !(Number.isInteger(h.status) && h.status >= 400)) { setHome(b.domain, nodeId); return { ok: true }; }
    return { ok: false, err: h.err || `HTTP ${h.status}`, detail: h.detail };
  } catch (e) { return { ok: false, err: e.message }; }
}
function markDead(it, why) {
  it.dead = true; it.lastError = why; it.diedAt = Date.now();
  const dead = [...queue.values()].filter((i) => i.dead);
  for (const old of dead.sort((a, b) => a.diedAt - b.diedAt).slice(0, Math.max(0, dead.length - MAX_DEAD))) queue.delete(old.id);
}
async function runItem(it) {
  it.busy = true;
  try {
    const b = bundles.get(it.domain);
    if (!b) { markDead(it, 'domínio sem pacote'); return; }
    let ok, err, res;
    if (it.kind === 'effect') {
      res = await egress.call(b, it.spec); stat(b.domain).fxCalls++;
      ok = !retryable(res); err = res.err || `HTTP ${res.status}`;
    } else { const d = await deliverItem(b, it); ok = d.ok; err = d.err + (d.detail ? ': ' + d.detail : ''); }
    if (ok) {
      if (it.kind === 'effect' && it.done) qadd({ kind: 'deliver', deliver: 'done', domain: it.domain, fn: it.done, state: it.state, result: res });
      queue.delete(it.id);
    } else {
      it.attempts++; it.lastError = err;
      if (it.attempts > BACKOFF.length) {
        if (it.kind === 'effect' && it.done) qadd({ kind: 'deliver', deliver: 'done', domain: it.domain, fn: it.done, state: it.state, result: { ok: false, err: 'gave_up', detail: err } });
        markDead(it, err); console.error(`[functions] fila: desisti de ${it.kind} ${it.id} (${it.domain}): ${err}`);
      } else it.next = Date.now() + BACKOFF[it.attempts - 1];
    }
  } catch (e) { it.attempts++; it.lastError = e.message; it.next = Date.now() + BACKOFF[Math.min(it.attempts, BACKOFF.length) - 1]; }
  finally { it.busy = false; qsave(); }
}
let lastPrune = 0;
function pump() {
  const now = Date.now();
  if (now - lastPrune > 60_000) {
    lastPrune = now;
    for (const [k, t] of seen) { if (now - t > 7 * 864e5) seen.delete(k); else break; }
    while (seen.size > 20000) seen.delete(seen.keys().next().value);
  }
  let busy = 0;
  for (const i of queue.values()) if (i.busy) busy++;
  const due = [...queue.values()].filter((i) => !i.dead && !i.busy && i.next <= now).sort((a, c) => a.next - c.next);
  for (const it of due) { if (busy >= 8) break; busy++; runItem(it).catch((e) => console.error('[functions] fila:', e.message)); }
}
setInterval(pump, 2000).unref();

// POST /_hook/<nome>: confere a assinatura, grava na fila e responde 200 (o provedor não espera o celular).
async function handleHook(req, res, b, pathname) {
  const name = pathname.slice('/_hook/'.length);
  const cfg = egress.NAME_RE.test(name) && b.manifest.hooks && b.manifest.hooks[name];
  if (!cfg) return send(res, 404, { error: 'webhook não encontrado' });
  if (req.method !== 'POST') return send(res, 405, { error: 'use POST' });
  const ip = clientIp(req), st = stat(b.domain);
  if (rateLimited(`hk:${ip}:${b.domain}`, 300, 60_000)) return send(res, 429, { error: 'rate limit' }, { 'Retry-After': '5' });
  let raw;
  try { raw = await readBody(req, HOOK_MAX); } catch { return send(res, 413, { error: 'corpo grande demais (máx 64 KB)' }, { Connection: 'close' }); }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !HOOK_FWD_DROP.has(k)) headers[k] = v.slice(0, 2048);
  const query = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const v = egress.verifyHook(b, cfg, { headers, raw, query });
  if (!v.ok) { console.error(`[functions] webhook ${b.domain}/${name} recusado: ${v.err}`); return send(res, v.status || 401, { error: v.err }); }
  const eventId = v.eventId || crypto.createHash('sha256').update(raw).digest('hex');
  const key = `${b.domain}|${name}|${eventId}`;
  if (seen.has(key)) return send(res, 200, { ok: true, duplicate: true });
  const it = qadd({ kind: 'deliver', deliver: 'hook', domain: b.domain, fn: cfg.fn, name, eventId, headers, query, raw: raw.toString('base64') });
  if (!it) return send(res, 503, { error: 'fila cheia, tente de novo' }, { 'Retry-After': '30' });   // o provedor reenvia
  seen.set(key, Date.now()); qsave(); st.hooks++;
  send(res, 200, { ok: true });
}

// /api/vl-secrets — o LOJISTA (logado no painel da loja) cadastra/consulta os segredos da PRÓPRIA loja, sem terminal.
// Quem prova que é o dono é o nó: a sessão do painel mora no banco dele, então o gateway repassa o Authorization a
// GET /api/vl-upload-auth (mesma rota que já autoriza upload) e só segue se vier 200. O valor NUNCA é devolvido nem logado.
//   GET  -> { ok, secrets: { MP_TOKEN: true|false, ... } }        (só quais existem)
//   POST -> { set: { MP_TOKEN: "..." }, remove: ["MP_WH"] }        (só nomes que o vagalun.toml da loja declara)
async function handleSecrets(req, res, b) {
  const ip = clientIp(req);
  if (rateLimited(`sec:${ip}:${b.domain}`, 20, 60_000)) return send(res, 429, { ok: false, error: 'muitas tentativas, aguarde' }, { 'Retry-After': '30' });
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { ok: false, error: 'use GET ou POST' });
  if (!egress.vault.enabled()) return send(res, 503, { ok: false, error: 'cofre desligado no gateway (FUNCTIONS_SECRET_KEY)' });
  const auth = String(req.headers.authorization || '').slice(0, 2048);
  if (!/^Bearer\s+[0-9a-f]{8,200}$/i.test(auth)) return send(res, 401, { ok: false, error: 'não autorizado' });
  let body = {};
  if (req.method === 'POST') {
    let raw; try { raw = await readBody(req, 16 * 1024); } catch { return send(res, 413, { ok: false, error: 'corpo grande demais' }, { Connection: 'close' }); }
    try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return send(res, 400, { ok: false, error: 'JSON inválido' }); }
    if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'JSON inválido' });
  }
  const nodeId = homeOf(b.domain);   // só o nó "casa" tem a sessão do lojista
  if (!nodeId) return send(res, 503, { ok: false, error: 'nenhum nó disponível' }, { 'Retry-After': '10' });
  const maxMs = limitMs(b);
  const base = { op: 'invoke', tenantId: b.tenantId, siteId: b.siteId, version: b.version, bundleHash: b.hash, epoch: 0,
    method: 'GET', path: '/api/vl-upload-auth', query: {}, headers: { authorization: auth, 'x-forwarded-for': ip }, maxMs };
  let r;
  try { r = await leg(await content.getRelayClient(), nodeId, b, base, '', Buffer.alloc(0), maxMs); }
  catch (e) { return send(res, 503, { ok: false, error: 'nó indisponível, tente de novo' }, { 'Retry-After': '5' }); }
  const h = r.header || {};
  if (!h.ok) return send(res, SOFT_ERR.has(h.err) || h.err === 'node_unreachable' ? 503 : 502, { ok: false, error: 'não foi possível confirmar o login no nó' }, { 'Retry-After': '5' });
  if (h.status !== 200) return send(res, 401, { ok: false, error: 'não autorizado' });
  const allowed = egress.secretNames(b.manifest);
  if (req.method === 'POST') {
    const set = body.set && typeof body.set === 'object' ? Object.entries(body.set) : [];
    const del = Array.isArray(body.remove) ? body.remove : [];
    for (const [n, v] of set) {
      if (!allowed.includes(n)) return send(res, 400, { ok: false, error: `segredo não previsto nesta loja: ${n}` });
      if (typeof v !== 'string' || v.length < 8 || v.length > 2048 || /[\x00-\x1f\x7f\s]/.test(v)) return send(res, 400, { ok: false, error: `valor inválido para ${n} (8 a 2048 caracteres, sem espaços)` });
    }
    for (const n of del) if (!allowed.includes(String(n))) return send(res, 400, { ok: false, error: `segredo não previsto nesta loja: ${n}` });
    for (const [n, v] of set) egress.vault.set(b.tenantId, n, v);
    for (const n of del) egress.vault.del(b.tenantId, String(n));
  }
  const have = new Set(egress.vault.names(b.tenantId));
  send(res, 200, { ok: true, secrets: Object.fromEntries(allowed.map((n) => [n, have.has(n)])) });
}

// Chamado pelo gateway antes do 405: devolve true se tratou a requisição.
async function tryHandle(req, res, pathname) {
  const b = bundles.get((req.headers.host || '').split(':')[0].toLowerCase());
  if (!b) return false;
  // Arquivos da plataforma (player oficial, ponte do service worker, entrega por fileId) NUNCA vão para o Lua do site,
  // mesmo com rota '/*' no vagalun.toml: quem serve é o gateway (vendor/vagalun-player e /raw, /p2p).
  if (isPlatformPath(pathname)) return false;
  // "_fx" é o caminho interno das pernas de continuação: nunca vem do público (o nó confia nele)
  if (pathname.split('/').includes('_fx')) { send(res, 404, { error: 'rota não encontrada' }); return true; }
  if (pathname.startsWith('/_hook/')) { await handleHook(req, res, b, pathname); return true; }
  if (pathname === '/api/vl-secrets') { await handleSecrets(req, res, b); return true; }   // antes do isFnRoute: o Lua nunca vê o segredo
  if (isFnRoute(b, pathname)) { await invoke(req, res, b, pathname); return true; }
  const f = b.static && b.static[pathname === '/' ? '/index.html' : pathname]; // modo lab: site pequeno dentro do pacote
  if (f && (req.method === 'GET' || req.method === 'HEAD')) {
    const buf = Buffer.from(f, 'base64');
    res.writeHead(200, { 'Content-Type': mime.guess(pathname === '/' ? 'index.html' : pathname), 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }
  return false;
}

// /admin/functions/* — o token de admin já foi validado pelo gateway.js
async function handleAdmin(req, res, pathname) {
  try {
    if (pathname === '/admin/functions/status' && req.method === 'GET') {
      const dead = [...queue.values()].filter((i) => i.dead).length;
      return send(res, 200, { ok: true, gatewayPubkey: fsign.pubkey(), nodes: [...nodes], vault: egress.vault.enabled(), queue: { pending: queue.size - dead, dead },
        bundles: [...bundles.values()].map((b) => ({ domain: b.domain, version: b.version, hash: b.hash, files: Object.keys(b.files).length, home: sticky.get(b.domain) || null, ...stat(b.domain) })) });
    }
    if (pathname === '/admin/functions/secrets' && req.method === 'GET') {   // só os NOMES; o valor nunca sai do cofre
      const b = bundles.get((new URL(req.url, 'http://x').searchParams.get('domain') || '').toLowerCase());
      if (!b) return send(res, 404, { ok: false, error: 'domínio sem pacote' });
      return send(res, 200, { ok: true, names: egress.vault.names(b.tenantId), missing: egress.missingSecrets(b) });
    }
    if (pathname === '/admin/functions/queue' && req.method === 'GET') {
      const items = [...queue.values()].map((i) => ({ id: i.id, kind: i.kind, deliver: i.deliver, domain: i.domain, fn: i.fn, target: i.spec && i.spec.target, attempts: i.attempts, dead: !!i.dead, lastError: i.lastError || null, next: i.next, createdAt: i.createdAt }));
      return send(res, 200, { ok: true, pending: items.filter((i) => !i.dead).length, items: items.slice(-100) });
    }
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'método não permitido' });
    // Backup/restauração do banco SQLite de um site (nó escolhido = último que respondeu; cada nó tem o SEU banco, sem replicação ainda)
    if (pathname === '/admin/functions/backup' || pathname === '/admin/functions/restore') {
      const isRestore = pathname.endsWith('/restore');
      let domain, raw = null;
      if (isRestore) { domain = (new URL(req.url, 'http://x').searchParams.get('domain') || '').toLowerCase(); raw = await readBody(req, 40 * 1024 * 1024); }
      else domain = String(JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}').domain || '').toLowerCase();
      const b = bundles.get(domain); if (!b) return send(res, 404, { ok: false, error: 'domínio sem pacote' });
      const nodeId = pickNodes(domain)[0]; if (!nodeId) return send(res, 503, { ok: false, error: 'nenhum nó de computação disponível' });
      const client = await content.getRelayClient();
      if (isRestore) {
        if (!raw.length) return send(res, 400, { ok: false, error: 'corpo vazio: envie o arquivo .sqlite' });
        const h = await fsign.restore(client, nodeId, b.tenantId, raw);
        return send(res, 200, { ok: true, restored: !!h.restored, node: nodeId, bytes: raw.length });
      }
      const out = await fsign.backup(client, nodeId, b.tenantId);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': out.bytes.length, 'Content-Disposition': `attachment; filename="${domain}.sqlite"`, 'X-Backup-Sha256': out.sha256, 'X-Backup-Node': nodeId, 'Cache-Control': 'no-store' });
      return res.end(out.bytes);
    }
    const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
    if (pathname === '/admin/functions/deploy') {
      const r = validate(body);
      if (r.error) return send(res, 400, { ok: false, error: r.error });
      const prev = bundles.get(r.bundle.domain);
      r.bundle.version = prev ? prev.version + 1 : 1;
      bundles.set(r.bundle.domain, r.bundle); save();
      const hooks = Object.fromEntries(Object.keys(r.bundle.manifest.hooks || {}).map((n) => [n, `/_hook/${n}`]));
      return send(res, 200, { ok: true, domain: r.bundle.domain, version: r.bundle.version, hash: r.bundle.hash, tenantId: r.bundle.tenantId, hooks, missingSecrets: egress.missingSecrets(r.bundle) });
    }
    if (pathname === '/admin/functions/remove') { bundles.delete(String(body.domain || '').toLowerCase()); save(); return send(res, 200, { ok: true }); }
    if (pathname === '/admin/functions/nodes') {
      for (const n of body.add || []) if (typeof n === 'string' && n) nodes.add(n);
      for (const n of body.remove || []) nodes.delete(n);
      save(); return send(res, 200, { ok: true, nodes: [...nodes] });
    }
    // Cofre: { domain, set: { NOME: "valor" }, remove: ["NOME"] }. Os valores NÃO são logados nem devolvidos.
    if (pathname === '/admin/functions/secrets') {
      const b = bundles.get(String(body.domain || '').toLowerCase());
      if (!b) return send(res, 404, { ok: false, error: 'domínio sem pacote (faça o deploy primeiro)' });
      if (!egress.vault.enabled()) return send(res, 503, { ok: false, error: 'FUNCTIONS_SECRET_KEY não configurada no gateway (mínimo 32 caracteres)' });
      for (const [n, v] of Object.entries(body.set || {})) egress.vault.set(b.tenantId, n, v);
      for (const n of body.remove || []) egress.vault.del(b.tenantId, String(n));
      return send(res, 200, { ok: true, names: egress.vault.names(b.tenantId), missing: egress.missingSecrets(b) });
    }
    // Fila: { retry: id } reativa item morto; { drop: id } descarta
    if (pathname === '/admin/functions/queue') {
      const it = queue.get(String(body.retry || body.drop || ''));
      if (!it) return send(res, 404, { ok: false, error: 'item não encontrado' });
      if (body.drop) queue.delete(it.id); else { it.dead = false; it.attempts = 0; it.next = Date.now(); setImmediate(pump); }
      qsave(); return send(res, 200, { ok: true });
    }
    send(res, 404, { ok: false, error: 'rota não encontrada' });
  } catch (e) { send(res, 400, { ok: false, error: e.message }); }
}

// Aviso de boot: a chave pública que o app precisa (Config > Gateways autorizados) e os nós liberados.
console.log('[functions] chave pública do gateway (cole no app em Config > Gateways autorizados):', fsign.pubkey());
console.log('[functions] nós de computação liberados:', nodes.size ? [...nodes].join(', ') : '(nenhum: use FUNCTIONS_LAB_NODES ou /admin/functions/nodes)');
if (!egress.vault.enabled()) console.warn('[functions] AVISO: FUNCTIONS_SECRET_KEY ausente/curta — cofre de segredos desligado (sem chamadas externas autenticadas nem webhooks assinados).');

module.exports = { tryHandle, handleAdmin };
