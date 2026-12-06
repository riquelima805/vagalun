'use strict';

/**
 * Denúncias de conteúdo (botão "Denunciar" do player) + lista de bloqueio (quarentena).
 *
 *  - O player manda POST /report { fileId, reason, note?, page?, at? }. Aqui só validamos e guardamos.
 *  - Nada é analisado aqui: cada denúncia fica com status "new" e campo `ai: null`. Um analisador (IA) lê
 *    GET /admin/reports, baixa o arquivo por /raw/<fileId> mandando X-Admin-Token (admin enxerga mesmo bloqueado)
 *    e devolve o veredito em POST /admin/reports/resolve { fileId, action: "annotate", ai: {...} }.
 *  - Bloqueio: arquivo bloqueado responde 451 em /raw, /p2p e nas rotas de site. Não apaga nada dos celulares
 *    (use DELETE /admin/files/:fileId pra purgar de vez). Dá pra desbloquear.
 *  - Quarentena automática: motivos GRAVES (menores / sexual sem consentimento) bloqueiam sozinhos a partir de
 *    REPORTS_AUTOBLOCK_COUNT denunciantes distintos (padrão 3) até alguém revisar. Pra desligar: 0.
 *
 * Privacidade: o IP do denunciante nunca é guardado em claro, só um hash com sal.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.GATEWAY_REPORTS_FILE || path.join(__dirname, 'data', 'reports.json');
const AUTOBLOCK = Number.isFinite(Number(process.env.REPORTS_AUTOBLOCK_COUNT)) && process.env.REPORTS_AUTOBLOCK_COUNT !== undefined
  ? Number(process.env.REPORTS_AUTOBLOCK_COUNT) : 3;
const MAX_REPORTS = 5000;
const DAY = 24 * 3600 * 1000;

const REASONS = {
  csam: 'Envolve menores / abuso infantil',
  nonconsensual: 'Sexual sem consentimento ou vazado',
  violence: 'Violência explícita ou ameaça',
  copyright: 'Violação de direitos autorais',
  scam: 'Golpe, spam ou malware',
  other: 'Outro',
};
const SEVERE = new Set(['csam', 'nonconsensual']);

let db = { salt: '', reports: [], blocked: {}, denied: {}, scans: {} };
try {
  db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch { /* primeira execução */ }
if (!db.salt) db.salt = crypto.randomBytes(16).toString('hex');

let saveTimer = null;
function saveNow() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE); // atômico
  } catch (e) { console.warn('[reports] não consegui salvar:', e.message); }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 1500);
  saveTimer.unref();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { try { saveNow(); } catch {} });

const hashIp = (ip) => crypto.createHash('sha256').update(db.salt + String(ip || '')).digest('hex').slice(0, 16);
const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

