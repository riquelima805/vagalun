import express from 'express';
import dotenv from 'dotenv';
import multer from 'multer';
import { optimizeMediaFile, optimizeMediaDir, optimizeVideoBuffer, checkFfmpeg } from './mediaOptimize.js';
import { registerGenerateRoutes } from './aiGenerate.js';
import { registerSiteUploadRoutes } from './siteUpload.js';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { openSafeZip, extractZipToDir, looksLikeZip, ZipSafetyError } from './safeZip.js';
import { PLANS, getPlan, planPriceUsdPerDay, MIN_RECHARGE_USD, MAX_RECHARGE_USD } from './plans.js';
import { createSolPriceFeed, usdToSol, PriceUnavailableError } from './solPrice.js';
import { openStore } from './store.js';
import { chargeDeliveryBatch } from './delivery.js';
import { installConsoleJson, installProcessHandlers, requestLogger, errorLogger, logger } from './logger.js';
import { createSessionManager, csrfGuard, stripSessionCookies } from './sessions.js';
import { createSolanaVerifier } from './solanaPayments.js';
import { makePlatformHostCheck, buildAllowedOrigins, corsMiddleware, helmetMiddleware, buildLimiters } from './security.js';
import QRCode from 'qrcode';
import { createRequire } from 'module';
import http from 'node:http';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';

// Logs em JSON (1 objeto por linha): a partir daqui TODO console.log/warn/error do código vira JSON.
installConsoleJson({ service: 'hosting-web' });
installProcessHandlers();

// Carrega o .env sempre a partir da pasta deste arquivo, não do cwd de quem
// iniciou o processo (pm2/systemd rodando de outra pasta ignorava o .env
// que está aqui do lado do server.js).
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const require = createRequire(import.meta.url);
const {
  publishSiteDir, resolvePublishTargets, resolveStreamTargets, uploadFileToGateway,
  deleteFileFromGateway, publishRoutes, fetchFileFromGateway, isStreamable,
} = require('./gateway-client/publish.cjs');
const { packFunctions, prepareStaticRoot, postAdmin } = require('./gateway-client/functionsBundle.cjs');

const IS_PROD = process.env.NODE_ENV === 'production';
// Teto global de conteúdo DESCOMPACTADO por zip (além do que sobra no plano do usuário).
const ZIP_MAX_UNCOMPRESSED_BYTES = (Number(process.env.ZIP_MAX_UNCOMPRESSED_MB) || 500) * 1024 * 1024;

const GATEWAY_URL = process.env.GATEWAY_URL || null;
const GATEWAY_ADMIN_TOKEN = process.env.GATEWAY_ADMIN_TOKEN || null;
const GATEWAY_RELAY_URL = process.env.GATEWAY_RELAY_URL || null;
const SIGNALING_ADMIN_TOKEN = process.env.SIGNALING_ADMIN_TOKEN || null;
const GATEWAY_NODE_HOST = process.env.GATEWAY_NODE_HOST || null;
const GATEWAY_NODE_PORT = process.env.GATEWAY_NODE_PORT || null;
const GATEWAY_BASE_DOMAIN = process.env.GATEWAY_BASE_DOMAIN || 'gateway.local';
const PUBLIC_BASE_DOMAIN = process.env.PUBLIC_BASE_DOMAIN || GATEWAY_BASE_DOMAIN;
const RESERVED_SUBDOMAINS = new Set(
  (process.env.RESERVED_SUBDOMAINS || 'www,app,api,signal,gateway')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
);

// ===== Endereço escolhido pela pessoa (Etapa A) =====
// Nomes que ninguém pode escolher (além de RESERVED_SUBDOMAINS). Só vale pra ESCOLHA: não muda o roteamento.
const NAME_BLOCKLIST = new Set([
  ...RESERVED_SUBDOMAINS,
  ...('admin,painel,dashboard,mail,smtp,imap,pop,ftp,ns1,ns2,static,assets,login,billing,status,support,suporte,'
    + 'root,vagalun,p2p,raw,drafts,videos,webmail,secure,pagamento,pay').split(','),
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/; // 3 a 40 caracteres
const HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// "pato" | "pato.vagalun.shop" | "https://pato.vagalun.shop/" -> { kind:'sub', sub, domain }
// "meusite.com" -> { kind:'custom', domain } (esse ainda passa pela verificação de DNS em /domain)
function parseDomainInput(input) {
  let s = String(input ?? '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/[\/?#].*$/, '').replace(/\.$/, '');
  if (!s) return { error: 'Informe o endereço.' };
  const base = PUBLIC_BASE_DOMAIN.toLowerCase();
  let sub = null;
  if (s === base) return { error: 'Esse endereço é da plataforma.' };
  if (s.endsWith(`.${base}`)) sub = s.slice(0, -(base.length + 1));
  else if (!s.includes('.')) sub = s;
  if (sub !== null) {
    if (!SUBDOMAIN_RE.test(sub)) {
      return { error: 'Use de 3 a 40 caracteres: letras minúsculas, números e hífen (sem hífen no começo ou no fim).' };
    }
    if (sub.includes('--')) return { error: 'Não use dois hífens seguidos.' };
    if (UUID_RE.test(sub)) return { error: 'Escolha um nome em vez de um código.' };
    if (NAME_BLOCKLIST.has(sub)) return { error: `O nome "${sub}" é reservado. Escolha outro.` };
    return { kind: 'sub', sub, domain: `${sub}.${base}` };
  }
  if (!HOSTNAME_RE.test(s)) return { error: 'Domínio inválido.' };
  return { kind: 'custom', domain: s };
}

// Chave de comparação: "cole" (formato antigo) == "cole.vagalun.shop"; "www.x.com" == "x.com".
function domainKey(d) {
  let k = String(d || '').trim().toLowerCase();
  if (!k) return '';
  if (!k.includes('.')) k += `.${PUBLIC_BASE_DOMAIN.toLowerCase()}`;
  if (k.startsWith('www.')) k = k.slice(4);
  return k;
}

function domainTaken(domain, exceptSiteId) {
  const k = domainKey(domain);
  const base = PUBLIC_BASE_DOMAIN.toLowerCase();
  for (const s of sites.values()) {
    if (exceptSiteId && s.siteId === exceptSiteId) continue;
    if (domainKey(s.domain) === k) return true;
    if (`${s.siteId}.${base}` === k) return true;
  }
  return false;
}

// Valida + confere unicidade. Retorna { domain, kind } ou { status, error }.
function resolveSiteDomain(input, exceptSiteId) {
  const p = parseDomainInput(input);
  if (p.error) return { status: 400, error: p.error };
  if (domainTaken(p.domain, exceptSiteId)) {
    return { status: 409, error: `O endereço ${p.domain} já está em uso. Escolha outro.` };
  }
  return { domain: p.domain, kind: p.kind };
}

// ===== Tráfego de /raw e /p2p no plano do dono do site (Etapa A) =====
const fileOwnerCache = new Map(); // fileId -> siteId
function findRouteOwner(fileId) {
  if (!fileId) return null;
  const hit = fileOwnerCache.get(fileId);
  if (hit) {
    const s = sites.get(hit);
    const r = s && [...(s.lastRoutes || []), ...(s.media || []).map((m) => ({ fileId: m.fileId, path: m.name, contentType: m.contentType }))].find((x) => x.fileId === fileId);
    if (r) return { site: s, route: r };
    fileOwnerCache.delete(fileId);
  }
  for (const s of sites.values()) {
    const r = [...(s.lastRoutes || []), ...(s.media || []).map((m) => ({ fileId: m.fileId, path: m.name, contentType: m.contentType }))].find((x) => x.fileId === fileId);
    if (r) {
      if (fileOwnerCache.size > 5000) fileOwnerCache.clear();
      fileOwnerCache.set(fileId, s.siteId);
      return { site: s, route: r };
    }
  }
  return null;
}
// Vídeo/áudio é cobrado por minuto pelo player: não entra no tráfego do plano.
function isMediaRoute(route) {
  const ct = String(route?.contentType || '').toLowerCase();
  return ct.startsWith('video/') || ct.startsWith('audio/') || isStreamable(String(route?.path || ''));
}
// saveDB reescreve o db.json inteiro: no /raw (muitas requisições Range) junta num salvamento a cada 5 s.
// Mídia enviada pelo próprio site (Etapa B): soma na mesma cota/armazenamento do site.
function mediaBytesOf(site) {
  return ((site && site.media) || []).reduce((n, m) => n + (m.counted ? (m.size || 0) : 0), 0);
}
let trafficSaveTimer = null;
function scheduleTrafficSave() {
  if (trafficSaveTimer) return;
  trafficSaveTimer = setTimeout(() => {
    trafficSaveTimer = null;
    try { saveDB(); } catch (e) { console.error('[traffic] saveDB falhou:', e.message); }
  }, 5000);
}

const INFRA_NODE_IDS = new Set(
  (process.env.GATEWAY_RELAY_NODE_ID || 'gateway-1').split(',').map((s) => s.trim()).filter(Boolean)
);
function isInfraNodeId(nodeId) {
  return INFRA_NODE_IDS.has(nodeId) || nodeId.startsWith('publisher-') || nodeId.startsWith('hosting-platform-') || nodeId.startsWith('lab-'); // lab-* = só executa backend, não guarda arquivo
}
async function getOnlineRelayNodeIds() {
  if (!GATEWAY_RELAY_URL) return [];
  const httpUrl = GATEWAY_RELAY_URL.replace(/^ws/, 'http').replace(/\/$/, '') + '/nodes';
  const headers = SIGNALING_ADMIN_TOKEN ? { 'X-Admin-Token': SIGNALING_ADMIN_TOKEN } : {};
  const resp = await fetch(httpUrl, { headers });
  if (!resp.ok) {
    throw new Error(`signaling respondeu ${resp.status} ao consultar nós online (${httpUrl})`);
  }
  const data = await resp.json();
  const online = Array.isArray(data.online) ? data.online : [];
  return online.filter((nodeId) => !isInfraNodeId(nodeId));
}

// Publica um site inteiro nos nós. Lança erro se não conseguir — quem chama
// decide o que fazer (não apaga o disco local, não confirma o deploy).
async function publishToGateway(siteId, siteDir) {
  if (!GATEWAY_URL) {
    throw new Error('GATEWAY_URL não configurado no .env — sem ele não dá pra publicar (e não existe mais fallback local).');
  }
  const hasTcp = GATEWAY_NODE_HOST && GATEWAY_NODE_PORT;

  let onlineNodes = [];
  if (GATEWAY_RELAY_URL) {
    onlineNodes = await getOnlineRelayNodeIds();
  }
  const hasRelay = onlineNodes.length > 0;

  if (!hasRelay && !hasTcp) {
    throw new Error(
      GATEWAY_RELAY_URL
        ? 'Nenhum nó/celular está conectado ao signaling agora (lista de /nodes veio vazia). Abra o app nos celulares que vão hospedar e tente de novo.'
        : 'Config do gateway incompleta: defina GATEWAY_RELAY_URL (signaling) ou (GATEWAY_NODE_HOST + GATEWAY_NODE_PORT) no .env.'
    );
  }

  // k = quantos nós dão pra reconstruir o arquivo, m = quantos extras de
  // paridade. Com N celulares reais online agora, m>0 aguenta até m cair
  // sem derrubar o site. Com 1 celular só, fica k=1/m=0 (sem redundância).
  const phoneCount = hasRelay ? onlineNodes.length : 1;
  const k = Math.max(1, Math.min(phoneCount, Number(process.env.GATEWAY_K || phoneCount)));
  const m = Math.max(0, Number(process.env.GATEWAY_M || Math.max(0, phoneCount - k)));

  const domain = `${siteId}.${GATEWAY_BASE_DOMAIN}`;
  const site = sites.get(siteId);
  const result = await publishSiteDir(siteDir, domain, {
    gatewayUrl: GATEWAY_URL,
    adminToken: GATEWAY_ADMIN_TOKEN,
    k, m,
    relayUrl: hasRelay ? GATEWAY_RELAY_URL : undefined,
    relayNodeId: hasRelay ? onlineNodes : undefined, // array de nodeIds conectados agora
    nodeHost: hasTcp ? GATEWAY_NODE_HOST : undefined,
    nodePort: hasTcp ? Number(GATEWAY_NODE_PORT) : undefined,
    // Rotas (com fileId) da última publicação bem-sucedida deste site.
    // Arquivo cujo path+conteúdo não mudou é pulado (sem reencode/reupload
    // de shard) — só arquivo novo ou alterado é reenviado aos nós.
    previousRoutes: site?.lastRoutes || [],
    // Anúncio configurado pelo dono do site (POST /api/sites/:siteId/ads no
    // painel) — vira options.ads em todo <video> reescrito pro player P2P.
    adsConfig: site?.adsConfig || null,
    // Sem limite de tamanho/extensão aqui: agora TUDO precisa ir pro nó,
    // já que o disco local deixa de existir depois do publish.
  });
  // Guarda pra próxima republicação poder pular os arquivos que não mudaram.
  // (quem chama publishToGateway já dá saveDB() logo em seguida, mas
  // garantimos aqui também caso isso mude no futuro)
  if (site) { site.lastRoutes = result.routesFull; saveDB(); }
  console.log(
    `[gateway] site publicado: ${domain} (${result.fileCount} arquivo(s): ` +
    `${result.uploaded} enviado(s), ${result.reused} reaproveitado(s) sem mudança, ${result.deletedOrphans} órfão(s) apagado(s) dos nós; ${phoneCount} nó(s): ${onlineNodes.join(', ') || GATEWAY_NODE_HOST})`
  );
  if (result.deleteFailures?.length) {
    console.warn(`[gateway] falha ao apagar ${result.deleteFailures.length} fileId(s) órfão(s) dos nós (ficam ocupando espaço até tentar de novo):`, result.deleteFailures);
  }
  return { domain, fileCount: result.fileCount, uploaded: result.uploaded, reused: result.reused };
}

// Resolve pra qual(is) nó(s) publicar agora (mesma lógica de publishToGateway,
// extraída pra ser reaproveitada pelo Explorador — que publica arquivo a
// arquivo em vez de a pasta inteira). Devolve tudo que
// resolvePublishTargets/uploadFileToGateway/deleteFileFromGateway/publishRoutes
// (gateway-client/publish.cjs) precisam.
async function resolveGatewayConfig() {
  if (!GATEWAY_URL) {
    throw new Error('GATEWAY_URL não configurado no .env — sem ele não dá pra publicar (e não existe mais fallback local).');
  }
  const hasTcp = GATEWAY_NODE_HOST && GATEWAY_NODE_PORT;

  let onlineNodes = [];
  if (GATEWAY_RELAY_URL) {
    onlineNodes = await getOnlineRelayNodeIds();
  }
  const hasRelay = onlineNodes.length > 0;

  if (!hasRelay && !hasTcp) {
    throw new Error(
      GATEWAY_RELAY_URL
        ? 'Nenhum nó/celular está conectado ao signaling agora (lista de /nodes veio vazia). Abra o app nos celulares que vão hospedar e tente de novo.'
        : 'Config do gateway incompleta: defina GATEWAY_RELAY_URL (signaling) ou (GATEWAY_NODE_HOST + GATEWAY_NODE_PORT) no .env.'
    );
  }

  const phoneCount = hasRelay ? onlineNodes.length : 1;
  const k = Math.max(1, Math.min(phoneCount, Number(process.env.GATEWAY_K || phoneCount)));
  const m = Math.max(0, Number(process.env.GATEWAY_M || Math.max(0, phoneCount - k)));

  return {
    gatewayUrl: GATEWAY_URL,
    adminToken: GATEWAY_ADMIN_TOKEN,
    k, m,
    relayUrl: hasRelay ? GATEWAY_RELAY_URL : undefined,
    relayNodeId: hasRelay ? onlineNodes : undefined,
    nodeHost: hasTcp ? GATEWAY_NODE_HOST : undefined,
    nodePort: hasTcp ? Number(GATEWAY_NODE_PORT) : undefined,
  };
}

function siteDomain(siteId) {
  return `${siteId}.${GATEWAY_BASE_DOMAIN}`;
}

// Só usada pela pasta de estágio temporária do upload inicial de .zip
// (POST /api/sites/:id/upload) — o Explorador não usa mais disco, então não
// precisa mais disso pra republicar edições avulsas.
function getDirSize(dir) {
  let size = 0;
  fs.readdirSync(dir).forEach(file => {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    size += stat.size;
    if (stat.isDirectory()) size += getDirSize(full);
  });
  return size;
}

// Sobe UM arquivo direto pros nós (sem pasta local nenhuma) e devolve a rota
// pronta { path, fileId, contentType, size }. Fecha o relayClient sozinho.
// Vídeo/áudio (ver isStreamable) sobe em modo replicado (k=1, várias cópias
// completas) em vez de fatiado — é o que habilita o player P2P no navegador
// (sever/gateway/p2pPlayerScript.js) pra esse arquivo depois.
async function uploadSingleFileToNodes(siteId, relPath, buffer) {
  const gwOpts = await resolveGatewayConfig();
  const streamable = isStreamable(relPath);
  const targets = streamable
    ? await resolveStreamTargets(gwOpts, 3)
    : await resolvePublishTargets(gwOpts);
  try {
    return await uploadFileToGateway(buffer, relPath, siteDomain(siteId), targets, gwOpts);
  } finally {
    if (targets.relayClient) targets.relayClient.close();
  }
}

// Reassina e republica o manifesto do site com a lista de routes dada
// (já resolvidas, com fileId) — sem reencode/reupload de shard nenhum.
// Atualiza site.lastRoutes/gatewayDomain e salva o banco.
async function publishSiteRoutes(site, routes) {
  const gwOpts = await resolveGatewayConfig();
  const result = await publishRoutes(siteDomain(site.siteId), routes, gwOpts);
  site.lastRoutes = routes;
  site.gatewayDomain = result.domain;
  site.storageUsed = routes.reduce((sum, r) => sum + (r.size || 0), 0) + mediaBytesOf(site);
  saveDB();
  return result;
}

// Apaga um fileId dos nós, best-effort (não lança — um shard órfão só fica
// ocupando espaço até uma limpeza futura, nunca deve travar a operação do
// usuário no Explorador).
async function deleteFileRemote(fileId) {
  const gwOpts = await resolveGatewayConfig();
  return deleteFileFromGateway(fileId, gwOpts);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32 || /^secret-key-change/i.test(JWT_SECRET)) {
  console.error('[hosting] JWT_SECRET ausente ou fraca (mínimo 32 caracteres). Gere com: node scripts/gen-secrets.js. Abortando.');
  process.exit(1);
}

// ============ VERIFICAÇÃO DE E-MAIL ============
// Sem SMTP configurado (dev/local), a plataforma não trava: o link de
// verificação é só logado no console do servidor, pra dar pra testar sem
// precisar de um provedor de e-mail de verdade. Em produção, configure
// SMTP_HOST/PORT/USER/PASS (ex: Resend, SendGrid, Gmail app password) e o
// e-mail passa a ser enviado de verdade.
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';
const REQUIRE_EMAIL_VERIFICATION = process.env.REQUIRE_EMAIL_VERIFICATION !== 'false';
const mailTransport = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
    })
  : null;

async function sendVerificationEmail(user) {
  const verifyUrl = `${CLIENT_URL}/app/verify-email?token=${user.verifyToken}`;
  if (!mailTransport) {
    console.log(`✉️  [dev] Link de verificação para ${user.email}: ${verifyUrl}`);
    return;
  }
  try {
    await mailTransport.sendMail({
      from: process.env.SMTP_FROM || 'no-reply@vagalun.shop',
      to: user.email,
      subject: 'Confirme seu e-mail',
      html: `<p>Olá${user.name ? `, ${user.name}` : ''}!</p>
        <p>Confirme seu e-mail para ativar sua conta:</p>
        <p><a href="${verifyUrl}">${verifyUrl}</a></p>
        <p>Se você não criou essa conta, ignore este e-mail.</p>`
    });
  } catch (err) {
    console.error('❌ Falha ao enviar e-mail de verificação:', err.message);
  }
}

// ============ MOEDA: tudo em USD ============
// Preço dos planos, saldo, recarga e débito diário são USD (plans.js). SOL só aparece na hora de pagar:
// a recarga em SOL é convertida pela cotação do momento (solPrice.js) e essa cotação fica travada no pedido.
const solFeed = createSolPriceFeed();
const priceError = (res, e) => (e instanceof PriceUnavailableError ? res.status(503).json({ error: e.message }) : null);
function validRechargeUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < MIN_RECHARGE_USD) return { error: `Recarga mínima: US$ ${MIN_RECHARGE_USD}.` };
  if (n > MAX_RECHARGE_USD) return { error: `Recarga máxima: US$ ${MAX_RECHARGE_USD}.` };
  return { value: Math.round(n * 100) / 100 }; // centavos
}

