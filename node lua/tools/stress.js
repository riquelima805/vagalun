#!/usr/bin/env node
// FORÇA BRUTA do nó, pelo caminho REAL (WebSocket -> relay -> nó), pedidos ASSINADOS como o gateway faria.
// Reaproveita as chaves de tools/.cli-keys.json (rode `node tools/invoke-cli.js keys` e autorize a chave de gateway no app).
// Node >= 22.
//
// MODO ramp  (padrão, "malha aberta"): dispara na TAXA alvo de cada degrau, sem esperar resposta (como clientes reais).
//   Mostra onde o nó para de acompanhar. Teto sustentado = maior degrau aprovado.
//   node tools/stress.js --url wss://signal.vagalun.shop/… --node lab-xxxx --tenants t1,t2,t3 --site SITE --path /ping --steps 10,25,50,100,200 --step-sec 20
// MODO closed ("malha fechada", saturação): mantém N pedidos em voo o tempo todo, o mais rápido possível. Vazão máxima.
//   node tools/stress.js … --mode closed --levels 4,8,16,32,64,128 --step-sec 20
//
// Opções: --method GET --body '{}' --epoch 0 --conns 4 --timeout 10000 --cool 5 --p95-max 1000 --err-max 1
//         --max-inflight 5000 --stop-after 2 --out stress-result.json
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { b58, canon, sha256hex } = require('./invoke-cli.js');

const argv = process.argv.slice(2); const opt = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
if (!opt.url || !opt.node || !opt.tenants) { console.error('faltam --url, --node e --tenants (um ou mais, separados por vírgula). Veja o topo do arquivo.'); process.exit(2); }

const num = (k, d) => (opt[k] !== undefined ? Number(opt[k]) : d);
const MODE = opt.mode || 'ramp';
const TENANTS = opt.tenants.split(',').map((s) => s.trim()).filter(Boolean);
const SITE = (t) => opt.site || 'site-' + t.slice(0, 30);
const METHOD = (opt.method || 'GET').toUpperCase(); const PATH = opt.path || '/ping'; const QUERY = opt.query || '';
const BODY = Buffer.from(opt.body || ''); const EPOCH = num('epoch', 0);
const CONNS = num('conns', 4); const TIMEOUT = num('timeout', 10000); const COOL = num('cool', 5) * 1000;
const STEP_SEC = num('step-sec', 20); const P95_MAX = num('p95-max', 1000); const ERR_MAX = num('err-max', 1);
const MAX_INFLIGHT = num('max-inflight', 5000); const STOP_AFTER = num('stop-after', 2);
const STEPS = (opt.steps || '10,25,50,100,200').split(',').map(Number);
const LEVELS = (opt.levels || '4,8,16,32,64,128').split(',').map(Number);

// ---- chaves (mesmo arquivo do invoke-cli, para a MESMA chave de gateway já autorizada no app)
const keyFile = path.join(__dirname, '.cli-keys.json');
let keys;
if (fs.existsSync(keyFile)) keys = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
else {
  const mk = () => { const { privateKey } = crypto.generateKeyPairSync('ed25519'); const j = privateKey.export({ format: 'jwk' }); return { d: j.d, x: j.x }; };
  keys = { gateway: mk(), owner: mk(), conn: mk() }; fs.writeFileSync(keyFile, JSON.stringify(keys, null, 2), { mode: 0o600 });
}
const toKey = (k) => crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: k.d, x: k.x }, format: 'jwk' });
const gwKey = toKey(keys.gateway); const gwPub = b58(Buffer.from(keys.gateway.x, 'base64url'));
const signWith = (keyObj, text) => crypto.sign(null, Buffer.from(text, 'utf8'), keyObj).toString('base64');
const bodySha = sha256hex(BODY);

