'use strict';

/**
 * Analisador automático de denúncias (o "IA" que o reports.js esperava).
 *
 * Fluxo por arquivo denunciado (graves primeiro):
 *   1. Baixa o arquivo do próprio gateway (/raw/<fileId> com X-Admin-Token) pra uma pasta temporária 0700
 *      e calcula o SHA-256 no caminho.
 *   2. Camada 1 — hash: SHA-256 igual ao de algo já confirmado na lista permanente => "match".
 *   3. Extrai N frames ESPALHADOS pelo vídeo (não só 1 segundo) + o frame do segundo denunciado.
 *   4. Camada 2 — provedor externo (SCANNER_PROVIDER_URL): manda os frames e recebe
 *        { verdict: 'clean' | 'suspect' | 'match', score: 0..1, model, note }
 *      O provedor é o que sabe de verdade classificar (PhotoDNA / CSAI Match / Thorn Safer / Hive, via um
 *      pequeno proxy seu que traduz pro formato acima). Sem provedor configurado, só a camada 1 roda e o
 *      resto fica "unscanned" => revisão humana. Nada aqui tenta adivinhar conteúdo por conta própria.
 *   5. Política (decide()):
 *        match                              -> bloqueio PERMANENTE + pacote de evidências
 *        suspect (score >= limiar) + denúncia grave -> quarentena + pacote de evidências + revisão humana
 *        clean / unscanned                  -> só anota; NUNCA derruba nem dispensa sozinho
 *        provedor fora do ar (3 tentativas) + denúncia grave -> quarentena ("falha fechada")
 *   6. Os frames vivem só na memória/pasta temporária e são apagados no fim. Nunca são gravados no registro.
 *
 * Ninguém precisa olhar o conteúdo pra um "match" de hash.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const reports = require('./reports');
const evidence = require('./evidence');

const ENABLED = process.env.SCANNER_ENABLED !== '0';
const INTERVAL_MS = Number(process.env.SCANNER_INTERVAL_MS) || 15_000;
const FRAMES = Math.min(Math.max(Number(process.env.SCANNER_FRAMES) || 12, 3), 40);
const MAX_BYTES = Number(process.env.SCANNER_MAX_BYTES) || 1024 * 1024 * 1024;
const MAX_ATTEMPTS = Number(process.env.SCANNER_MAX_ATTEMPTS) || 3;
const SUSPECT_SCORE = Number.isFinite(Number(process.env.SCANNER_SUSPECT_SCORE)) && process.env.SCANNER_SUSPECT_SCORE
  ? Number(process.env.SCANNER_SUSPECT_SCORE) : 0.6;
const PROVIDER_URL = process.env.SCANNER_PROVIDER_URL || '';
const PROVIDER_TOKEN = process.env.SCANNER_PROVIDER_TOKEN || '';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

function run(cmd, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} estourou ${timeoutMs}ms`)); }, timeoutMs);
    p.stdout.on('data', (c) => out.push(c));
    p.stderr.on('data', (c) => { err = (err + c).slice(-400); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} saiu ${code}: ${err.trim()}`)); });
  });
}

/** Baixa pro disco e devolve { file, sha256, bytes, contentType }. Aborta se passar do limite. */
async function download(baseUrl, adminToken, fileId, dir) {
  const res = await fetch(`${baseUrl}/raw/${encodeURIComponent(fileId)}`, { headers: { 'X-Admin-Token': adminToken || '' } });
  if (!res.ok) throw new Error(`/raw respondeu ${res.status}`);
  const file = path.join(dir, 'media');
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(file, { mode: 0o600 });
  let bytes = 0;
  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error('arquivo maior que SCANNER_MAX_BYTES');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    }
  } finally { out.end(); }
  await new Promise((r) => out.once('close', r));
  return { file, sha256: hash.digest('hex'), bytes, contentType: res.headers.get('content-type') || '' };
}

async function duration(file) {
  try {
    const out = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 20_000 });
    const d = parseFloat(out.toString().trim());
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch { return 0; }
}

/** N frames espalhados + os segundos denunciados. Cada item: { t, jpeg: Buffer }. */
async function extractFrames(file, contentType, reportedSeconds) {
  const isImage = /^image\//i.test(contentType);
  const times = [];
  if (isImage) times.push(0);
  else {
    const dur = await duration(file);
    if (dur <= 0) times.push(0, 1, 2);
    else for (let i = 0; i < FRAMES; i++) times.push(+(dur * (i + 0.5) / FRAMES).toFixed(2));
    for (const s of reportedSeconds) if (Number.isFinite(s) && (dur <= 0 || s <= dur)) times.push(s);
  }
  const uniq = [...new Set(times)].slice(0, FRAMES + 8);
  const frames = [];
  for (const t of uniq) {
    try {
      const jpeg = await run(FFMPEG, ['-nostdin', '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1',
        '-vf', 'scale=512:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { timeoutMs: 30_000 });
      if (jpeg.length) frames.push({ t, jpeg });
    } catch { /* frame ruim: segue com os outros */ }
  }
  return frames;
}

async function callProvider(fileId, sha256, frames) {
  const res = await fetch(PROVIDER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(PROVIDER_TOKEN ? { authorization: `Bearer ${PROVIDER_TOKEN}` } : {}) },
    body: JSON.stringify({ fileId, sha256, frames: frames.map((f) => ({ t: f.t, jpegBase64: f.jpeg.toString('base64') })) }),
    signal: AbortSignal.timeout(Number(process.env.SCANNER_PROVIDER_TIMEOUT_MS) || 60_000),
  });
  if (!res.ok) throw new Error(`provedor respondeu ${res.status}`);
  const j = await res.json();
  const verdict = ['clean', 'suspect', 'match'].includes(j.verdict) ? j.verdict : null;
  if (!verdict) throw new Error('provedor devolveu veredito inválido');
  return { verdict, score: Number.isFinite(Number(j.score)) ? Number(j.score) : null, model: String(j.model || 'provider').slice(0, 60), note: String(j.note || '').slice(0, 300) };
}