// ============ COBRANÇA (agora em worker.js) ============
// A cobrança diária e a reconciliação Solana NÃO rodam mais neste processo: ficam no worker
// (worker.js + billing.js), com estado no SQLite — reiniciar o web não perde nada e dois processos
// não cobram em dobro. Aqui sobra só o que depende do gateway: apagar de vez os sites que o worker
// marcou como 'expired' (congelados por falta de saldo há mais de FROZEN_DELETE_AFTER_DAYS).
const FROZEN_DELETE_AFTER_DAYS = Number(process.env.FROZEN_DELETE_AFTER_DAYS || 7);
const BILLING_HISTORY_MAX_DAYS = 90;

async function deleteSiteHard(site) {
  try {
    const siteDir = path.join(sitesDir, site.siteId);
    if (fs.existsSync(siteDir)) fs.rmSync(siteDir, { recursive: true, force: true });
  } catch (err) {
    console.error(`[billing] falha ao apagar pasta local do site ${site.siteId}:`, err.message);
  }
  const files = [...siteRoutes(site).map((r) => r.fileId), ...(site.media || []).map((m) => m.fileId)];
  await Promise.allSettled(files.map((id) => deleteFileRemote(id)));
  sites.delete(site.siteId);
  console.log(`🗑️  Site ${site.siteId} (${site.name}) apagado — congelado sem saldo há mais de ${FROZEN_DELETE_AFTER_DAYS} dia(s).`);
}

let reaping = false;
async function reapExpiredSites() {
  if (reaping) return;
  reaping = true;
  try {
    for (const siteId of store.listExpiredSiteIds()) {
      const site = sites.get(siteId);
      if (site) await deleteSiteHard(site);
      else store.db.prepare('DELETE FROM sites WHERE site_id = ?').run(siteId);
    }
  } catch (err) {
    console.error('[billing] reapExpiredSites falhou:', err.message);
  } finally { reaping = false; }
}

// Storage de uploads temporário
const uploadsDir = path.join(__dirname, 'uploads');
const sitesDir = path.join(__dirname, 'sites');
const docsDir = path.join(__dirname, 'docs');

[uploadsDir, sitesDir, docsDir].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Configurar multer
const upload = multer({ 
  dest: uploadsDir,
  limits: { fileSize: 100 * 1024 * 1024 } // 100MB
});

// Middleware
// Atrás de nginx/Cloudflare o IP real vem em X-Forwarded-For: sem isso o rate limit veria o IP do proxy.
// TRUST_PROXY=1 (um proxy na frente) é o padrão em produção; ajuste conforme sua infra.
{
  const tp = process.env.TRUST_PROXY ?? (IS_PROD ? '1' : 'false');
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp === 'false' ? false : tp);
}
const isPlatformHost = makePlatformHostCheck({ publicBaseDomain: PUBLIC_BASE_DOMAIN, reservedSubdomains: RESERVED_SUBDOMAINS });
const allowedOrigins = buildAllowedOrigins({ publicBaseDomain: PUBLIC_BASE_DOMAIN, clientUrl: CLIENT_URL, extra: process.env.CORS_ORIGINS, production: IS_PROD });
const limiters = buildLimiters({ userKey });
app.use(requestLogger());                                        // 1ª da fila: 403/429 de CORS e rate limit também entram no access log
app.use(helmetMiddleware({ isPlatformHost, production: IS_PROD }));
app.use(corsMiddleware({ allowedOrigins, isPlatformHost }));
app.use(csrfGuard({ allowedOrigins, hasSessionCookies: (req) => sessions.hasSessionCookies(req) }));