function isBlocked(fileId) { return !!db.blocked[fileId] || !!db.denied[fileId]; }
/** Lista de bloqueio PERMANENTE (conteúdo confirmado). fileId nasce do conteúdo, então cobre cópias idênticas. */
function isDenied(fileId) { return !!db.denied[fileId]; }
function denyFile(fileId, reason, by, sha256) {
  db.denied[fileId] = { ts: Date.now(), reason: clip(reason, 200), by, sha256: sha256 || null };
  db.blocked[fileId] = db.blocked[fileId] || { ts: Date.now(), reason: clip(reason, 200), by };
  save();
}
function deniedSha256s() { return new Set(Object.values(db.denied).map((d) => d.sha256).filter(Boolean)); }
function reportsFor(fileId) { return db.reports.filter((r) => r.fileId === fileId); }
function hasSevere(fileId) { return db.reports.some((r) => r.fileId === fileId && SEVERE.has(r.reason) && r.status !== 'dismissed'); }
function scanState(fileId) { return db.scans[fileId] || null; }
function setScanState(fileId, patch) { db.scans[fileId] = { ...(db.scans[fileId] || { attempts: 0 }), ...patch }; save(); }
/** Denúncias novas ainda sem análise, GRAVES primeiro. */
function pendingScan(maxAttempts) {
  const ids = new Map();
  for (const r of db.reports) {
    if (r.status !== 'new' || r.ai) continue;
    const st = db.scans[r.fileId];
    if (st && (st.attempts >= maxAttempts || (st.nextTs && st.nextTs > Date.now()))) continue;
    ids.set(r.fileId, (ids.get(r.fileId) || 0) + (SEVERE.has(r.reason) ? 100 : 1));
  }
  return [...ids.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}
function annotate(fileId, ai, status) {
  for (const r of db.reports) {
    if (r.fileId !== fileId) continue;
    if (ai) r.ai = ai;
    if (status && r.status === 'new') r.status = status;
  }
  save();
}
function blockFile(fileId, reason, by) {
  db.blocked[fileId] = { ts: Date.now(), reason: clip(reason, 200), by };
  save();
}

/** { ok, id } | { ok:false, error } */
function submit({ fileId, reason, note, page, at, host, ip }) {
  if (!REASONS[reason]) return { ok: false, error: 'motivo inválido' };
  const now = Date.now();
  const ipHash = hashIp(ip);
  const dup = db.reports.find((r) => r.fileId === fileId && r.ipHash === ipHash && now - r.ts < DAY);
  if (dup) return { ok: true, id: dup.id, duplicate: true }; // mesma pessoa, mesmo vídeo, 24h: conta uma vez só

  const rep = {
    id: crypto.randomBytes(6).toString('hex'),
    ts: now,
    fileId,
    host: clip(host, 120),
    page: clip(page, 300),
    at: Number.isFinite(Number(at)) ? Math.max(0, Math.floor(Number(at))) : null, // segundo do vídeo
    reason,
    note: clip(note, 500),
    ipHash,
    status: 'new', // new | blocked | dismissed | reviewed
    ai: null,
  };
  db.reports.push(rep);
  if (db.reports.length > MAX_REPORTS) {
    // descarta as mais antigas JÁ resolvidas; denúncia nova nunca é perdida
    const keep = []; let over = db.reports.length - MAX_REPORTS;
    for (const r of db.reports) { if (over > 0 && r.status !== 'new') { over--; continue; } keep.push(r); }
    db.reports = keep;
  }

  if (AUTOBLOCK > 0 && SEVERE.has(reason) && !isBlocked(fileId)) {
    const who = new Set(db.reports.filter((r) => r.fileId === fileId && SEVERE.has(r.reason) && r.status !== 'dismissed').map((r) => r.ipHash));
    if (who.size >= AUTOBLOCK) {
      blockFile(fileId, `automático: ${who.size} denúncias (${reason})`, 'auto');
      for (const r of db.reports) if (r.fileId === fileId && r.status === 'new') r.status = 'blocked';
      console.warn(`[reports] ${fileId} em quarentena automática (${who.size} denúncias, ${reason})`);
    }
  }
  save();
  return { ok: true, id: rep.id };
}

function summary() {
  const by = new Map();
  for (const r of db.reports) {
    if (r.status !== 'new' && !isBlocked(r.fileId)) continue;
    const s = by.get(r.fileId) || { fileId: r.fileId, total: 0, reasons: {}, firstTs: r.ts, lastTs: r.ts, blocked: isBlocked(r.fileId) };
    s.total++; s.reasons[r.reason] = (s.reasons[r.reason] || 0) + 1;
    s.firstTs = Math.min(s.firstTs, r.ts); s.lastTs = Math.max(s.lastTs, r.ts);
    by.set(r.fileId, s);
  }
  return [...by.values()].sort((a, b) => b.total - a.total);
}

async function handleAdmin(req, res, pathname, { sendJson, readBody }) {
  if (req.method === 'GET' && pathname === '/admin/reports') {
    const u = new URL(req.url, 'http://internal');
    const status = u.searchParams.get('status') || 'new';
    const limit = Math.min(Number(u.searchParams.get('limit')) || 100, 1000);
    const list = db.reports.filter((r) => status === 'all' || r.status === status).slice(-limit).reverse();
    sendJson(res, 200, { ok: true, count: list.length, reasons: REASONS, summary: summary(), reports: list });
    return;
  }
  if (req.method === 'GET' && pathname === '/admin/reports/blocked') {
    sendJson(res, 200, { ok: true, blocked: db.blocked });
    return;
  }
  if (req.method === 'POST' && pathname === '/admin/reports/resolve') {
    let body; try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'JSON inválido' }); return; }
    const { id, fileId, action, note, ai } = body || {};
    const targets = db.reports.filter((r) => (id ? r.id === id : fileId ? r.fileId === fileId : false));
    const fid = fileId || (targets[0] && targets[0].fileId);
    if (!fid || !['block', 'deny', 'dismiss', 'unblock', 'undeny', 'annotate'].includes(action)) {
      sendJson(res, 400, { ok: false, error: 'informe id ou fileId e action: block | deny | dismiss | unblock | undeny | annotate' }); return;
    }
    const aiClean = ai && typeof ai === 'object' ? { verdict: clip(ai.verdict, 40), score: Number.isFinite(Number(ai.score)) ? Number(ai.score) : null, model: clip(ai.model, 60), note: clip(ai.note, 500), ts: Date.now() } : null;
    for (const r of targets) {
      if (aiClean) r.ai = aiClean;
      if (action === 'block') r.status = 'blocked';
      else if (action === 'dismiss') r.status = 'dismissed';
      else if (action === 'unblock') r.status = 'reviewed';
    }
    if (action === 'block') blockFile(fid, note || 'bloqueado pelo admin', 'admin');
    // "deny" = bloqueio permanente confirmado por humano: entra na lista de bloqueio e barra reenvio.
    if (action === 'deny') { denyFile(fid, note || 'confirmado pelo admin', 'admin', null); for (const r of targets) r.status = 'blocked'; }
    if (action === 'unblock') {
      if (db.denied[fid]) { sendJson(res, 409, { ok: false, error: 'conteúdo na lista permanente; remova com action: "undeny" (e registre o motivo)' }); return; }
      delete db.blocked[fid]; save();
    }
    if (action === 'undeny') { delete db.denied[fid]; delete db.blocked[fid]; save(); }
    save();
    sendJson(res, 200, { ok: true, fileId: fid, action, affected: targets.length, blocked: isBlocked(fid) });
    return;
  }
  sendJson(res, 404, { ok: false, error: 'rota de denúncias não encontrada' });
}

module.exports = {
  REASONS, SEVERE, submit, isBlocked, blockFile, handleAdmin, _db: () => db,
  isDenied, denyFile, deniedSha256s, reportsFor, hasSevere, scanState, setScanState, pendingScan, annotate,
};