/** Pura (testável): resultado da análise + estado das denúncias -> ação. */
function decide({ verdict, score, severe, providerFailedFinal }) {
  if (verdict === 'match') return { action: 'deny', why: 'match de hash/base conhecida' };
  if (providerFailedFinal && severe) return { action: 'quarantine', why: 'scanner indisponível (falha fechada) + denúncia grave' };
  if (verdict === 'suspect' || (score != null && score >= SUSPECT_SCORE)) {
    return severe ? { action: 'quarantine', why: `IA suspeita (score ${score ?? '?'}) + denúncia grave` } : { action: 'annotate', why: 'IA suspeita, sem denúncia grave: vai pra revisão' };
  }
  return { action: 'annotate', why: verdict === 'clean' ? 'IA não encontrou problema' : 'sem provedor: revisão humana' };
}

async function scanOne(fileId, ctx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgl-scan-'));
  fs.chmodSync(dir, 0o700);
  const prev = reports.scanState(fileId) || { attempts: 0 };
  try {
    const dl = await download(ctx.baseUrl, ctx.adminToken, fileId, dir);
    let verdict = 'unscanned'; let score = null; let model = 'hash-only'; let note = '';

    if (reports.deniedSha256s().has(dl.sha256)) {
      verdict = 'match'; model = 'sha256-denylist'; note = 'mesmo SHA-256 de conteúdo já confirmado';
    } else if (PROVIDER_URL) {
      const secs = reports.reportsFor(fileId).map((r) => r.at).filter((n) => Number.isFinite(n));
      const frames = await extractFrames(dl.file, dl.contentType, secs);
      if (!frames.length) throw new Error('não consegui extrair nenhum frame');
      ({ verdict, score, model, note } = await callProvider(fileId, dl.sha256, frames));
      frames.length = 0; // solta da memória
    }

    const severe = reports.hasSevere(fileId);
    const d = decide({ verdict, score, severe });
    const ai = { verdict, score, model, note: `${d.why}${note ? ' — ' + note : ''}`.slice(0, 500), ts: Date.now() };
    reports.setScanState(fileId, { attempts: prev.attempts + 1, lastTs: Date.now(), sha256: dl.sha256, bytes: dl.bytes, result: { verdict, score, model }, error: null });
    reports.annotate(fileId, ai, null);

    if (d.action === 'deny') {
      reports.denyFile(fileId, `automático: ${d.why}`, 'scanner', dl.sha256);
      reports.annotate(fileId, ai, 'blocked');
      evidence.write(fileId, { trigger: 'scanner-match' });
      console.warn(`[scanner] ${fileId} BLOQUEIO PERMANENTE (${d.why})`);
    } else if (d.action === 'quarantine') {
      reports.blockFile(fileId, `automático: ${d.why}`, 'scanner');
      reports.annotate(fileId, ai, 'blocked');
      evidence.write(fileId, { trigger: 'scanner-quarantine' });
      console.warn(`[scanner] ${fileId} em quarentena (${d.why}) — aguardando revisão humana`);
    } else {
      // sem ação automática: marca como analisado pra não reprocessar, mas continua "new" pra um humano ver
      console.log(`[scanner] ${fileId}: ${d.why}`);
    }
    return d.action;
  } catch (e) {
    const attempts = prev.attempts + 1;
    const final = attempts >= MAX_ATTEMPTS;
    reports.setScanState(fileId, { attempts, lastTs: Date.now(), error: String(e.message).slice(0, 200), nextTs: Date.now() + Math.min(30 * 60_000, 30_000 * 2 ** attempts) });
    console.warn(`[scanner] ${fileId} falhou (${attempts}/${MAX_ATTEMPTS}): ${e.message}`);
    if (final && reports.hasSevere(fileId) && !reports.isBlocked(fileId)) {
      const d = decide({ verdict: null, score: null, severe: true, providerFailedFinal: true });
      reports.blockFile(fileId, `automático: ${d.why}`, 'scanner');
      reports.annotate(fileId, { verdict: 'error', score: null, model: 'scanner', note: d.why, ts: Date.now() }, 'blocked');
      evidence.write(fileId, { trigger: 'scanner-failclosed' });
    }
    return 'error';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let busy = false;
async function tick(ctx) {
  if (busy) return;
  busy = true;
  try {
    for (const fileId of reports.pendingScan(MAX_ATTEMPTS).slice(0, 5)) await scanOne(fileId, ctx);
  } catch (e) { console.warn('[scanner] tick falhou:', e.message); } finally { busy = false; }
}

/** baseUrl: onde o próprio gateway responde (ex.: http://127.0.0.1:8788). */
function start({ baseUrl, adminToken }) {
  if (!ENABLED) { console.log('[scanner] desligado (SCANNER_ENABLED=0)'); return; }
  if (!adminToken) { console.warn('[scanner] GATEWAY_ADMIN_TOKEN ausente: não consigo baixar arquivos bloqueados; scanner NÃO iniciado.'); return; }
  console.log(`[scanner] ligado — provedor: ${PROVIDER_URL ? 'sim' : 'NÃO (só hash; o resto vai pra revisão humana)'}, ${FRAMES} frames/vídeo`);
  const ctx = { baseUrl, adminToken };
  setInterval(() => tick(ctx), INTERVAL_MS).unref();
  setTimeout(() => tick(ctx), 3000).unref();
}

module.exports = { start, tick, scanOne, decide, extractFrames };