// ============ DENÚNCIA DO PLAYER (POST /report) ============
// O botão "Denunciar" do player faz POST /report no domínio do site. O proxy abaixo só repassa GET, então o POST
// precisa de rota própria — e vir ANTES do roteamento por site (senão cai no manifesto do site / no Lua).
// Quem valida, limita por IP e guarda é o gateway (gateway/reports.js).
app.post('/report', express.text({ type: () => true, limit: '8kb' }), async (req, res) => {
  if (!GATEWAY_URL) return res.status(503).json({ ok: false, error: 'GATEWAY_URL não configurado no servidor.' });
  try {
    const up = await fetch(`${GATEWAY_URL.replace(/\/+$/, '')}/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'X-Forwarded-For': String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(),
        'X-Forwarded-Host': req.headers.host || '',
      },
      body: typeof req.body === 'string' ? req.body : '',
      signal: AbortSignal.timeout(8000),
    });
    res.status(up.status).type('application/json').send(await up.text());
  } catch (err) {
    console.error('[proxy /report] erro ao encaminhar pro gateway:', err.message);
    res.status(502).json({ ok: false, error: 'Falha ao encaminhar a denúncia.' });
  }
});

// ============ PROXY GLOBAL /p2p/ e /raw/ (rotas do gateway, não de site) ============
// Precisa vir ANTES do roteamento por subdomínio de sites logo abaixo.
// Motivo: /p2p/:fileId e /raw/:fileId são content-addressed pelo fileId —
// não pertencem a nenhum "site" específico. Se uma página (ex: um vídeo
// embutido via vagalun-player) está publicada dentro de um site qualquer
// e o player faz fetch('/p2p/<fileId>') relativo, isso batia no middleware
// de subdomínio de baixo, que tentava achar esse path DENTRO do manifesto
// daquele site — e dava 404, mesmo o fileId existindo (só que registrado
// sob outro domínio). O player caía silenciosamente pro fallback /raw, sem
// nunca tentar WebRTC de verdade.
app.use(async (req, res, next) => {
  // /__vgl/* (bundle do player oficial: JS, CSS, pool de gateways, ponte do service worker) e /vagalun-sw.js são
  // arquivos da PLATAFORMA, servidos pelo gateway para qualquer site. Sem isto, um site de Functions com rota
  // '/*' (ex.: o Telão) mandava o pedido do player para o Lua, que respondia 404; o player não carregava e a
  // página caía no <video controls> nativo (a barra de controles do Android/Chrome em vez do player Vagalun).
  const isPlayerAsset = (req.path.startsWith('/__vgl/') || req.path === '/vagalun-sw.js') && (req.method === 'GET' || req.method === 'HEAD');
  if (!(req.path.startsWith('/p2p/') || req.path.startsWith('/raw/') || isPlayerAsset)) return next();
  if (!GATEWAY_URL) return res.status(503).send('GATEWAY_URL não configurado no servidor.');

  // Etapa A: arquivo comum (imagem etc.) conta no tráfego do plano do dono; vídeo/áudio não (entrega de vídeo é cobrada por minuto: ver delivery.js e o medidor do gateway).
  let rawFileId = '';
  if (!isPlayerAsset) { try { rawFileId = decodeURIComponent(req.path.replace(/^\/(?:raw|p2p)\//, '').split('/')[0] || ''); } catch { rawFileId = ''; } }
  const rawOwner = (rawFileId && !videos.has(rawFileId)) ? findRouteOwner(rawFileId) : null;
  const countRawTraffic = !!rawOwner && !isMediaRoute(rawOwner.route);
  if (countRawTraffic) {
    const ownerPlan = getPlan(findUserById(rawOwner.site.userId));
    if ((rawOwner.site.trafficUsed || 0) >= ownerPlan.trafficMB * 1024 * 1024) {
      return res.status(402).send('Limite de tráfego do plano atingido. O dono do site precisa fazer upgrade.');
    }
  }

  try {
    // Encaminha o Host original — o gateway resolve o arquivo pelo fileId
    // no path, não pelo domínio (testado: funciona mesmo com Host de outro
    // site). Mantém Range pra funcionar com vídeo/seek.
    const upstream = await fetchFromGatewayWithHost(
      GATEWAY_URL,
      req.headers.host,
      req.path,
      {
        ...(req.headers.range ? { Range: req.headers.range } : {}),
        // sem isso o gateway vê SEMPRE o IP do hosting: os tetos por IP dos recibos (bilhetes, bytes) e o geo
        // do espectador passariam a valer pra TODOS os espectadores juntos.
        'X-Forwarded-For': String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(),
      }
    );

    res.status(upstream.statusCode);
    if (upstream.headers['content-type']) res.setHeader('Content-Type', upstream.headers['content-type']);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    if (upstream.headers['access-control-allow-origin']) res.setHeader('Access-Control-Allow-Origin', upstream.headers['access-control-allow-origin']);
    if (isPlayerAsset) {
      if (upstream.headers['cache-control']) res.setHeader('Cache-Control', upstream.headers['cache-control']);
      if (upstream.headers['service-worker-allowed']) res.setHeader('Service-Worker-Allowed', upstream.headers['service-worker-allowed']);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.send(upstream.body);
    if (countRawTraffic && upstream.statusCode < 400) {
      rawOwner.site.trafficUsed = (rawOwner.site.trafficUsed || 0) + upstream.body.length;
      scheduleTrafficSave();
    }
  } catch (err) {
    console.error('[proxy /p2p|raw] erro ao encaminhar pro gateway:', err.message);
    res.status(502).send('Falha ao encaminhar pro gateway.');
  }
});

// ============ Vagalun Functions: repasse completo ao gateway ============
// O caminho de arquivos estáticos (sendSiteFile) só faz GET e perde o corpo e o Authorization. Para as rotas de
// backend do site (vagalun.toml), encaminhamos a requisição INTEIRA (método, corpo, cabeçalhos) ao gateway.
async function proxyToGatewayFull(req, res, gatewayHost) {
  if (!GATEWAY_URL) return res.status(503).json({ error: 'GATEWAY_URL não configurado no servidor.' });
  const u = new URL(GATEWAY_URL);
  const lib = u.protocol === 'https:' ? (await import('node:https')).default : http;
  const drop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'transfer-encoding']);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!drop.has(k)) headers[k] = v;
  // O código do cliente (Lua) NUNCA pode ver o cookie de sessão da plataforma; os cookies do próprio site dele passam.
  const safeCookie = stripSessionCookies(req.headers.cookie);
  if (safeCookie) headers.cookie = safeCookie; else delete headers.cookie;
  headers['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
  // O gateway acha o pacote da função pelo domínio UUID (site.gatewayDomain), não pelo endereço escolhido.
  if (gatewayHost) { headers['x-forwarded-host'] = req.headers.host || ''; headers.host = gatewayHost; }
  const up = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
    method: req.method, path: req.originalUrl, headers, timeout: 30000 }, (r) => {
    const out = { ...r.headers };
    for (const k of drop) delete out[k];
    res.writeHead(r.statusCode || 502, out);
    r.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', (e) => {
    console.error('[proxy functions] erro:', e.message);
    if (!res.headersSent) res.status(502).json({ error: 'Falha ao encaminhar ao gateway.' }); else res.end();
  });
  req.pipe(up);
}

// ============ Upload de mídia por token de site (Etapa B) ============
// Precisa vir ANTES do roteamento por subdomínio e do repasse das funções: /_vl/* e /_m/* são da hospedagem.
// As dependências vão num thunk porque sites/saveDB/etc. são declarados mais abaixo neste arquivo.
registerSiteUploadRoutes(app, () => ({
  sites, saveDB, getPlan, findUserById, authenticate,
  uploadSingleFileToNodes, optimizeMediaFile, deleteFileRemote, fetchFromGatewayWithHost,
  gatewayUrl: GATEWAY_URL, publicBaseDomain: PUBLIC_BASE_DOMAIN,
}));

// ============ ROTEAMENTO POR SUBDOMÍNIO (sites publicados) ============
// Precisa vir ANTES de express.static('public') e de qualquer outra rota:
// se o Host da requisição for um subdomínio de PUBLIC_BASE_DOMAIN que não
// seja reservado (www/app/api/...), tratamos como acesso direto a um site
// publicado (ex: cole.vagalun.shop), resolvido por Host — não por path.
// Sem isso, o express.static já responde com public/index.html antes de
// chegar em qualquer outro middleware (foi o bug que você viu).
app.use(async (req, res, next) => {
  const hostHeader = (req.headers.host || '').split(':')[0].toLowerCase();
  if (!hostHeader || !PUBLIC_BASE_DOMAIN) return next();

  const base = PUBLIC_BASE_DOMAIN.toLowerCase();
  if (hostHeader === base) return next(); // apex (vagalun.shop) -> painel/API normal

  const isSubdomainOfBase = hostHeader.endsWith(`.${base}`);
  const subdomain = isSubdomainOfBase ? hostHeader.slice(0, -(`.${base}`.length)) : null;
  if (isSubdomainOfBase && (RESERVED_SUBDOMAINS.has(subdomain) || subdomain.includes('.'))) {
    return next(); // www/app/api/... ou sub-sub-domínio -> painel normal
  }

  // Acha o site: por siteId direto (ex: 762e748c-....vagalun.shop), pelo
  // domínio customizado escolhido na criação (aceita "cole" curto ou
  // "cole.vagalun.shop" completo), OU por domínio próprio raiz do usuário
  // (ex: meusite.com, apontado via CNAME/A na tela de DNS) — nesse caso
  // hostHeader NÃO termina em .PUBLIC_BASE_DOMAIN, então precisa comparar
  // direto contra site.domain (com e sem "www.").
  const site = [...sites.values()].find((s) => {
    const d = String(s.domain || '').toLowerCase();
    if (isSubdomainOfBase) {
      return s.siteId === subdomain || d === subdomain || d === hostHeader;
    }
    // domínio próprio (root, fora do PUBLIC_BASE_DOMAIN)
    return d === hostHeader || d === `www.${hostHeader}` || `www.${d}` === hostHeader;
  });

  if (!site) {
    // Não é subdomínio nosso nem domínio próprio conhecido -> deixa pra outra rota/serviço
    if (!isSubdomainOfBase) return next();
    res.status(404).send(`Nenhum site publicado em ${hostHeader}`);
    return;
  }

  // Vagalun Functions: rotas de backend do site vão ao gateway com método, corpo e cabeçalhos
  if (site.functions && Array.isArray(site.functions.routes)
      && site.functions.routes.some((r) => (r.endsWith('/*') ? req.path.startsWith(r.slice(0, -1)) : req.path === r))) {
    return proxyToGatewayFull(req, res, site.gatewayDomain);
  }

  await sendSiteFile(req, res, site.siteId, req.path);
});

// ============ COBRANÇA DE ENTREGA DE VÍDEO (chamada só pelo gateway) ============
// O gateway mede os bytes de vídeo entregues e manda o lote aqui. Quem converte em minutos (bitrate real do
// vídeo) e debita o saldo do dono é o hosting — ver delivery.js. Token próprio, nunca o mesmo do admin;
// sem HOSTING_INTERNAL_TOKEN a rota fica desligada (fail-closed).
function internalTokenOk(req) {
  const want = process.env.HOSTING_INTERNAL_TOKEN;
  if (!want) return null;
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(m[1]), h(want));
}
app.post('/internal/delivery-charge', express.json({ limit: '1mb' }), (req, res) => {
  const ok = internalTokenOk(req);
  if (ok === null) return res.status(503).json({ error: 'HOSTING_INTERNAL_TOKEN não configurado no hosting.' });
  if (!ok) return res.status(401).json({ error: 'não autorizado' });
  try {
    res.json(chargeDeliveryBatch({ store, batchId: req.body?.batchId, items: req.body?.items }));
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error('[delivery-charge] falha:', e);
    res.status(500).json({ error: 'falha ao cobrar entrega' });
  }
});

// Stripe manda o corpo raw (não JSON já parseado) porque a verificação de
// assinatura usa os bytes exatos — por isso essa rota precisa vir ANTES do
// app.use(express.json()) global logo abaixo, senão o corpo já chega
// parseado/alterado e a assinatura nunca bate.
app.post('/api/billing/stripe/webhook', limiters.webhook, express.raw({ type: 'application/json' }), async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(400).send('Stripe não configurado.');
  try {
    const { default: Stripe } = await import('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    if (!process.env.STRIPE_WEBHOOK_SECRET) {
      console.error('[stripe] STRIPE_WEBHOOK_SECRET ausente: webhook recusado (sem ele qualquer pessoa poderia forjar pagamento).');
      return res.status(400).send('Webhook não configurado.');
    }
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
    } catch (e) {
      return res.status(400).send('Assinatura inválida.');
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const userId = session.metadata?.userId;
      const amountUsd = Number(session.metadata?.amountUsd);
      if (session.payment_status && session.payment_status !== 'paid') {
        return res.json({ received: true }); // ainda não pago: o Stripe manda outro evento quando pagar
      }
      const user = userId ? findUserById(userId) : null;
      if (!user) {
        console.error(`[stripe] evento ${event.id}: usuário ${userId} não existe; ignorado.`);
      } else if (amountUsd > 0 && amountUsd <= 100000) {
        // ref único por sessão: o Stripe reenvia eventos (retry) e isso NÃO pode creditar duas vezes.
        const r = store.credit(userId, amountUsd, `stripe:${session.id}`);
        console.log(r.applied ? `✅ [stripe] $${amountUsd} creditado pro usuário ${userId}` : `↩️ [stripe] sessão ${session.id} já creditada; ignorado.`);
      }
    }
    res.json({ received: true });
  } catch (error) {
    console.error('❌ Erro no webhook do Stripe:', error.message);
    res.status(400).send(`Webhook error: ${error.message}`);
  }
});

app.use('/api', limiters.api);
app.use(express.json());
app.use(express.static('public'));

// ============ PAINEL (React, client/dist) SERVIDO EM /app ============
// O client é buildado com `base: '/app/'` (vite.config.js) e o Router usa
// basename="/app" — mas até aqui o server nunca servia esse build em lugar
// nenhum, nem em dev nem em produção. Resultado: /app/sites e qualquer rota
// direta do painel dava 404 (ou a mensagem confusa do próprio Vite quando
// rodado solto na porta 5173 sem o prefixo /app/). Agora: serve os arquivos
// estáticos do build em /app, e qualquer rota client-side dentro de /app
// (ex: /app/sites, /app/billing, refresh de página) cai no index.html do
// painel — o React Router assume a partir daí.
const clientDistDir = path.join(__dirname, 'client', 'dist');
if (fs.existsSync(clientDistDir)) {
  app.use('/app', express.static(clientDistDir));
  app.get('/app/*', (req, res) => {
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
} else {
  // Build do painel ainda não foi gerado (rode `npm run build` em hosting/client).
  app.get('/app', (req, res) => {
    res.status(503).send('Painel não buildado ainda: rode "npm run build" em hosting/client.');
  });
}

// ============ PERSISTÊNCIA (SQLite — store.js) ============
// Antes: data/db.json reescrito inteiro a cada saveDB(); uma queda no meio corrompia usuários, saldos
// e pagamentos. Agora: SQLite em modo WAL, migrações em migrations/*.sql, transações.
// `users`, `sites` e `videos` continuam sendo Maps em memória (o resto do código não muda), mas cada
// set()/delete() já grava no banco e saveDB() grava só o que mudou. Saldo, plano e status de congelamento
// vivem no SQLite (user.balance, user.plan, site.status são espelhos do banco) porque o worker de
// cobrança, em outro processo, também mexe neles.
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({
  file: process.env.HOSTING_DB_FILE || path.join(dataDir, 'hosting.sqlite'),
  migrationsDir: path.join(__dirname, 'migrations'),
});
const { users, sites, videos } = store;
// Quem enviou o quê (conta + IP + user-agent + horário). Falha aqui nunca derruba o upload.
const insertUploadAudit = store.db.prepare('INSERT INTO upload_audit (ts, user_id, site_id, kind, file_name, size_bytes, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
function auditUpload(kind) {
  return (req, _res, next) => {
    try {
      const files = req.files?.length ? req.files : (req.file ? [req.file] : [null]);
      const siteId = String(req.params.siteId || (kind === 'video' ? videosSiteId(req.userId) : ''));
      for (const f of files) {
        insertUploadAudit.run(Date.now(), String(req.userId || ''), siteId, kind,
          String(f?.originalname || '').slice(0, 300), f?.size ?? null, String(req.ip || '').slice(0, 64),
          String(req.headers['user-agent'] || '').slice(0, 300));
      }
    } catch (e) { console.warn('[audit] não registrei o upload:', e.message); }
    next();
  };
}
const saveDB = () => store.save();
if (fs.existsSync(path.join(dataDir, 'db.json'))) {
  console.warn('[db] data/db.json (formato antigo) foi IGNORADO: o hosting agora usa data/hosting.sqlite. Pode apagar o db.json.');
}
// Tráfego do plano é MENSAL: zera quando vira o mês (antes nunca zerava, e o free acabava pra sempre).
function resetTrafficIfNewMonth() {
  const month = new Date().toISOString().slice(0, 7);
  let n = 0;
  for (const s of sites.values()) {
    if (s.trafficPeriod !== month) { s.trafficPeriod = month; s.trafficUsed = 0; n++; }
  }
  if (n) { saveDB(); console.log(`[traffic] mês ${month}: contador de tráfego zerado em ${n} site(s).`); }
}
resetTrafficIfNewMonth();
setInterval(resetTrafficIfNewMonth, 60 * 60 * 1000);
setTimeout(reapExpiredSites, 15_000);
setInterval(reapExpiredSites, 60_000);
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10); // login de e-mail inexistente gasta o mesmo tempo
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const normEmail = (e) => String(e ?? '').trim().toLowerCase();

// ============ HELPERS ============
function findUserById(userId) {
  for (const u of users.values()) {
    if (u.userId === userId) return u;
  }
  return null;
}

// ============ SESSÃO (sessions.js): cookie httpOnly + refresh rotativo ============
// Access token de 15 min e refresh de 7 dias de inatividade (teto 30), ambos em cookie httpOnly: o JavaScript da
// página não lê nenhum dos dois. O JSON de login ainda devolve `token` (o access de 15 min) só para scripts/testes
// que usam `Authorization: Bearer`; o painel React ignora e não guarda nada em localStorage.
const COOKIE_SECURE = process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE !== 'false' : IS_PROD;
const sessions = createSessionManager({
  store, jwtSecret: JWT_SECRET,
  secureCookies: COOKIE_SECURE,
  accessMinutes: Number(process.env.ACCESS_TOKEN_MINUTES) || 15,
  idleDays: Number(process.env.SESSION_IDLE_DAYS) || 7,
  maxDays: Number(process.env.SESSION_MAX_DAYS) || 30,
  graceMs: (Number(process.env.REFRESH_GRACE_SECONDS) || 30) * 1000, // 2 abas renovando juntas não se derrubam
  // JWT de 7 dias emitido antes desta versão continua valendo até vencer (no máximo 7 dias). Depois disso pode desligar: ALLOW_LEGACY_TOKENS=false
  allowLegacyTokens: process.env.ALLOW_LEGACY_TOKENS !== 'false',
  userExists: (userId) => !!findUserById(userId),
});
setInterval(() => { try { const n = store.sessionGc(); if (n) logger.info('sessões vencidas removidas', { n }); } catch (e) { logger.error('sessionGc falhou', e); } }, 60 * 60 * 1000).unref();

// Chave do rate limit: usuário logado (mesmo antes do `authenticate` rodar) ou, na falta, o IP.
function userKey(req) {
  const who = sessions.resolve(req);
  return who?.userId ? `u:${who.userId}` : `ip:${req.ip}`;
}

const authenticate = (req, res, next) => {
  const who = sessions.resolve(req);
  if (!who) return res.status(401).json({ error: 'Invalid token' });
  req.userId = who.userId;
  req.sessionId = who.sid;
  next();
};

// ============ ADMIN (lista no .env: ADMIN_EMAILS=a@x.com,b@y.com) ============
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const userIsAdmin = (userId) => {
  for (const u of users.values()) if (u.userId === userId) return ADMIN_EMAILS.has(String(u.email || '').toLowerCase());
  return false;
};
const requireAdmin = (req, res, next) => (userIsAdmin(req.userId) ? next() : res.status(403).json({ error: 'Acesso restrito a administradores.' }));

// ============ AUTH ROUTES ============
app.post('/api/auth/register', limiters.register, async (req, res) => {
  try {
    const email = normEmail(req.body?.email);
    const { password, name } = req.body || {};
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
      return res.status(400).json({ error: 'A senha precisa ter de 8 a 200 caracteres.' });
    }
    if (users.has(email)) {
      return res.status(400).json({ error: 'Email already exists' });
    }
    
    const hashedPassword = await bcrypt.hash(password, 10);
    if (users.has(email)) { // outra requisição pode ter criado a mesma conta enquanto o bcrypt rodava
      return res.status(400).json({ error: 'Email already exists' });
    }
    const userId = uuidv4();
    const verifyToken = crypto.randomBytes(32).toString('hex');

    const newUser = {
      userId,
      email,
      password: hashedPassword,
      name,
      balance: 0,
      plan: 'free', // free, basic, pro, business
      storageUsed: 0,
      trafficUsed: 0,
      createdAt: new Date(),
      walletAddress: null, // Solana
      emailVerified: !REQUIRE_EMAIL_VERIFICATION,
      verifyToken: REQUIRE_EMAIL_VERIFICATION ? verifyToken : null,
      verifyTokenCreatedAt: new Date()
    };
    users.set(email, newUser);
    saveDB();

    if (REQUIRE_EMAIL_VERIFICATION) {
      await sendVerificationEmail(newUser);
      // Não devolve token de sessão ainda: precisa confirmar o e-mail antes
      // de poder entrar (ver /api/auth/login abaixo).
      return res.json({
        userId,
        requiresEmailVerification: true,
        message: 'Conta criada! Enviamos um link de confirmação para o seu e-mail.'
      });
    }

    res.json({ ...sessions.issue(res, userId), userId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/auth/verify-email', limiters.emailFlow, async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'Token ausente' });

    let matched = null;
    for (const u of users.values()) {
      if (u.verifyToken && u.verifyToken === token) { matched = u; break; }
    }
    if (!matched) return res.status(400).json({ error: 'Token inválido ou já usado' });

    matched.emailVerified = true;
    matched.verifyToken = null;
    saveDB();

    const s = sessions.issue(res, matched.userId);
    res.json({ success: true, token: s.token, expiresIn: s.expiresIn, userId: matched.userId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/resend-verification', limiters.emailFlow, async (req, res) => {
  try {
    const email = normEmail(req.body?.email);
    const user = users.get(email);
    // Não revela se o e-mail existe ou não (evita enumeração de contas).
    if (!user || user.emailVerified) {
      return res.json({ success: true, message: 'Se o e-mail existir e ainda não estiver confirmado, reenviamos o link.' });
    }
    user.verifyToken = crypto.randomBytes(32).toString('hex');
    user.verifyTokenCreatedAt = new Date();
    saveDB();
    await sendVerificationEmail(user);
    res.json({ success: true, message: 'Se o e-mail existir e ainda não estiver confirmado, reenviamos o link.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/login', limiters.login, limiters.loginEmail, async (req, res) => {
  try {
    const email = normEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const user = users.get(email);
    
    if (!user) await bcrypt.compare(password, DUMMY_HASH);
    if (!user || !await bcrypt.compare(password, user.password)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (REQUIRE_EMAIL_VERIFICATION && !user.emailVerified) {
      return res.status(403).json({
        error: 'Confirme seu e-mail antes de entrar. Verifique sua caixa de entrada (e spam).',
        emailNotVerified: true
      });
    }
    
    res.json({ ...sessions.issue(res, user.userId), userId: user.userId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Renova o access token usando o cookie de refresh (o painel chama sozinho quando uma requisição volta 401).
app.post('/api/auth/refresh', limiters.refresh, (req, res) => {
  const r = sessions.refresh(req, res);
  if (!r.ok) return res.status(401).json({ error: 'Sessão expirada. Entre novamente.', reason: r.reason });
  res.json({ token: r.token, expiresIn: r.expiresIn, userId: r.userId });
});

// Sair: revoga a sessão no banco (não só apaga o cookie) — o access token que sobrou deixa de valer na hora.
app.post('/api/auth/logout', (req, res) => {
  sessions.logout(req, res);
  res.json({ success: true });
});

// Sair de TODOS os dispositivos (útil se suspeitar de roubo de sessão).
app.post('/api/auth/logout-all', authenticate, (req, res) => {
  res.json({ success: true, revoked: sessions.logoutAll(req.userId, res) });
});

// Migração única: o painel antigo guardava um JWT de 7 dias no localStorage. O painel novo troca esse token por uma
// sessão em cookie (que não vive além do que o token antigo viveria) e apaga o localStorage.
app.post('/api/auth/exchange', limiters.refresh, (req, res) => {
  const r = sessions.exchangeLegacy(req, res);
  if (!r.ok) return res.status(401).json({ error: 'Token antigo inválido ou migração desativada.', reason: r.reason });
  res.json({ token: r.token, expiresIn: r.expiresIn, userId: r.userId });
});

app.get('/api/auth/me', authenticate, (req, res) => {
  let user = null;
  for (const u of users.values()) {
    if (u.userId === req.userId) {
      user = u;
      break;
    }
  }
  
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  const { password, verifyToken, ...safe } = user;
  res.json({ ...safe, isAdmin: ADMIN_EMAILS.has(String(user.email || '').toLowerCase()) });
});

// ============ MONITOR DE NÓS (admin) ============
// O painel NÃO conhece o token do signaling: chama estas rotas (login + admin) e o
// hosting fala com o signaling usando SIGNALING_ADMIN_TOKEN, que fica só no .env do servidor.
function signalingHttpBase() {
  if (process.env.SIGNALING_HTTP_URL) return process.env.SIGNALING_HTTP_URL.replace(/\/$/, '');
  if (GATEWAY_RELAY_URL) return GATEWAY_RELAY_URL.replace(/^ws/, 'http').replace(/\/$/, '');
  return null;
}
async function signalingAdminGet(pathAndQuery, res) {
  const base = signalingHttpBase();
  if (!base) return res.status(503).json({ error: 'Signaling não configurado (SIGNALING_HTTP_URL ou GATEWAY_RELAY_URL).' });
  try {
    const headers = SIGNALING_ADMIN_TOKEN ? { 'X-Admin-Token': SIGNALING_ADMIN_TOKEN } : {};
    const r = await fetch(base + pathAndQuery, { headers, signal: AbortSignal.timeout(8000) });
    // 401 do signaling = token do .env do hosting errado: vira 502 para não ser confundido com falta de login/permissão do usuário
    if (r.status === 401) return res.status(502).json({ error: 'Hosting sem permissão no signaling (confira SIGNALING_ADMIN_TOKEN no .env do hosting).' });
    const body = await r.json().catch(() => ({}));
    return res.status(r.status).json(body);
  } catch (e) {
    return res.status(502).json({ error: 'Não foi possível falar com o signaling.' });
  }
}
app.get('/api/admin/nodes', authenticate, requireAdmin, (req, res) => signalingAdminGet('/nodes', res));
app.get('/api/admin/nodes/history', authenticate, requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
  return signalingAdminGet('/nodes/history?limit=' + limit, res);
});
app.get('/api/admin/nodes/stats', authenticate, requireAdmin, (req, res) => signalingAdminGet('/nodes/stats', res));

// ============ CONSTRUTOR DE SITES COM IA (aiGenerate.js) ============
// /api/generate, /api/generate/publish e /drafts/:id. Fica ANTES das rotas
// catch-all (/:siteId, /:siteId/*) lá embaixo, senão /drafts/x/ seria lido como site.
// A geração com IA custa dinheiro por chamada: limite por usuário.
app.use('/api/generate', limiters.ai);
registerGenerateRoutes(app, {
  authenticate, sites, saveDB, findUserById, getPlan, uuidv4,
  sitesDir, draftsDir: path.join(__dirname, 'drafts'),
  publishToGateway, publicBaseDomain: PUBLIC_BASE_DOMAIN,
  resolveSiteDomain, mediaBytesOf,
});

// ============ SITES ROUTES ============
app.post('/api/sites', authenticate, (req, res) => {
  try {
    const { name, domain } = req.body;

    const user = findUserById(req.userId);
    const plan = getPlan(user);
    const userSiteCount = [...sites.values()].filter(s => s.userId === req.userId).length;

    if (userSiteCount >= plan.maxSites) {
      return res.status(403).json({
        error: `Seu plano (${plan.name}) permite no máximo ${plan.maxSites} site(s). Faça upgrade em /billing para criar mais.`
      });
    }

    const siteId = uuidv4();
    // Domínio "provisório" mostrado antes do publish real: usa o mesmo
    // PUBLIC_BASE_DOMAIN que o publishToGateway usa de verdade (env
    // PUBLIC_BASE_DOMAIN, com fallback pro GATEWAY_BASE_DOMAIN), então o
    // painel já mostra o endereço final/real (ex: siteId.vagalun.shop) em
    // vez do placeholder "plataforma.local" que nunca resolve pra nada.
    const defaultDomain = `${siteId}.${PUBLIC_BASE_DOMAIN}`;
    let chosenDomain = defaultDomain;
    if (domain && String(domain).trim()) {
      const r = resolveSiteDomain(domain, null);
      if (r.error) return res.status(r.status).json({ error: r.error });
      chosenDomain = r.domain;
    }

    sites.set(siteId, {
      siteId,
      userId: req.userId,
      name,
      domain: chosenDomain,
      status: 'ready',
      storageUsed: 0,
      trafficUsed: 0,
      url: `https://${chosenDomain}`,
      createdAt: new Date(),
      files: []
    });
    saveDB();
    
    // Criar diretório do site
    const siteDir = path.join(sitesDir, siteId);
    fs.mkdirSync(siteDir, { recursive: true });
    
    res.json(sites.get(siteId));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/sites', authenticate, (req, res) => {
  const userSites = [...sites.values()].filter(s => s.userId === req.userId);
  res.json(userSites);
});

