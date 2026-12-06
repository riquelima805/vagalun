// Upload de mídia a partir de QUALQUER site (Etapa B).
//
// Quem decide "essa pessoa pode enviar?" é o próprio backend Lua do site, por uma rota de autorização
// (padrão: GET /api/vl-upload-auth). A hospedagem chama essa rota COM os cookies/Authorization do visitante,
// e se o Lua responde 200 ela emite um token curto. Assim NENHUM segredo fica dentro do pacote no celular.
//
// Rotas no domínio do site (tratadas antes do repasse para a função):
//   POST /_vl/upload-token   { action:'upload', name, size, type }  |  { action:'delete', fileId }  -> { token, ... }
//   POST /_vl/upload?token=  multipart, campo "file"                                               -> { fileId, url, size, ... }
//   POST /_vl/delete?token=                                                                        -> { ok }
//   GET  /_m/<fileId>        entrega o arquivo (Range, cache imutável, conta tráfego, vídeo não conta)
// Rotas do painel (dono do site, login normal):
//   GET    /api/sites/:siteId/media
//   DELETE /api/sites/:siteId/media/:fileId
//
// Armazenamento: cada arquivo vira site.media[] e SOMA em site.storageUsed (mesma cota do plano que o resto do site).
// Os bytes ficam nos mesmos nós, sob o domínio do site no gateway (uploadSingleFileToNodes(site.siteId, ...)).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import multer from 'multer';
import { stripSessionCookies } from './sessions.js';

const num = (name, def) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : def; };
const TOKEN_TTL_S = num('SITE_UPLOAD_TOKEN_TTL_S', 300);
const MAX_MB_CAP = num('SITE_UPLOAD_MAX_MB', 100);
const TOKENS_PER_MIN = num('SITE_UPLOAD_TOKENS_PER_MIN', 30);
const UPLOADS_PER_HOUR = num('SITE_UPLOAD_MAX_PER_HOUR', 300);
const AUTH_ROUTE = process.env.SITE_UPLOAD_AUTH_ROUTE || '/api/vl-upload-auth';
// vídeo/áudio enviado pelo site conta no armazenamento? (a entrega deles nunca conta: o player cobra por minuto)
const STREAM_COUNTS_STORAGE = process.env.SITE_MEDIA_STREAM_COUNTS_STORAGE !== '0';

// Extensão -> tipo. É A fonte da verdade do tipo guardado (o mimetype que o navegador declara não vale).
// SVG/HTML ficam de fora de propósito: carregam script.
// Arquivos para BAIXAR (zip etc.). Fora do padrão: só valem se o Lua do site listar o tipo NOMINALMENTE em `types`
// (ex.: types: ['application/zip']). Sem isso o site continua aceitando apenas imagem/vídeo/áudio. Sempre entregues como download.
const FILE_EXT_MIME = {
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  gz: 'application/gzip', tar: 'application/x-tar', pdf: 'application/pdf',
};
const FILE_TYPES = new Set(Object.values(FILE_EXT_MIME));
const EXT_MIME = {
  ...FILE_EXT_MIME,
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', aac: 'audio/aac',
};
const PLATFORM_PREFIXES = ['image/', 'video/', 'audio/'];
const isStreamType = (t) => t.startsWith('video/') || t.startsWith('audio/');

const b64u = (b) => Buffer.from(b).toString('base64url');
const SECRET = (process.env.UPLOAD_TOKEN_SECRET || '').length >= 16
  ? Buffer.from(process.env.UPLOAD_TOKEN_SECRET) : crypto.randomBytes(32); // sem env: vale só até reiniciar (token dura minutos)