// ---- conexões (cada uma com chave efêmera própria, para o relay não ver um único remetente)
let reqN = Math.floor(Math.random() * 1e6);
let curStep = null;                       // degrau atual: recebe os resultados dos pedidos ENVIADOS nele
const conns = [];
function openConn(i) {
  return new Promise((resolve, reject) => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pub = b58(Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'));
    const id = 'stress-' + i + '-' + crypto.randomBytes(4).toString('hex');
    const ws = new WebSocket(opt.url); const c = { ws, pending: new Map() };
    ws.addEventListener('open', () => { ws.send(JSON.stringify({ type: 'register', nodeId: id, pubkey: pub, sig: signWith(privateKey, id) })); setTimeout(() => resolve(c), 400); });
    ws.addEventListener('error', (e) => reject(new Error('conexão ' + i + ': ' + (e.message || 'erro'))));
    ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      const p = c.pending.get(m.requestId); if (!p) return;
      if (m.type === 'relay_response') { c.pending.delete(m.requestId); p(m.header || {}); }
      else if (m.type === 'relay_error') { c.pending.delete(m.requestId); p({ ok: false, code: 'relay_error', err: m.reason }); }
    });
    conns.push(c);
  });
}

// ---- um pedido: assina, envia, e registra no degrau em que foi enviado
let inflight = 0, rr = 0, tr = 0;
function fire(step, onDone) {
  if (inflight >= MAX_INFLIGHT) { step.dropped++; return false; }
  const c = conns[rr++ % conns.length]; const tenant = TENANTS[tr++ % TENANTS.length];
  const h = { tenantId: tenant, siteId: SITE(tenant), epoch: EPOCH, reqId: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
    method: METHOD, path: PATH, query: QUERY, maxMs: 0, ts: Date.now() };
  const header = { op: 'invoke', ...h, headers: { 'content-type': 'application/json' }, gw: gwPub, sig: signWith(gwKey, canon.invoke(h, bodySha)) };
  const id = ++reqN; const t0 = process.hrtime.bigint(); inflight++; step.sent++;
  let done = false;
  const finish = (hdr, timedOut) => {
    if (done) return; done = true; inflight--; c.pending.delete(id); clearTimeout(timer);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (timedOut) step.timeout++;
    else if (hdr.ok === true) { step.ok++; step.lat.push(ms); for (const k of ['wallMs', 'cpuMs', 'startMs']) if (typeof hdr[k] === 'number') (step.node[k] ||= []).push(hdr[k]);
      if (hdr.stageMs) for (const [k, v] of Object.entries(hdr.stageMs)) (step.node['stage.' + k] ||= []).push(v); }
    else { const code = hdr.code || hdr.err || 'erro'; if (['busy', 'low_battery', 'thermal', 'network_not_allowed'].includes(code)) step.refused++; else step.err++; step.codes[code] = (step.codes[code] || 0) + 1; }
    if (onDone) onDone();
  };
  const timer = setTimeout(() => finish({}, true), TIMEOUT);
  c.pending.set(id, (hdr) => finish(hdr, false));
  c.ws.send(JSON.stringify({ type: 'relay', to: opt.node, requestId: id, header, payloadBase64: BODY.toString('base64') }));
  return true;
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1); };
const newStep = (label, target) => ({ label, target, sent: 0, ok: 0, refused: 0, err: 0, timeout: 0, dropped: 0, lat: [], node: {}, codes: {}, secs: 0 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function summarize(s) {
  const done = s.ok + s.refused + s.err + s.timeout;
  const r = { label: s.label, alvo: s.target, enviados: s.sent, ok: s.ok, recusados: s.refused, erros: s.err, timeouts: s.timeout, descartadosNoCliente: s.dropped,
    vazaoOkReqS: +(s.ok / s.secs).toFixed(1), enviadoReqS: +(s.sent / s.secs).toFixed(1),
    p50: pct(s.lat, .5), p95: pct(s.lat, .95), p99: pct(s.lat, .99), max: pct(s.lat, 1), codigos: s.codes, no: {} };
  for (const [k, v] of Object.entries(s.node)) r.no[k] = { p50: pct(v, .5), p95: pct(v, .95) };
  const failPct = s.sent ? (100 * (s.sent - s.ok) / s.sent) : 0;
  const why = [];
  if (MODE === 'ramp' && r.enviadoReqS < 0.9 * s.target) why.push(`só conseguiu enviar ${r.enviadoReqS}/s (< 90% do alvo)`);
  if (failPct > ERR_MAX) why.push(`${failPct.toFixed(1)}% sem ok (recusa/erro/timeout; limite ${ERR_MAX}%)`);
  if (r.p95 === null) why.push('nenhuma resposta ok'); else if (r.p95 > P95_MAX) why.push(`p95 ${r.p95} ms > ${P95_MAX} ms`);
  r.aprovado = why.length === 0; r.motivo = why.join('; '); r.concluidos = done;
  return r;
}
const line = (r) => `${r.aprovado ? 'OK  ' : 'FALHA'} ${String(r.label).padEnd(10)} env ${String(r.enviadoReqS).padStart(6)}/s  ok ${String(r.vazaoOkReqS).padStart(6)}/s  p50 ${r.p50} p95 ${r.p95} p99 ${r.p99} max ${r.max} ms  | recusa ${r.recusados} erro ${r.erros} timeout ${r.timeouts}${r.motivo ? '  <- ' + r.motivo : ''}`;

async function runRamp(rate) {
  const s = newStep(rate + ' req/s', rate); curStep = s; const t0 = Date.now();
  while (true) {
    const el = (Date.now() - t0) / 1000; if (el >= STEP_SEC) break;
    const due = Math.floor(el * rate) - s.sent - s.dropped; for (let i = 0; i < due; i++) fire(s);
    await sleep(2);
  }
  s.secs = (Date.now() - t0) / 1000; return s;
}
async function runClosed(n) {
  const s = newStep(n + ' em voo', n); curStep = s; const t0 = Date.now(); let stop = false;
  const worker = () => { if (stop) return; if (!fire(s, worker)) setTimeout(worker, 5); };
  for (let i = 0; i < n; i++) worker();
  await sleep(STEP_SEC * 1000); stop = true; s.secs = (Date.now() - t0) / 1000; return s;
}
async function drain() { const t0 = Date.now(); while (inflight > 0 && Date.now() - t0 < TIMEOUT + 1000) await sleep(50); }

(async () => {
  for (let i = 0; i < CONNS; i++) await openConn(i);
  console.log(`modo ${MODE} | ${CONNS} conexões | tenants ${TENANTS.length} | ${METHOD} ${PATH} | ${STEP_SEC}s por degrau | aprova: p95 ≤ ${P95_MAX} ms, ≤ ${ERR_MAX}% sem ok`);
  const plan = MODE === 'closed' ? LEVELS : STEPS; const results = []; let bestOk = null, firstFail = null, consecFail = 0;
  for (const x of plan) {
    const s = MODE === 'closed' ? await runClosed(x) : await runRamp(x);
    await drain(); const r = summarize(s); results.push(r); console.log(line(r));
    if (r.aprovado) { bestOk = r; consecFail = 0; } else { firstFail ||= r; consecFail++; }
    if (consecFail >= STOP_AFTER) { console.log(`parando: ${STOP_AFTER} degraus seguidos reprovados`); break; }
    await sleep(COOL);   // deixa o nó esvaziar fila / voltar ao normal antes do próximo degrau
  }
  console.log('\n=== RESULTADO ===');
  console.log(bestOk ? `Teto sustentado (maior degrau aprovado): ${bestOk.label} -> ${bestOk.vazaoOkReqS} ok/s, p95 ${bestOk.p95} ms` : 'Nenhum degrau passou: o teto está abaixo do menor degrau testado.');
  if (firstFail) console.log(`Primeiro degrau que falhou: ${firstFail.label} (${firstFail.motivo})`);
  const outFile = opt.out || `stress-result-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  fs.writeFileSync(outFile, JSON.stringify({ quando: new Date().toISOString(), modo: MODE, path: PATH, method: METHOD, tenants: TENANTS, criterios: { p95Max: P95_MAX, errMaxPct: ERR_MAX, timeoutMs: TIMEOUT }, tetoSustentado: bestOk, primeiraFalha: firstFail, degraus: results }, null, 2));
  console.log('salvo em ' + outFile);
  for (const c of conns) c.ws.close(); setTimeout(() => process.exit(0), 200);
})().catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