app.get('/api/sites/:siteId', authenticate, (req, res) => {
  const site = sites.get(req.params.siteId);
  
  if (!site || site.userId !== req.userId) {
    return res.status(404).json({ error: 'Site not found' });
  }
  
  res.json(site);
});

// Apaga um site do usuário sob demanda (diferente do deleteSiteHard, que só
// roda automaticamente pra sites congelados há muito tempo sem saldo).
// Apaga: arquivos no(s) gateway node(s), a pasta local e o registro em `sites`.
app.delete('/api/sites/:siteId', authenticate, async (req, res) => {
  try {
    const site = sites.get(req.params.siteId);
    if (!site || site.userId !== req.userId) {
      return res.status(404).json({ error: 'Site not found' });
    }

    // Apaga cada arquivo publicado no(s) nó(s) do gateway (best-effort —
    // se um nó estiver offline não trava o resto da exclusão).
    const routes = siteRoutes(site);
    await Promise.allSettled([...routes.map((r) => r.fileId), ...(site.media || []).map((m) => m.fileId)].map((id) => deleteFileRemote(id)));

    // Apaga a pasta local do site (fonte usada antes de publicar/preview).
    try {
      const siteDir = path.join(sitesDir, site.siteId);
      if (fs.existsSync(siteDir)) fs.rmSync(siteDir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[sites] falha ao apagar pasta local do site ${site.siteId}:`, err.message);
    }

    sites.delete(site.siteId);
    saveDB();

    console.log(`🗑️  Site ${site.siteId} (${site.name}) apagado pelo usuário ${req.userId}.`);
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Erro ao apagar site:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============ UPLOAD & DEPLOY ============
app.post('/api/sites/:siteId/upload', authenticate, limiters.upload, upload.single('file'), auditUpload('zip'), async (req, res) => {
  try {
    const site = sites.get(req.params.siteId);
    
    if (!site || site.userId !== req.userId) {
      return res.status(404).json({ error: 'Site not found' });
    }
    
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const user = findUserById(req.userId);
    const plan = getPlan(user);
    const limitBytes = plan.storageMB * 1024 * 1024;

    // Falha rápida: o próprio .zip já estoura o limite do plano
    if (req.file.size > limitBytes) {
      fs.rmSync(req.file.path, { force: true });
      return res.status(402).json({
        error: `Arquivo (${(req.file.size / 1024 / 1024).toFixed(2)} MB) excede o limite de armazenamento do plano ${plan.name} (${plan.storageMB} MB). Faça upgrade em /billing.`
      });
    }
    
    const siteDir = path.join(sitesDir, req.params.siteId);
    const oldSiteBytes = fs.existsSync(siteDir) ? getDirSize(siteDir) : 0;
    
    // Extração SEGURA (safeZip.js): valida todas as entradas antes de gravar, bloqueia "../", caminho
    // absoluto, symlink e zip bomb, e conta os bytes REAIS descompactados (não confia no tamanho
    // declarado no ZIP). O teto é o que ainda cabe no plano: o disco nunca enche além disso.
    if (!looksLikeZip(req.file.path)) {
      fs.rmSync(req.file.path, { force: true });
      return res.status(400).json({ error: 'O arquivo enviado não é um .zip válido.' });
    }
    const otherBytesBefore = [...sites.values()]
      .filter(s => s.userId === req.userId && s.siteId !== req.params.siteId)
      .reduce((sum, s) => sum + (s.storageUsed || 0), 0);
    const budgetBytes = Math.max(0, limitBytes - otherBytesBefore - mediaBytesOf(site));
    fs.rmSync(siteDir, { recursive: true, force: true }); // a pasta de estágio sempre começa vazia
    try {
      await extractZipToDir(req.file.path, siteDir, { maxTotalBytes: Math.min(budgetBytes, ZIP_MAX_UNCOMPRESSED_BYTES) });
    } catch (zerr) {
      fs.rmSync(req.file.path, { force: true });
      fs.mkdirSync(siteDir, { recursive: true });
      if (zerr instanceof ZipSafetyError) {
        const overPlan = zerr.code === 'TOTAL_TOO_BIG' && budgetBytes < ZIP_MAX_UNCOMPRESSED_BYTES;
        console.warn(`[upload] zip rejeitado (site ${req.params.siteId}, user ${req.userId}): ${zerr.code}`);
        return res.status(overPlan ? 402 : zerr.status).json({
          error: overPlan
            ? `Esse deploy descompactado passaria do limite de ${plan.storageMB} MB do plano ${plan.name}. Faça upgrade em /billing ou reduza o tamanho do site.`
            : zerr.message,
          code: zerr.code,
        });
      }
      console.error('[upload] falha ao extrair zip:', zerr.message);
      return res.status(500).json({ error: 'Falha ao extrair o ZIP.' });
    }
    {
      {
        // Se o zip veio com tudo dentro de uma única pasta (comum ao
        // compactar pelo Windows/Mac), "desembrulha" pra raiz do site
        function flattenIfWrapped(dir) {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          const hasIndexHere = entries.some(e => e.isFile() && e.name.toLowerCase() === 'index.html');
          if (hasIndexHere) return;
          
          const dirs = entries.filter(e => e.isDirectory());
          const files = entries.filter(e => e.isFile());
          
          if (dirs.length === 1 && files.length === 0) {
            const innerDir = path.join(dir, dirs[0].name);
            const innerEntries = fs.readdirSync(innerDir);
            innerEntries.forEach(name => {
              fs.renameSync(path.join(innerDir, name), path.join(dir, name));
            });
            fs.rmdirSync(innerDir);
            flattenIfWrapped(dir); // caso haja mais de um nível de pasta
          }
        }
        flattenIfWrapped(siteDir);

        // Vagalun Functions: zip com vagalun.toml = site + backend Lua. O backend (fn/) vai pro gateway
        // como pacote privado; fn/ e vagalun.toml saem da pasta pra NUNCA serem publicados como arquivo estático.
        let fnBundle = null;
        if (fs.existsSync(path.join(siteDir, 'vagalun.toml'))) {
          const packed = packFunctions(siteDir);
          if (!packed.ok) {
            fs.rmSync(siteDir, { recursive: true, force: true });
            fs.mkdirSync(siteDir, { recursive: true });
            fs.rmSync(req.file.path, { force: true });
            return res.status(400).json({ error: `vagalun.toml/fn inválido: ${packed.error}` });
          }
          fnBundle = packed;
          prepareStaticRoot(siteDir, packed.manifest);
        }

        // Otimiza toda mídia do site UMA VEZ aqui, antes de calcular
        // tamanho/publicar pros nós: vídeo ganha +faststart, áudio perde
        // capas/ID3 pesados, imagem vira WebP redimensionado sem EXIF.
        // Falhas individuais não derrubam o deploy (fica o arquivo original).
        try {
          const mediaStats = await optimizeMediaDir(siteDir);
          if (mediaStats.scanned > 0) {
            console.log(`[mediaOptimize] site ${req.params.siteId}: ${mediaStats.optimized}/${mediaStats.scanned} otimizados, ${mediaStats.failed} falharam`);
          }
        } catch (mediaErr) {
          console.error('[mediaOptimize] varredura falhou, seguindo com arquivos originais:', mediaErr.message);
        }

        // Calcular tamanho
        function getSize(dir) {
          let size = 0;
          const files = fs.readdirSync(dir);
          files.forEach(file => {
            const stat = fs.statSync(path.join(dir, file));
            size += stat.size;
            if (stat.isDirectory()) {
              size += getSize(path.join(dir, file));
            }
          });
          return size;
        }
        
        const bytes = getSize(siteDir);

        // Confere se o resultado extraído cabe no limite do plano.
        // Compara o total do usuário (outros sites + este, já atualizado) com o limite.
        const otherSitesBytes = [...sites.values()]
          .filter(s => s.userId === req.userId && s.siteId !== req.params.siteId)
          .reduce((sum, s) => sum + (s.storageUsed || 0), 0);

        if (otherSitesBytes + bytes + mediaBytesOf(site) > limitBytes) {
          // Estourou o plano: desfaz o deploy
          fs.rmSync(siteDir, { recursive: true, force: true });
          fs.mkdirSync(siteDir, { recursive: true });
          fs.rmSync(req.file.path, { force: true });
          site.storageUsed = oldSiteBytes;
          saveDB();
          return res.status(402).json({
            error: `Esse deploy usaria ${(bytes / 1024 / 1024).toFixed(2)} MB e passaria do limite de ${plan.storageMB} MB do plano ${plan.name}. Faça upgrade em /billing ou reduza o tamanho do site.`
          });
        }

        const hasIndex = fs.existsSync(path.join(siteDir, 'index.html'));

        // Limpar upload (o .zip enviado, não a pasta extraída ainda)
        fs.rmSync(req.file.path, { force: true });

        // Publicação nos nós é OBRIGATÓRIA agora. Se falhar, o deploy inteiro
        // falha — o disco local (siteDir) é só um estágio, não fica pra trás
        // como fallback. Isso evita ficar com um "site fantasma" que só
        // existe local e nunca foi de fato pra rede de nós.
        try {
          const result = await publishToGateway(req.params.siteId, siteDir);
          site.gatewayDomain = result.domain;
          site.storageUsed = bytes + mediaBytesOf(site);
          site.files = req.file.originalname;
          if (fnBundle) {
            const dep = await postAdmin(GATEWAY_URL, GATEWAY_ADMIN_TOKEN, '/admin/functions/deploy', {
              domain: result.domain, siteId: req.params.siteId, manifest: fnBundle.manifest, files: fnBundle.files,
            });
            site.functions = { version: dep.version, hash: dep.hash, routes: Object.entries(fnBundle.manifest.routes || {}).filter(([, t]) => t === 'fn').map(([p]) => p) };
          } else {
            delete site.functions;
          }
          saveDB();

          // Publicado nos nós com sucesso: a pasta local era só um estágio
          // pra extrair/otimizar/medir o zip antes de subir — pode apagar
          // agora. O Explorador daqui pra frente lê/escreve direto nos nós
          // via site.lastRoutes (ver seção EXPLORADOR DE ARQUIVOS abaixo),
          // nunca mais neste diretório.
          fs.rmSync(siteDir, { recursive: true, force: true });

          res.json({
            success: true,
            site,
            message: hasIndex
              ? 'Site publicado nos nós com sucesso'
              : 'Upload feito, mas não encontrei um index.html na raiz do ZIP — confira a estrutura do seu projeto.',
            hasIndex,
            storageUsed: `${(bytes / 1024 / 1024).toFixed(2)} MB`,
            gatewayDomain: result.domain
          });
        } catch (err) {
          // Publicação falhou: desfaz o deploy, mantém o estado anterior do site.
          fs.rmSync(siteDir, { recursive: true, force: true });
          fs.mkdirSync(siteDir, { recursive: true });
          site.storageUsed = oldSiteBytes;
          saveDB();
          console.error(`[gateway] falha ao publicar site ${req.params.siteId}:`, err.message);
          res.status(502).json({
            error: `Falha ao publicar nos nós: ${err.message}. O deploy foi cancelado — confira se o gateway (sever/gateway) e os nós/celulares estão no ar.`
          });
        }
      }
    }
      
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============ EXPLORADOR DE ARQUIVOS ============
//
// Sem disco local nenhum: o Explorador lê e escreve direto nos nós, usando
// site.lastRoutes (o manifesto da última publicação, [{path, fileId,
// contentType, size}]) como "árvore de arquivos" e o gateway (uploadSingleFileToNodes
// / fetchFileFromGateway / deleteFileRemote / publishSiteRoutes, ver acima)
// pra ler/gravar/apagar/republicar. hosting/sites/<id> não é mais tocado
// pelo Explorador — só o upload inicial do .zip (POST /api/sites/:id/upload)
// ainda usa uma pasta temporária pra extrair+otimizar antes de publicar.
//
// Convenção de path: relPath vem do cliente sem barra inicial (ex: '',
// 'img', 'img/logo.png' — mesmo formato de antes). Internamente vira
// routePath = '/' + relPath pra bater com site.lastRoutes. A rota alias '/'
// (equivalente a '/index.html') nunca aparece na listagem — publishSiteRoutes
// recria ela sozinha a cada publish.

function assertOwnsSite(req, res) {
  const site = sites.get(req.params.siteId);
  if (!site || site.userId !== req.userId) {
    res.status(404).json({ error: 'Site not found' });
    return null;
  }
  return site;
}

function toRoutePath(relPath) {
  const clean = String(relPath || '').split(path.sep).join('/').replace(/^\/+/, '').replace(/\/+$/, '');
  return '/' + clean;
}

function siteRoutes(site) {
  // Nunca expõe a rota alias '/' no Explorador — só '/index.html'.
  return (site.lastRoutes || []).filter((r) => r.path !== '/');
}

function findRoute(site, relPath) {
  const routePath = toRoutePath(relPath);
  return siteRoutes(site).find((r) => r.path === routePath) || null;
}

const EDITABLE_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.jsx', '.ts', '.tsx', '.json', '.md',
  '.txt', '.svg', '.xml', '.yml', '.yaml', '.env', '.csv'
]);

// Listar arquivos/pastas "virtuais" de um caminho, derivados de site.lastRoutes
app.get('/api/sites/:siteId/files', authenticate, (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const relPath = req.query.path || '';
    const routePrefix = relPath ? toRoutePath(relPath) : ''; // '' = raiz

    const entries = new Map();
    for (const r of siteRoutes(site)) {
      if (routePrefix && !(r.path === routePrefix || r.path.startsWith(routePrefix + '/'))) continue;
      const rest = (routePrefix ? r.path.slice(routePrefix.length) : r.path).replace(/^\//, '');
      if (!rest) continue; // é o próprio prefixo (não deveria ocorrer, path é sempre de arquivo)
      const [name, ...more] = rest.split('/');
      const childRoutePath = (routePrefix || '') + '/' + name;
      if (more.length > 0) {
        if (!entries.has(name)) entries.set(name, { name, type: 'folder', size: null, path: childRoutePath.slice(1) });
      } else {
        entries.set(name, { name, type: 'file', size: r.size ?? null, path: r.path.slice(1) });
      }
    }

    const list = [...entries.values()].sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'folder' ? -1 : 1)
    );
    res.json({ path: relPath, entries: list });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Ler o conteúdo de um arquivo de texto direto do gateway (GET /raw/:fileId)
app.get('/api/sites/:siteId/files/content', authenticate, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const relPath = req.query.path || '';
    const route = findRoute(site, relPath);
    if (!route) return res.status(404).json({ error: 'Arquivo não encontrado' });

    const ext = path.extname(route.path).toLowerCase();
    if (!EDITABLE_EXTENSIONS.has(ext)) {
      return res.status(415).json({ error: 'Esse tipo de arquivo não é editável como texto por aqui — baixe/reenvie via upload avulso.' });
    }
    if ((route.size || 0) > 2 * 1024 * 1024) {
      return res.status(413).json({ error: 'Arquivo grande demais pra editar no navegador (limite 2 MB).' });
    }

    const gwOpts = await resolveGatewayConfig();
    const buf = await fetchFileFromGateway(route.fileId, gwOpts);
    res.json({ path: relPath, content: buf.toString('utf8') });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Salvar conteúdo editado: sobe o novo conteúdo pros nós, atualiza a rota
// no manifesto (substitui o fileId antigo) e apaga o fileId antigo (órfão).
app.put('/api/sites/:siteId/files/content', authenticate, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const { path: relPath, content } = req.body;
    if (!relPath || typeof content !== 'string') {
      return res.status(400).json({ error: 'path e content são obrigatórios' });
    }
    const routePath = toRoutePath(relPath);
    const ext = path.extname(routePath).toLowerCase();
    if (!EDITABLE_EXTENSIONS.has(ext)) {
      return res.status(415).json({ error: 'Esse tipo de arquivo não é editável como texto por aqui.' });
    }

    const buf = Buffer.from(content, 'utf8');

    // Confere limite do plano antes de gravar (o arquivo pode ter crescido)
    const user = findUserById(req.userId);
    const plan = getPlan(user);
    const limitBytes = plan.storageMB * 1024 * 1024;
    const oldRoute = findRoute(site, relPath);
    const currentBytes = site.storageUsed || 0;
    const newBytes = currentBytes - (oldRoute?.size || 0) + buf.length;
    const otherSitesBytes = [...sites.values()]
      .filter(s => s.userId === req.userId && s.siteId !== req.params.siteId)
      .reduce((sum, s) => sum + (s.storageUsed || 0), 0);
    if (otherSitesBytes + newBytes > limitBytes) {
      return res.status(402).json({ error: `Essa edição passaria do limite de ${plan.storageMB} MB do plano ${plan.name}.` });
    }

    try {
      const newRoute = await uploadSingleFileToNodes(req.params.siteId, routePath, buf);
      const routes = siteRoutes(site).filter((r) => r.path !== routePath);
      routes.push(newRoute);
      const result = await publishSiteRoutes(site, routes);
      // Só apaga o fileId antigo dos nós DEPOIS do manifesto novo confirmado.
      if (oldRoute && oldRoute.fileId !== newRoute.fileId) await deleteFileRemote(oldRoute.fileId);
      res.json({ success: true, gatewayDomain: result.domain });
    } catch (err) {
      console.error(`[gateway] falha ao salvar/republicar ${routePath} do site ${req.params.siteId}:`, err.message);
      res.status(502).json({ error: `Falha ao publicar a edição nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Upload de um arquivo avulso (qualquer tipo) pra uma pasta do site — sobe
// direto pros nós a partir do arquivo temporário do multer (nunca grava em
// hosting/sites/<id>).
app.post('/api/sites/:siteId/files/upload', authenticate, limiters.upload, upload.single('file'), auditUpload('file'), async (req, res) => {
  let tempPath = req.file?.path;
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const user = findUserById(req.userId);
    const plan = getPlan(user);
    const limitBytes = plan.storageMB * 1024 * 1024;
    const otherSitesBytes = [...sites.values()]
      .filter(s => s.userId === req.userId && s.siteId !== req.params.siteId)
      .reduce((sum, s) => sum + (s.storageUsed || 0), 0);
    const oldRoute = findRoute(site, path.posix.join(req.body.path || '', req.file.originalname));
    const currentBytes = (site.storageUsed || 0) - (oldRoute?.size || 0);

    if (otherSitesBytes + currentBytes + req.file.size > limitBytes) {
      fs.rmSync(req.file.path, { force: true });
      return res.status(402).json({
        error: `Esse arquivo passaria do limite de ${plan.storageMB} MB do plano ${plan.name}. Faça upgrade em /billing.`
      });
    }

    // Otimização roda no arquivo temporário, antes de subir pros nós: vídeo
    // ganha +faststart, áudio perde capas/ID3 pesados, imagem vira WebP
    // redimensionado sem EXIF. Falha aqui não derruba o upload (usa o original).
    const optResult = await optimizeMediaFile(req.file.path, req.file.originalname);
    const finalTempPath = optResult?.newPath || req.file.path;
    tempPath = finalTempPath;
    const finalName = optResult?.newPath ? path.basename(optResult.newPath) : req.file.originalname;
    const relPath = path.posix.join(req.body.path || '', finalName);
    const buf = fs.readFileSync(finalTempPath);

    try {
      const newRoute = await uploadSingleFileToNodes(req.params.siteId, toRoutePath(relPath), buf);
      const routes = siteRoutes(site).filter((r) => r.path !== newRoute.path);
      routes.push(newRoute);
      await publishSiteRoutes(site, routes);
      if (oldRoute && oldRoute.fileId !== newRoute.fileId) await deleteFileRemote(oldRoute.fileId);

      res.json({
        success: true,
        fileName: finalName,
        optimized: !!optResult?.processed,
        optimizeMethod: optResult?.method || null,
      });
    } catch (err) {
      console.error(`[gateway] falha ao publicar upload avulso do site ${req.params.siteId}:`, err.message);
      return res.status(502).json({ error: `Falha ao publicar o arquivo nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  } finally {
    if (tempPath && fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
  }
});

// Descompactar um .zip: lê do temp do multer em memória (safeZip.openSafeZip),
// sobe cada entrada direto pros nós — nunca grava a árvore extraída em disco.
app.post('/api/sites/:siteId/files/extract', authenticate, limiters.upload, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const { path: relPath } = req.body;
    const zipRoute = findRoute(site, relPath);
    if (!zipRoute || !zipRoute.path.toLowerCase().endsWith('.zip')) {
      return res.status(400).json({ error: 'Arquivo .zip não encontrado' });
    }
    const destFolder = path.posix.dirname(relPath || '');

    const gwOpts = await resolveGatewayConfig();
    const zipBuf = await fetchFileFromGateway(zipRoute.fileId, gwOpts);
    const user = findUserById(req.userId);
    const plan = getPlan(user);
    const limitBytes = plan.storageMB * 1024 * 1024;
    const otherSitesBytes = [...sites.values()]
      .filter(s => s.userId === req.userId && s.siteId !== req.params.siteId)
      .reduce((sum, s) => sum + (s.storageUsed || 0), 0);
    const budgetBytes = Math.max(0, limitBytes - otherSitesBytes - (site.storageUsed || 0));

    // Valida tudo (caminhos, symlink, zip bomb, limites) antes de subir qualquer arquivo pros nós.
    let zip;
    try {
      zip = await openSafeZip({ buffer: zipBuf }, { maxTotalBytes: Math.min(budgetBytes, ZIP_MAX_UNCOMPRESSED_BYTES) });
    } catch (zerr) {
      if (!(zerr instanceof ZipSafetyError)) throw zerr;
      const overPlan = zerr.code === 'TOTAL_TOO_BIG' && budgetBytes < ZIP_MAX_UNCOMPRESSED_BYTES;
      return res.status(overPlan ? 402 : zerr.status).json({
        error: overPlan ? `Descompactar esse zip passaria do limite de ${plan.storageMB} MB do plano ${plan.name}.` : zerr.message,
        code: zerr.code,
      });
    }
    const fileEntries = zip.entries;
    if (fileEntries.length === 0) return res.status(400).json({ error: 'Zip vazio ou sem arquivos' });

    const targets = await resolvePublishTargets(gwOpts);
    const newRoutes = [];
    try {
      for (const entry of fileEntries) {
        let buf = await entry.readBuffer(); // conta os bytes reais; aborta se passar do declarado/limite
        // vídeo de dentro do zip também precisa virar MP4 fragmentado (só vídeo:
        // imagem/áudio ficam intactos pra não quebrar referências no HTML do site)
        buf = await optimizeVideoBuffer(buf, entry.path);
        const entryRelPath = destFolder && destFolder !== '.' ? path.posix.join(destFolder, entry.path) : '/' + entry.path;
        const routePath = toRoutePath(entryRelPath);
        const route = await uploadFileToGateway(buf, routePath, siteDomain(req.params.siteId), targets, gwOpts);
        newRoutes.push(route);
      }
    } finally {
      if (targets.relayClient) targets.relayClient.close();
    }

    const byPath = new Map(newRoutes.map((r) => [r.path, r]));
    const routes = siteRoutes(site).filter((r) => !byPath.has(r.path));
    routes.push(...newRoutes);
    try {
      const result = await publishSiteRoutes(site, routes);
      res.json({ success: true, extracted: newRoutes.length, gatewayDomain: result.domain });
    } catch (err) {
      console.error(`[gateway] falha ao republicar site ${req.params.siteId} após extrair zip:`, err.message);
      res.status(502).json({ error: `Falha ao publicar os arquivos extraídos nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(error instanceof ZipSafetyError ? error.status : 400).json({ error: error.message });
  }
});

// "Criar pasta" — não existe pasta de verdade no manifesto (só paths de
// arquivo). Sobe um marcador .keep vazio, o suficiente pra pasta aparecer
// na listagem até o usuário colocar um arquivo real nela.
app.post('/api/sites/:siteId/files/mkdir', authenticate, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const { path: relPath, name } = req.body;
    if (!name || /[\\/]/.test(name)) return res.status(400).json({ error: 'Nome de pasta inválido' });

    const keepRoutePath = toRoutePath(path.posix.join(relPath || '', name, '.keep'));
    try {
      const newRoute = await uploadSingleFileToNodes(req.params.siteId, keepRoutePath, Buffer.alloc(0));
      const routes = siteRoutes(site).filter((r) => r.path !== keepRoutePath);
      routes.push(newRoute);
      await publishSiteRoutes(site, routes);
      res.json({ success: true });
    } catch (err) {
      console.error(`[gateway] falha ao criar pasta no site ${req.params.siteId}:`, err.message);
      res.status(502).json({ error: `Falha ao publicar nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Mover / renomear arquivo ou pasta — reaproveita o(s) mesmo(s) fileId(s),
// só troca o path no manifesto (nenhum reencode/reupload de shard).
app.post('/api/sites/:siteId/files/move', authenticate, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const { from, to } = req.body;
    const fromRoutePath = toRoutePath(from);
    const toRoutePathVal = toRoutePath(to);

    const all = siteRoutes(site);
    // Arquivo único, ou pasta inteira (qualquer rota sob fromRoutePath/*)
    const matching = all.filter((r) => r.path === fromRoutePath || r.path.startsWith(fromRoutePath + '/'));
    if (matching.length === 0) return res.status(404).json({ error: 'Arquivo não encontrado' });

    const renamed = matching.map((r) => {
      const newPath = r.path === fromRoutePath ? toRoutePathVal : toRoutePathVal + r.path.slice(fromRoutePath.length);
      return { ...r, path: newPath };
    });
    const matchingPaths = new Set(matching.map((r) => r.path));
    const routes = all.filter((r) => !matchingPaths.has(r.path)).concat(renamed);

    try {
      const result = await publishSiteRoutes(site, routes);
      res.json({ success: true, gatewayDomain: result.domain });
    } catch (err) {
      console.error(`[gateway] falha ao republicar site ${req.params.siteId} após mover/renomear:`, err.message);
      res.status(502).json({ error: `Falha ao publicar nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Apagar arquivo ou pasta: tira a(s) rota(s) do manifesto novo, publica, e
// só DEPOIS apaga de vez o(s) fileId(s) dos nós (best-effort).
app.delete('/api/sites/:siteId/files', authenticate, async (req, res) => {
  try {
    const site = assertOwnsSite(req, res);
    if (!site) return;

    const relPath = req.query.path || '';
    if (!relPath) return res.status(400).json({ error: 'Caminho obrigatório' });
    const routePath = toRoutePath(relPath);

    const all = siteRoutes(site);
    const matching = all.filter((r) => r.path === routePath || r.path.startsWith(routePath + '/'));
    if (matching.length === 0) return res.status(404).json({ error: 'Arquivo não encontrado' });

    const matchingPaths = new Set(matching.map((r) => r.path));
    const routes = all.filter((r) => !matchingPaths.has(r.path));

    try {
      const result = await publishSiteRoutes(site, routes);
      await Promise.all(matching.map((r) => deleteFileRemote(r.fileId)));
      res.json({ success: true, gatewayDomain: result.domain });
    } catch (err) {
      console.error(`[gateway] falha ao republicar site ${req.params.siteId} após apagar:`, err.message);
      res.status(502).json({ error: `Falha ao publicar nos nós: ${err.message}` });
    }
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============ BILLING ROUTES ============

// ============ DOMÍNIO PRÓPRIO (DNS) ============
// O usuário aponta o domínio dele (CNAME, ou A pro IP da VPS) pra essa
// plataforma; aqui só devolvemos as instruções + um check simples via DNS
// pra confirmar que já propagou, antes de ativar site.domain de fato.
import dns from 'node:dns';
const dnsResolveCname = (h) => new Promise((res) => dns.resolveCname(h, (e, a) => res(e ? [] : a)));
const dnsResolveTxt = (h) => new Promise((res) => dns.resolveTxt(h, (e, a) => res(e ? [] : a.flat())));

app.get('/api/sites/:siteId/dns', authenticate, (req, res) => {
  const site = sites.get(req.params.siteId);
  if (!site || site.userId !== req.userId) return res.status(404).json({ error: 'Site not found' });

  const targetHost = `${site.siteId}.${PUBLIC_BASE_DOMAIN}`;
  const verificationToken = `vagalun-verify=${site.siteId}`;

  res.json({
    // Domínio raiz (ex: meusite.com): registro A apontando pro IP da VPS.
    // Subdomínio (ex: www.meusite.com): CNAME apontando pra targetHost.
    aRecord: { type: 'A', host: '@', value: process.env.HOSTING_SERVER_IP || '<IP_DA_VPS>' },
    cnameRecord: { type: 'CNAME', host: 'www', value: targetHost },
    verificationTxt: { type: 'TXT', host: '@', value: verificationToken },
    instructions:
      'No painel do seu provedor de domínio: crie o registro A do tipo acima apontando pro IP da VPS ' +
      '(ou CNAME se for subdomínio), e o TXT de verificação. A propagação pode levar de minutos a algumas horas.'
  });
});

app.post('/api/sites/:siteId/domain', authenticate, async (req, res) => {
  const site = sites.get(req.params.siteId);
  if (!site || site.userId !== req.userId) return res.status(404).json({ error: 'Site not found' });

  const { domain } = req.body;
  if (!domain || typeof domain !== 'string') return res.status(400).json({ error: 'Informe o domínio' });
  const parsed = parseDomainInput(domain);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (domainTaken(parsed.domain, site.siteId)) {
    return res.status(409).json({ error: `O endereço ${parsed.domain} já está em uso. Escolha outro.` });
  }
  if (parsed.kind === 'sub') {
    // subdomínio da própria plataforma (pato.vagalun.shop): a zona é nossa, não precisa de verificação de DNS
    site.domain = parsed.domain;
    site.url = `https://${parsed.domain}`;
    saveDB();
    return res.json({ success: true, site });
  }
  const clean = parsed.domain;

  const verificationToken = `vagalun-verify=${site.siteId}`;
  const [txts, cnames] = await Promise.all([dnsResolveTxt(clean), dnsResolveCname(clean)]);
  const targetHost = `${site.siteId}.${PUBLIC_BASE_DOMAIN}`;
  const txtOk = txts.some((t) => t.includes(verificationToken));
  const cnameOk = cnames.some((c) => c.toLowerCase().replace(/\.$/, '') === targetHost.toLowerCase());

  if (!txtOk && !cnameOk) {
    return res.status(409).json({
      error: 'DNS ainda não confere. Confira o registro TXT de verificação (ou o CNAME) e tente de novo — propagação pode demorar.',
      verificationTxt: verificationToken
    });
  }

  if (domainTaken(clean, site.siteId)) { // o DNS demorou: confere de novo antes de gravar
    return res.status(409).json({ error: `O endereço ${clean} já está em uso. Escolha outro.` });
  }
  site.domain = clean;
  site.url = `https://${clean}`;
  saveDB();
  res.json({ success: true, site });
});

// Painel: "esse nome está livre?" (GET /api/domains/check?name=pato[&siteId=<do próprio site>])
app.get('/api/domains/check', authenticate, (req, res) => {
  const own = sites.get(String(req.query.siteId || ''));
  const except = own && own.userId === req.userId ? own.siteId : null;
  const r = resolveSiteDomain(req.query.name, except);
  if (r.error) return res.json({ available: false, reason: r.error });
  res.json({ available: true, domain: r.domain, needsDns: r.kind === 'custom' });
});

// ============ ANÚNCIOS (o dono do site configura a própria tag VAST) ============
// Config fica salva no site (site.adsConfig) e é lida pelo publish.cjs na hora
// de gerar o HTML de cada vídeo publicado, virando options.ads do VagalunPlayer.
app.get('/api/sites/:siteId/ads', authenticate, (req, res) => {
  const site = sites.get(req.params.siteId);
  if (!site || site.userId !== req.userId) return res.status(404).json({ error: 'Site not found' });
  res.json({ adsConfig: site.adsConfig || null });
});

app.post('/api/sites/:siteId/ads', authenticate, (req, res) => {
  const site = sites.get(req.params.siteId);
  if (!site || site.userId !== req.userId) return res.status(404).json({ error: 'Site not found' });

  const { enabled, vastUrl, preroll, midroll, midrollInterval, banner } = req.body || {};

  if (enabled && (!vastUrl || typeof vastUrl !== 'string' || !/^https?:\/\//i.test(vastUrl.trim()))) {
    return res.status(400).json({ error: 'Informe uma tag VAST válida (URL http/https) pra ativar o anúncio.' });
  }

  site.adsConfig = enabled
    ? {
        enabled: true,
        vastUrl: vastUrl.trim(),
        preroll: preroll !== false,
        midroll: !!midroll,
        midrollInterval: Number.isFinite(midrollInterval) && midrollInterval > 0 ? midrollInterval : 300,
        banner: !!banner
      }
    : { enabled: false };

  saveDB();
  // O anúncio é gravado no HTML na hora de PUBLICAR (injectP2pPlayer): site já no ar só passa a exibir depois de um novo deploy.
  res.json({ success: true, adsConfig: site.adsConfig, needsRepublish: !!(site.adsConfig?.enabled && site.gatewayDomain) });
});

import { Keypair } from '@solana/web3.js';

app.get('/api/billing/plans', async (req, res) => {
  let solUsd = null;
  try { solUsd = await solFeed.getSolUsd(); } catch { /* só informativo: o painel mostra o SOL exato ao gerar o QR */ }
  res.json({ plans: PLANS, currency: 'USD', solUsd });
});

// Troca de plano usando o SALDO em USD (cobrança diária = preço/30). Não deixa entrar num plano
// menor que o uso atual (sites e armazenamento).
app.post('/api/billing/plan', authenticate, limiters.billing, (req, res) => {
  const key = String(req.body?.plan || '');
  const plan = PLANS[key];
  if (!plan) return res.status(400).json({ error: 'Plano inválido' });
  const mine = [...sites.values()].filter((x) => x.userId === req.userId);
  const usedBytes = mine.reduce((n, x) => n + (x.storageUsed || 0), 0);
  if (mine.length > plan.maxSites) {
    return res.status(409).json({ error: `Você tem ${mine.length} site(s); o plano ${plan.name} permite ${plan.maxSites}. Apague sites antes de mudar.` });
  }
  if (usedBytes > plan.storageMB * 1024 * 1024) {
    return res.status(409).json({ error: `Seu armazenamento atual passa do limite de ${plan.storageMB} MB do plano ${plan.name}.` });
  }
  const r = store.changePlan(req.userId, key);
  if (!r.ok && r.reason === 'INSUFFICIENT_BALANCE') {
    return res.status(402).json({ error: `Saldo insuficiente: o plano ${plan.name} custa US$ ${plan.priceUsd}/mês (US$ ${r.neededUsd.toFixed(4)}/dia). Recarregue primeiro.` });
  }
  if (!r.ok) return res.status(400).json({ error: 'Não foi possível trocar de plano.' });
  res.json({ success: true, plan: r.plan, balance: findUserById(req.userId)?.balance || 0 });
});

// Consumo diário do usuário: histórico de débito (tabela billing_history) +
// quanto falta pro saldo zerar no ritmo atual, pra tela de consumo do painel.
// Overview mínimo — vídeos/minutos ainda não são rastreados (upload de
// vídeo estático ainda não foi implementado), mas o saldo já é real.
app.get('/api/overview', authenticate, async (req, res) => {
  const user = findUserById(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const myVideos = [...videos.values()].filter((v) => v.userId === user.userId);
  const minutesDeliveredTotal = myVideos.reduce((sum, v) => sum + (v.minutesDelivered || 0), 0);
  // Celulares online agora (signaling, sem nós de infra). null = signaling não configurado/fora do ar.
  let nodesOnline = null;
  if (GATEWAY_RELAY_URL) {
    try { nodesOnline = (await getOnlineRelayNodeIds()).length; } catch { nodesOnline = null; }
  }
  res.json({
    videosCount: myVideos.length,
    minutesDeliveredTotal: Math.round(minutesDeliveredTotal),
    balance: user.balance || 0,
    nodesOnline,
  });
});

app.get('/api/videos', authenticate, (req, res) => {
  const myVideos = [...videos.values()]
    .filter((v) => v.userId === req.userId)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((v) => ({
      fileId: v.fileId,
      fileName: v.fileName,
      sizeBytes: v.sizeBytes,
      durationSeconds: v.durationSeconds,
      minutesDelivered: v.minutesDelivered || 0,
      playUrl: `/videos/${encodeURIComponent(v.fileId)}/raw`,
    }));
  res.json({ videos: myVideos });
});

// "Pasta" virtual só pra dar um domínio estável no gateway pros vídeos
// avulsos do usuário (eles não pertencem a nenhum site/zip publicado).
function videosSiteId(userId) {
  return `vid-${userId}`;
}

app.post('/api/videos/upload', authenticate, limiters.upload, upload.array('video'), auditUpload('video'), async (req, res) => {
  const user = findUserById(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  let durations = [];
  try { durations = JSON.parse(req.body.durationsSeconds || '[]'); } catch (e) { /* segue sem duração */ }

  const results = [];
  for (let i = 0; i < (req.files || []).length; i++) {
    const file = req.files[i];
    const durationSeconds = durations[i] || null;
    let optimizedPath = null; // só preenchido se o otimizador gerar OUTRO arquivo (ex.: imagem -> .webp)
    try {
      // IMPORTANTE: remux pra MP4 FRAGMENTADO (frag_keyframe+empty_moov+global_sidx)
      // ANTES de subir pros nós. Sem isso o player P2P não consegue usar MSE
      // (moov sem mvex) e cai no modo "baixa o arquivo inteiro (Blob)".
      // Foi essa chamada que sumiu desta rota e fez o vídeo parar de tocar progressivo.
      const optResult = await optimizeMediaFile(file.path, file.originalname);
      if (optResult?.error) {
        console.error(`[videos] NÃO foi possível otimizar ${file.originalname} (sobe sem fragmentar): ${optResult.error}`);
      } else if (optResult?.processed) {
        console.log(`[videos] ${file.originalname}: ${optResult.method}`);
      }
      optimizedPath = optResult?.newPath || null;
      const finalPath = optimizedPath || file.path;
      const finalName = optimizedPath ? path.basename(optimizedPath) : file.originalname;

      const buffer = fs.readFileSync(finalPath);
      const relPath = `/${Date.now()}-${uuidv4().slice(0, 8)}-${finalName}`;
      const route = await uploadSingleFileToNodes(videosSiteId(user.userId), relPath, buffer);
      const record = {
        fileId: route.fileId,
        userId: user.userId,
        fileName: finalName,
        sizeBytes: route.size || buffer.length,
        contentType: route.contentType || file.mimetype,
        durationSeconds,
        minutesDelivered: 0,
        gatewayPath: route.path,
        gatewayDomain: siteDomain(videosSiteId(user.userId)),
        createdAt: Date.now(),
      };
      videos.set(record.fileId, record);
      results.push({
        ok: true,
        fileName: finalName,
        fileId: record.fileId,
        optimized: !!optResult?.processed,
        optimizeMethod: optResult?.method || null,
        optimizeError: optResult?.error || null, // painel pode avisar "vídeo subiu sem fragmentar"
      });
    } catch (e) {
      results.push({ ok: false, fileName: file.originalname, error: e.message });
    } finally {
      fs.unlink(file.path, () => {}); // limpa o temporário do multer, suba ou falhe
      if (optimizedPath) fs.unlink(optimizedPath, () => {});
    }
  }
  saveDB();
  res.json({ results });
});

app.delete('/api/videos/:fileId', authenticate, async (req, res) => {
  const record = videos.get(req.params.fileId);
  if (!record || record.userId !== req.userId) {
    return res.status(404).json({ error: 'Vídeo não encontrado' });
  }
  try {
    await deleteFileRemote(record.fileId);
  } catch (e) {
    // best-effort — mesmo se falhar em apagar dos nós, tira da listagem
    console.error('falha ao apagar vídeo remoto:', e.message);
  }
  videos.delete(req.params.fileId);
  saveDB();
  res.json({ ok: true });
});

// Link estável que o painel mostra/copia — resolve pra URL real do gateway
// no momento do clique (evita guardar/expor a URL do gateway direto).
app.get('/videos/:fileId/raw', (req, res) => {
  const record = videos.get(req.params.fileId);
  if (!record) return res.status(404).send('Vídeo não encontrado');
  res.redirect(302, `https://${record.gatewayDomain}${record.gatewayPath}`);
});

app.get('/api/billing/history', authenticate, (req, res) => {
  const user = findUserById(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const days = Math.min(Number(req.query.days) || 30, BILLING_HISTORY_MAX_DAYS);
  const history = store.getBillingHistory(user.userId, days);

  const plan = getPlan(user);
  const perDay = planPriceUsdPerDay(user.plan);
  const publishedSites = [...sites.values()].filter(
    (s) => s.userId === user.userId && s.status !== 'frozen' && s.gatewayDomain
  );
  const costToday = perDay * publishedSites.length;
  const daysUntilEmpty = costToday > 0
    ? Math.floor((user.balance || 0) / costToday)
    : null; // free ou sem custo diário: saldo nunca esvazia por isso

  res.json({
    plan: user.plan || 'free',
    planName: plan.name,
    balance: user.balance || 0,
    costPerDayUsd: +costToday.toFixed(9),
    publishedSites: publishedSites.length,
    daysUntilEmpty, // null = sem custo diário (free); número = estimativa no ritmo de hoje
    history: history.map((h) => ({
      ...h,
      method: h.method || 'saldo',
      desc: h.desc || `plano ${h.plan || 'free'} · ${h.sitesCount ?? 0} site(s)`,
      value: h.value || `-${Number(h.costUsd || 0).toFixed(4)}`,
    })), // [{date, plan, sitesCount, costUsd, balanceAfter, status, method, desc, value}]
  });
});

// Saldo isolado (o painel chama essa rota separada da /history).
app.get('/api/billing/balance', authenticate, (req, res) => {
  const user = findUserById(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ balance: user.balance || 0 });
});

// Endereço do treasury do contrato (mesmo do README / on-chain addresses).
// Todo pagamento de upgrade de plano vai direto pra essa wallet.
const SOLANA_TREASURY_WALLET = process.env.SOLANA_TREASURY_WALLET
  || 'DDE7RZCCbipWuBGwZLYszBQuMxvDSEF59225YoFzkFba';
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';

// Informa pro painel quais métodos de pagamento estão de fato configurados
// no backend, pra não mostrar o botão de um método que vai falhar ao clicar.
app.get('/api/billing/methods', authenticate, (req, res) => {
  res.json({
    stripe: !!process.env.STRIPE_SECRET_KEY,
    solana: !!SOLANA_TREASURY_WALLET,
  });
});
// Checagem sob demanda (botão "já paguei"). A varredura dos pendentes roda no worker; as duas são
// seguras juntas porque a confirmação é uma transação atômica (store.completeSolanaPayment).
const solana = createSolanaVerifier({ store, rpcUrl: SOLANA_RPC_URL });

// Cria um pedido de pagamento em SOL para `amountUsd` (cotação travada no pedido).
async function createSolanaOrder({ userId, amountUsd, plan, memo }) {
  const solUsd = await solFeed.getSolUsd();
  const solanaAmount = usdToSol(amountUsd, solUsd);
  const paymentId = uuidv4();
  // Reference do Solana Pay: chave pública de verdade (conta read-only na transação); é por ela que
  // achamos a tx on-chain depois. A chave privada é descartada.
  const reference = Keypair.generate().publicKey.toBase58();
  const solanaPayUri = `solana:${SOLANA_TREASURY_WALLET}?amount=${solanaAmount}&reference=${reference}` +
    `&label=Hospedagem&message=${encodeURIComponent(memo)}`;
  const qrCodeImage = await QRCode.toDataURL(solanaPayUri, { width: 300, margin: 1 });
  store.createPayment({
    id: paymentId, userId, method: 'solana',
    amountUsd,            // o que será creditado no saldo (USD)
    solUsdRate: solUsd,   // cotação travada neste pedido
    solanaAmount,         // o que a pessoa paga (SOL)
    plan: plan || null,   // se vier, ativa o plano junto com o crédito
    reference, recipient: SOLANA_TREASURY_WALLET, status: 'pending', createdAt: new Date(), signature: null,
  });
  return { paymentId, amountUsd, solanaAmount, solUsdRate: solUsd, recipientWallet: SOLANA_TREASURY_WALLET, reference, qrCodeImage,
    message: 'Escaneie no Phantom, Solflare ou outra wallet Solana' };
}

// Comprar um plano pagando em SOL: paga o preço mensal (USD) em SOL; credita US$ no saldo e ativa o plano.
app.post('/api/billing/solana', authenticate, limiters.billing, async (req, res) => {
  try {
    const plan = String(req.body?.plan || '');
    if (!PLANS[plan]) return res.status(400).json({ error: 'Plano inválido' });
    if (plan === 'free') return res.status(400).json({ error: 'O plano Free não requer pagamento.' });
    res.json(await createSolanaOrder({ userId: req.userId, amountUsd: PLANS[plan].priceUsd, plan, memo: `Plano ${plan}` }));
  } catch (error) {
    if (priceError(res, error)) return;
    console.error('❌ Erro no pagamento Solana:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/billing/stripe/checkout', authenticate, limiters.billing, async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) {
    return res.status(400).json({ error: 'Stripe não configurado neste ambiente.' });
  }
  try {
    const v = validRechargeUsd(req.body?.amountUsd);
    if (v.error) return res.status(400).json({ error: v.error });
    const amountUsd = v.value;
    const { default: Stripe } = await import('stripe');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: { name: 'Recarga de saldo — vagalun' },
          unit_amount: Math.round(amountUsd * 100),
        },
        quantity: 1,
      }],
      success_url: req.body?.successUrl || `${req.protocol}://${req.get('host')}/app/billing?billing=success`,
      cancel_url: req.body?.cancelUrl || `${req.protocol}://${req.get('host')}/app/billing?billing=cancel`,
      metadata: { userId: req.userId, amountUsd: String(amountUsd) },
    });
    res.json({ checkoutUrl: session.url });
  } catch (error) {
    console.error('❌ Erro ao criar checkout Stripe:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Recarga em SOL: a pessoa escolhe o valor em USD; o saldo creditado é esse USD.
app.post('/api/billing/solana/recharge', authenticate, limiters.billing, async (req, res) => {
  try {
    const v = validRechargeUsd(req.body?.amountUsd);
    if (v.error) return res.status(400).json({ error: v.error });
    res.json(await createSolanaOrder({ userId: req.userId, amountUsd: v.value, plan: null, memo: 'Recarga de saldo' }));
  } catch (error) {
    if (priceError(res, error)) return;
    console.error('❌ Erro na recarga Solana:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/billing/solana/:paymentId', authenticate, limiters.billingPoll, async (req, res) => {
  try {
    const payment = store.getPayment(req.params.paymentId);
    if (!payment || payment.userId !== req.userId) {
      return res.status(404).json({ error: 'Pagamento não encontrado' });
    }
    const result = await solana.checkAndConfirm(payment);
    res.json(result);
  } catch (error) {
    console.error('❌ Erro ao verificar pagamento Solana:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============ STORAGE & TRAFFIC MONITORING ============
app.get('/api/usage', authenticate, (req, res) => {
  const user = findUserById(req.userId);
  const userSites = [...sites.values()].filter(s => s.userId === req.userId);

  const totalStorage = userSites.reduce((sum, s) => sum + s.storageUsed, 0);
  const totalTraffic = userSites.reduce((sum, s) => sum + (s.trafficUsed || 0), 0);

  const plan = getPlan(user);
  const storageLimitBytes = plan.storageMB * 1024 * 1024;
  const trafficLimitBytes = plan.trafficMB * 1024 * 1024;

  res.json({
    plan: user?.plan || 'free',
    planName: plan.name,
    sites: { used: userSites.length, limit: plan.maxSites },
    storage: {
      used: (totalStorage / 1024 / 1024).toFixed(2),
      limit: plan.storageMB,
      unit: 'MB'
    },
    traffic: {
      used: (totalTraffic / 1024 / 1024).toFixed(2),
      limit: plan.trafficMB,
      unit: 'MB'
    },
    balance: user?.balance || 0,
    status: (totalStorage > storageLimitBytes || totalTraffic > trafficLimitBytes) ? 'limited' : 'ok'
  });
});

// ============ SERVE STATIC SITES (sempre via gateway/rede de nós) ============

// Função auxiliar: busca o arquivo do site NO GATEWAY (nunca mais no disco
// local). Faz proxy pra http://GATEWAY_URL/<path>, mandando o Host certo
// (<siteId>.<GATEWAY_BASE_DOMAIN>) pra o gateway resolver o site publicado
// via registry.resolveSite — a mesma lógica que ele já usa pra domínio real.
// Faz a requisição pro gateway usando http.request (não fetch) porque o
// fetch nunca deixa sobrescrever o header Host — ele sempre usa o host real
// da URL. Sem isso, o gateway nunca recebia o Host certo pra resolver qual
// site servir (caía sempre na resposta genérica "Gateway online").
function fetchFromGatewayWithHost(gatewayUrl, hostHeader, upstreamPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(gatewayUrl);
    const reqOpts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: upstreamPath,
      method: 'GET',
      headers: { Host: hostHeader, ...extraHeaders },
    };
    const lib = u.protocol === 'https:' ? require('node:https') : http;
    const req = lib.request(reqOpts, (upstreamRes) => {
      const chunks = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        resolve({
          statusCode: upstreamRes.statusCode,
          headers: upstreamRes.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function sendSiteFile(req, res, siteId, relativePath) {
  const site = sites.get(siteId);

  if (!site) {
    return res.status(404).json({ error: 'Site não encontrado' });
  }

  if (!site.gatewayDomain) {
    // Site existe no banco mas nunca foi publicado com sucesso nos nós
    // (ex: upload falhou, ou é um site recém-criado sem deploy ainda).
    return res.status(404).send('Site ainda não publicado. Faça o upload/deploy primeiro.');
  }

  if (site.status === 'frozen') {
    // Saldo insuficiente pra cobrir o dia — pausa a exibição sem apagar
    // nada (os shards continuam publicados nos nós). Some de vez só depois
    // de FROZEN_DELETE_AFTER_DAYS sem saldo (ver billing.js / worker.js).
    return res.status(402).send(
      'Este site está temporariamente pausado por falta de saldo. ' +
      'O dono precisa recarregar o saldo em SOL para reativar.'
    );
  }

  if (!GATEWAY_URL) {
    return res.status(503).send('GATEWAY_URL não configurado no servidor — não há mais fallback local.');
  }

  const owner = findUserById(site.userId);
  const plan = getPlan(owner);
  const trafficLimitBytes = plan.trafficMB * 1024 * 1024;

  if ((site.trafficUsed || 0) >= trafficLimitBytes) {
    return res.status(402).send('Limite de tráfego do plano atingido. O dono do site precisa fazer upgrade.');
  }

  const upstreamPath = (!relativePath || relativePath === '/') ? '/' : `/${relativePath}`.replace(/\/{2,}/g, '/');

  try {
    const upstream = await fetchFromGatewayWithHost(
      GATEWAY_URL,
      site.gatewayDomain,
      upstreamPath,
      req.headers.range ? { Range: req.headers.range } : {}
    );

    if (upstream.statusCode === 404) {
      return res.status(404).send('Arquivo não encontrado nos nós.');
    }
    if (upstream.statusCode >= 400 && upstream.statusCode !== 404) {
      return res.status(502).send(`Gateway respondeu ${upstream.statusCode} ao buscar o arquivo nos nós.`);
    }

    res.status(upstream.statusCode);
    if (upstream.headers['content-type']) res.setHeader('Content-Type', upstream.headers['content-type']);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    res.setHeader('Accept-Ranges', 'bytes');

    res.send(upstream.body);

    site.trafficUsed = (site.trafficUsed || 0) + upstream.body.length;
    saveDB();
  } catch (err) {
    console.error(`[gateway] falha ao buscar ${GATEWAY_URL}${upstreamPath} (Host: ${site.gatewayDomain}):`, err.message);
    res.status(502).send('Falha ao buscar o arquivo nos nós — gateway ou nós podem estar fora do ar.');
  }
} // Fim da função sendSiteFile

// ============ HEALTH CHECK ============
app.get('/health', (req, res) => {
  try {
    store.db.prepare('SELECT 1').get();
    // lastBillingPeriod parado há mais de 1 dia = o worker de cobrança não está rodando.
    const last = store.db.prepare('SELECT MAX(period) AS p FROM billing_history').get().p;
    // lastBackupAt: o worker grava a cada backup off-site bem-sucedido (null = nunca ou backup não configurado). Só informativo:
    // backup falhando NÃO derruba o /health (senão o orquestrador reiniciaria o servidor sem adiantar nada).
    const bk = store.getJobState('backup');
    res.json({ status: 'ok', uptime: process.uptime(), db: 'sqlite', lastBillingPeriod: last || null, lastBackupAt: bk?.last_ok_at ? new Date(bk.last_ok_at).toISOString() : null });
  } catch (e) {
    res.status(503).json({ status: 'degraded', db: 'error' });
  }
});
// (antes ficava DEPOIS das rotas /:siteId e nunca era alcançada: o catch-all respondia "Site não encontrado")

// 1. Rota para a raiz do site (ex: http://localhost:3000/00720fdb-750d-420a-a014-51322cbbb021)
app.get('/:siteId', async (req, res) => {
  await sendSiteFile(req, res, req.params.siteId, '/');
});

// 2. Rota para subpastas/arquivos (ex: http://localhost:3000/00720fdb-750d-420a-a014-51322cbbb021/index.html)
app.get('/:siteId/*', async (req, res) => {
  // Pega o caminho após a barra no Express 4 (req.params[0]) ou Express 5 (req.params.splat)
  const relativePath = req.params[0] || (Array.isArray(req.params.splat) ? req.params.splat.join('/') : req.params.splat);
  await sendSiteFile(req, res, req.params.siteId, relativePath);
});
const PORT = process.env.PORT || 3000;
checkFfmpeg(); // avisa no log se faltar ffmpeg (senão o vídeo sobe sem fragmentar em silêncio)
app.use(errorLogger());                       // handler final: loga o erro com reqId e responde JSON (sem vazar stack)
const server = app.listen(PORT, () => {
  logger.info('Hosting Platform Server no ar', { port: Number(PORT), env: process.env.NODE_ENV || 'development', sessionSecureFlag: COOKIE_SECURE, solanaNetwork: process.env.SOLANA_NETWORK || 'devnet' });
});

// Encerramento limpo: grava o que estiver pendente (ex.: contadores de tráfego) e fecha o SQLite.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[hosting] ${sig}: encerrando...`);
    server.close();
    try { store.save(); store.close(); } catch (e) { console.error('[hosting] erro ao fechar o banco:', e.message); }
    process.exit(0);
  });
}