function mint(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(crypto.createHmac('sha256', SECRET).update(body).digest())}`;
}
const usedNonces = new Map(); // nonce -> exp (s)
function verify(token) {
  const [body, sig, extra] = String(token || '').split('.');
  if (!body || !sig || extra !== undefined) return null;
  const good = crypto.createHmac('sha256', SECRET).update(body).digest();
  let given; try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== good.length || !crypto.timingSafeEqual(given, good)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  const now = Date.now() / 1000;
  for (const [n, exp] of usedNonces) if (exp < now) usedNonces.delete(n);
  if (!p || p.v !== 1 || !(p.exp > now)) return null;
  return p;
}
function consumeNonce(p) { // token vale UMA vez
  if (usedNonces.has(p.n)) return false;
  usedNonces.set(p.n, p.exp);
  return true;
}

const hits = new Map(); // chave -> [timestamps]
function limited(key, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr);
  if (hits.size > 20000) hits.clear();
  return false;
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// "image/*" | "image/png" | ["image/*"] -> prefixos/tipos aceitos pela plataforma
function parseTypes(input) {
  const list = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(',') : []);
  const out = [];
  for (let t of list) {
    t = String(t).trim().toLowerCase();
    if (!t) continue;
    const entry = t.endsWith('/*') ? t.slice(0, -1) : t;
    if ((PLATFORM_PREFIXES.some((p) => entry.startsWith(p)) && !entry.includes('svg')) || FILE_TYPES.has(entry)) out.push(entry);
  }
  return out.length ? out : [...PLATFORM_PREFIXES];
}
const typeAllowed = (mime, allowed) => allowed.some((a) => (a.endsWith('/') ? mime.startsWith(a) : mime === a));
const extOf = (name) => (String(name).toLowerCase().match(/\.([a-z0-9]{2,5})$/) || [])[1] || '';
const safeName = (name) => String(name || 'arquivo').replace(/[\\/\0]/g, '_').replace(/[^\w.\- ]+/g, '_').slice(-80) || 'arquivo';

export function registerSiteUploadRoutes(app, getDeps) {
  const D = () => getDeps();
  const pendingBytes = new Map(); // userId -> bytes reservados por uploads em andamento (evita estourar a cota em paralelo)
  let saveTimer = null;
  const saveSoon = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; try { D().saveDB(); } catch (e) { console.error('[site-upload] saveDB:', e.message); } }, 3000);
  };

  function siteFromHost(req) {
    const { sites, publicBaseDomain } = D();
    const host = (req.headers.host || '').split(':')[0].toLowerCase();
    const base = String(publicBaseDomain || '').toLowerCase();
    if (!host || !base || host === base) return null;
    const isSub = host.endsWith(`.${base}`);
    const sub = isSub ? host.slice(0, -(base.length + 1)) : null;
    if (isSub && sub.includes('.')) return null;
    return [...sites.values()].find((s) => {
      const d = String(s.domain || '').toLowerCase();
      return isSub ? (s.siteId === sub || d === sub || d === host) : (d === host || d === `www.${host}` || `www.${d}` === host);
    }) || null;
  }

  function quotaOf(site) {
    const { sites, getPlan, findUserById } = D();
    const plan = getPlan(findUserById(site.userId));
    const limit = plan.storageMB * 1024 * 1024;
    const used = [...sites.values()].filter((s) => s.userId === site.userId).reduce((n, s) => n + (s.storageUsed || 0), 0)
      + (pendingBytes.get(site.userId) || 0);
    return { plan, limit, used };
  }
  const overQuotaMsg = (q) => `Passaria do limite de ${q.plan.storageMB} MB do plano ${q.plan.name}. O dono do site precisa fazer upgrade.`;

  // Chama a rota de autorização do Lua pelo gateway (mesmo caminho das outras rotas de backend do site).
  function callAuth(site, req, params) {
    const { gatewayUrl } = D();
    return new Promise((resolve, reject) => {
      const u = new URL(gatewayUrl);
      const lib = u.protocol === 'https:' ? https : http;
      const headers = { host: site.gatewayDomain, 'x-forwarded-for': clientIp(req), 'x-forwarded-host': req.headers.host || '' };
      for (const k of ['authorization', 'cookie', 'user-agent', 'accept-language', 'x-requested-with']) if (req.headers[k]) headers[k] = req.headers[k];
      // Os cookies de SESSÃO da plataforma nunca vão pro código do cliente; os cookies do próprio site dele continuam indo.
      if (headers.cookie) { const c = stripSessionCookies(headers.cookie); if (c) headers.cookie = c; else delete headers.cookie; }
      const r = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        method: 'GET', path: `${AUTH_ROUTE}?${new URLSearchParams(params)}`, headers, timeout: 10000 }, (resp) => {
        const chunks = []; let n = 0;
        resp.on('data', (c) => { n += c.length; if (n <= 65536) chunks.push(c); });
        resp.on('end', () => resolve({ status: resp.statusCode || 502, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', reject);
      r.end();
    });
  }
  const routeDeclared = (site, p) => !!(site.functions && Array.isArray(site.functions.routes)
    && site.functions.routes.some((r) => (r.endsWith('/*') ? p.startsWith(r.slice(0, -1)) : p === r)));

  // ───────── 1) token ─────────
  app.post('/_vl/upload-token', express.json({ limit: '8kb' }), async (req, res, next) => {
    const site = siteFromHost(req);
    if (!site) return next();
    try {
      if (site.status === 'frozen') return res.status(402).json({ error: 'Site pausado por falta de saldo.' });
      if (limited(`tok:${site.siteId}:${clientIp(req)}`, TOKENS_PER_MIN, 60_000)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um minuto.' });
      if (!site.gatewayDomain || !routeDeclared(site, AUTH_ROUTE)) {
        return res.status(409).json({ error: `O backend do site precisa declarar a rota ${AUTH_ROUTE} (veja o helper Lua).` });
      }
      const action = req.body?.action === 'delete' ? 'delete' : 'upload';
      const params = { action };
      let name = '', size = 0, mime = '', fileId = '';

      if (action === 'upload') {
        name = safeName(req.body?.name);
        size = Number(req.body?.size);
        const ext = extOf(name);
        mime = EXT_MIME[ext] || '';
        if (!mime) return res.status(415).json({ error: 'Tipo de arquivo não aceito (use imagem, vídeo ou áudio comuns).' });
        if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: 'Informe o tamanho do arquivo.' });
        if (size > MAX_MB_CAP * 1024 * 1024) return res.status(413).json({ error: `Arquivo maior que ${MAX_MB_CAP} MB.` });
        const q = quotaOf(site);
        if (q.used + size > q.limit) return res.status(402).json({ error: overQuotaMsg(q) });
        Object.assign(params, { name, size: String(size), type: mime });
      } else {
        fileId = String(req.body?.fileId || '');
        if (!(site.media || []).some((m) => m.fileId === fileId)) return res.status(404).json({ error: 'Arquivo não encontrado neste site.' });
        params.file = fileId;
      }

      let auth;
      try { auth = await callAuth(site, req, params); }
      catch (e) { console.error(`[site-upload] falha ao chamar ${AUTH_ROUTE} de ${site.siteId}:`, e.message); return res.status(502).json({ error: 'Não consegui falar com o backend do site.' }); }
      if (auth.status !== 200) return res.status([401, 403].includes(auth.status) ? auth.status : 403).json({ error: 'Envio não autorizado pelo site.' });

      let policy = {}; try { policy = JSON.parse(auth.body) || {}; } catch { /* corpo livre: vale o padrão */ }
      const capBytes = MAX_MB_CAP * 1024 * 1024;
      let max = Number(policy.max_mb) > 0 ? Math.min(Number(policy.max_mb) * 1024 * 1024, capBytes) : capBytes;
      const types = parseTypes(policy.types);
      if (action === 'upload') {
        if (size > max) return res.status(413).json({ error: `Este site aceita arquivos de até ${Math.floor(max / 1048576)} MB.` });
        if (!typeAllowed(mime, types)) return res.status(415).json({ error: 'Este site não aceita esse tipo de arquivo.' });
        max = Math.min(max, size + 1024 * 1024); // folga pequena: o token vale pro arquivo declarado
      }
      const payload = { v: 1, s: site.siteId, a: action, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_S,
        max, ty: types, f: fileId || undefined, n: crypto.randomBytes(12).toString('hex') };
      res.json({ ok: true, token: mint(payload), uploadUrl: action === 'upload' ? '/_vl/upload' : '/_vl/delete', expiresIn: TOKEN_TTL_S, maxBytes: max });
    } catch (e) {
      console.error('[site-upload] token:', e);
      res.status(500).json({ error: 'Erro interno.' });
    }
  });

  // ───────── 2) upload ─────────
  const tmpDir = path.join(os.tmpdir(), 'vl-site-uploads');
  fs.mkdirSync(tmpDir, { recursive: true });

  app.post('/_vl/upload', async (req, res, next) => {
    const site = siteFromHost(req);
    if (!site) return next();
    const { uploadSingleFileToNodes, optimizeMediaFile } = D();
    const p = verify(req.query.token || req.headers['x-upload-token']);
    if (!p || p.a !== 'upload' || p.s !== site.siteId) return res.status(401).json({ error: 'Token inválido ou expirado.' });
    if (!consumeNonce(p)) return res.status(401).json({ error: 'Token já usado. Peça outro.' });
    if (limited(`up:${site.siteId}`, UPLOADS_PER_HOUR, 3_600_000)) return res.status(429).json({ error: 'Limite de envios por hora deste site atingido.' });
    if (site.status === 'frozen') return res.status(402).json({ error: 'Site pausado por falta de saldo.' });

    let tmpPath = null, optPath = null, reserved = 0;
    const cleanup = () => {
      for (const f of [tmpPath, optPath]) if (f) fs.rm(f, { force: true }, () => {});
      if (reserved) pendingBytes.set(site.userId, Math.max(0, (pendingBytes.get(site.userId) || 0) - reserved));
    };
    const up = multer({ dest: tmpDir, limits: { fileSize: p.max, files: 1, fields: 5 } }).single('file');
    up(req, res, async (err) => {
      if (req.file) tmpPath = req.file.path;
      try {
        if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo maior do que o autorizado.' : 'Upload inválido.' });
        if (!req.file) return res.status(400).json({ error: 'Envie o arquivo no campo "file".' });

        const name = safeName(req.file.originalname);
        const mime = EXT_MIME[extOf(name)];
        if (!mime || !typeAllowed(mime, p.ty)) return res.status(415).json({ error: 'Tipo de arquivo não aceito.' });

        const q = quotaOf(site);
        if (q.used + req.file.size > q.limit) return res.status(402).json({ error: overQuotaMsg(q) });
        pendingBytes.set(site.userId, (pendingBytes.get(site.userId) || 0) + req.file.size);
        reserved = req.file.size;

        // mesma otimização do painel: imagem -> WebP sem EXIF, vídeo fragmentado (player P2P), áudio sem capa pesada
        let opt = null;
        try { opt = await optimizeMediaFile(req.file.path, name); } catch (e) { console.error('[site-upload] otimização falhou, sobe o original:', e.message); }
        optPath = opt?.newPath && opt.newPath !== req.file.path ? opt.newPath : null;
        const finalPath = optPath || req.file.path;
        const finalName = optPath ? path.basename(optPath) : name;
        const finalMime = EXT_MIME[extOf(finalName)] || mime;
        const ctype = FILE_TYPES.has(finalMime) ? finalMime : null; // arquivo para baixar: o tipo é o nosso, não o chute do gateway
        const buf = fs.readFileSync(finalPath);

        const route = await uploadSingleFileToNodes(site.siteId, `/_media/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${finalName}`, buf);
        const size = route.size || buf.length;
        const counted = !isStreamType(finalMime) || STREAM_COUNTS_STORAGE;
        (site.media ||= []).push({ fileId: route.fileId, name: finalName, size, contentType: ctype || route.contentType || finalMime, counted, createdAt: Date.now() });
        if (counted) site.storageUsed = (site.storageUsed || 0) + size;
        saveSoon();
        res.json({ ok: true, fileId: route.fileId, url: `/_m/${encodeURIComponent(route.fileId)}`, size, contentType: ctype || route.contentType || finalMime, name: finalName,
          optimized: !!opt?.processed });
      } catch (e) {
        console.error(`[site-upload] falha no upload do site ${site.siteId}:`, e.message);
        if (!res.headersSent) res.status(502).json({ error: 'Falha ao gravar o arquivo nos nós.' });
      } finally { cleanup(); }
    });
  });

  // ───────── 3) exclusão (autorizada pelo Lua do site) ─────────
  async function removeMedia(site, fileId) {
    const { deleteFileRemote } = D();
    const i = (site.media || []).findIndex((m) => m.fileId === fileId);
    if (i < 0) return false;
    const [m] = site.media.splice(i, 1);
    if (m.counted) site.storageUsed = Math.max(0, (site.storageUsed || 0) - (m.size || 0));
    saveSoon();
    try { await deleteFileRemote(fileId); } catch (e) { console.error('[site-upload] falha ao apagar nos nós (segue):', e.message); }
    return true;
  }
  app.post('/_vl/delete', async (req, res, next) => {
    const site = siteFromHost(req);
    if (!site) return next();
    const p = verify(req.query.token || req.headers['x-upload-token']);
    if (!p || p.a !== 'delete' || p.s !== site.siteId || !p.f) return res.status(401).json({ error: 'Token inválido ou expirado.' });
    if (!consumeNonce(p)) return res.status(401).json({ error: 'Token já usado. Peça outro.' });
    res.json({ ok: await removeMedia(site, p.f) });
  });

  // ───────── 4) entrega /_m/<fileId> ─────────
  app.get('/_m/:fileId', async (req, res, next) => {
    const site = siteFromHost(req);
    if (!site) return next();
    const { gatewayUrl, fetchFromGatewayWithHost, getPlan, findUserById } = D();
    const m = (site.media || []).find((x) => x.fileId === req.params.fileId);
    if (!m) return res.status(404).send('Arquivo não encontrado.');
    if (site.status === 'frozen') return res.status(402).send('Este site está temporariamente pausado.');
    const stream = isStreamType(String(m.contentType || '').toLowerCase());
    if (!stream) {
      const lim = getPlan(findUserById(site.userId)).trafficMB * 1024 * 1024;
      if ((site.trafficUsed || 0) >= lim) return res.status(402).send('Limite de tráfego do plano atingido. O dono do site precisa fazer upgrade.');
    }
    try {
      const up = await fetchFromGatewayWithHost(gatewayUrl, req.headers.host, `/raw/${encodeURIComponent(m.fileId)}`,
        req.headers.range ? { Range: req.headers.range } : {});
      if (up.statusCode >= 400) return res.status(up.statusCode === 404 ? 404 : 502).send('Arquivo indisponível nos nós.');
      res.status(up.statusCode);
      const ct = String(m.contentType || '').toLowerCase();
      if (!PLATFORM_PREFIXES.some((p) => ct.startsWith(p))) { // zip etc.: sempre baixar, nunca abrir/rodar na página do site
        const fname = FILE_EXT_MIME[extOf(m.name)] ? m.name : 'arquivo';
        res.setHeader('Content-Type', FILE_EXT_MIME[extOf(m.name)] || 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
      } else res.setHeader('Content-Type', m.contentType || up.headers['content-type'] || 'application/octet-stream');
      if (up.headers['content-range']) res.setHeader('Content-Range', up.headers['content-range']);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); // fileId nunca muda de conteúdo
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(up.body);
      if (!stream) { site.trafficUsed = (site.trafficUsed || 0) + up.body.length; saveSoon(); }
    } catch (e) {
      console.error(`[site-upload] falha ao entregar ${m.fileId}:`, e.message);
      if (!res.headersSent) res.status(502).send('Falha ao buscar o arquivo nos nós.');
    }
  });

  // ───────── 5) painel do dono ─────────
  const auth = (req, res, next) => D().authenticate(req, res, next);
  const ownSite = (req, res) => {
    const s = D().sites.get(req.params.siteId);
    if (!s || s.userId !== req.userId) { res.status(404).json({ error: 'Site not found' }); return null; }
    return s;
  };
  app.get('/api/sites/:siteId/media', auth, (req, res) => {
    const s = ownSite(req, res); if (!s) return;
    const media = [...(s.media || [])].sort((a, b) => b.createdAt - a.createdAt)
      .map((m) => ({ ...m, url: `/_m/${encodeURIComponent(m.fileId)}` }));
    res.json({ media, bytes: media.reduce((n, m) => n + (m.counted ? m.size : 0), 0) });
  });
  app.delete('/api/sites/:siteId/media/:fileId', auth, async (req, res) => {
    const s = ownSite(req, res); if (!s) return;
    res.json({ ok: await removeMedia(s, req.params.fileId) });
  });
}

