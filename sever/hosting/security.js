// Endurecimento do servidor web: CORS com lista de origens, helmet e rate limit.
// Tudo aqui é configurável por .env (ver .env.example) e testado em test/security.test.mjs.
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

// Caminhos de ENTREGA pública (vídeo/arquivo embutido em qualquer site): continuam abertos a qualquer origem.
const PUBLIC_DELIVERY = /^\/(?:p2p|raw|_m)\/|^\/videos\/[^/]+\/raw$/;

/**
 * Decide se um Host é da plataforma (painel/API) ou de um site de cliente (tenant).
 * Sites de clientes são servidos por este mesmo Express: neles NÃO aplicamos nosso CORS nem helmet
 * (o CSP/X-Frame-Options da plataforma quebraria o site da pessoa; as funções Lua decidem o CORS delas).
 */
export function makePlatformHostCheck({ publicBaseDomain, reservedSubdomains }) {
  const base = String(publicBaseDomain || '').toLowerCase();
  return function isPlatformHost(hostHeader) {
    const host = String(hostHeader || '').split(':')[0].toLowerCase();
    if (!host || !base) return true;
    if (host === base || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
    if (host.endsWith(`.${base}`)) {
      const sub = host.slice(0, -(base.length + 1));
      return reservedSubdomains.has(sub) && !sub.includes('.');
    }
    return false; // domínio próprio de cliente
  };
}

export function buildAllowedOrigins({ publicBaseDomain, clientUrl, extra, production }) {
  const set = new Set(csv(extra).map(originOf).filter(Boolean));
  const base = String(publicBaseDomain || '').toLowerCase();
  if (base && base !== 'gateway.local') {
    for (const host of [base, `www.${base}`, `app.${base}`]) set.add(`https://${host}`);
  }
  const c = originOf(clientUrl);
  if (c) set.add(c);
  if (!production) {
    for (const o of ['http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173', 'http://127.0.0.1:3000']) set.add(o);
  }
  return set;
}

export function corsMiddleware({ allowedOrigins, isPlatformHost }) {
  return cors((req, cb) => {
    const origin = req.headers.origin;
    if (!origin) return cb(null, { origin: false });                              // não é chamada de navegador entre origens
    if (PUBLIC_DELIVERY.test(req.path)) return cb(null, { origin: '*', methods: ['GET', 'HEAD', 'OPTIONS'], maxAge: 86400 });
    if (!isPlatformHost(req.headers.host)) return cb(null, { origin: false });    // tenant: não mexemos
    if (allowedOrigins.has(origin)) {
      return cb(null, { origin: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'], maxAge: 600 });
    }
    return cb(null, { origin: false });                                           // origem desconhecida: sem cabeçalho CORS = navegador bloqueia
  });
}

/**
 * helmet só nas respostas da plataforma (painel, landing, API). CSP estrito no painel React (/app);
 * a landing (public/) tem <script> inline e Google Fonts, então ganha um CSP um pouco mais frouxo.
 */
export function helmetMiddleware({ isPlatformHost, production }) {
  const common = {
    crossOriginEmbedderPolicy: false,
    hsts: production ? { maxAge: 15552000, includeSubDomains: false } : false, // HSTS só atrás de HTTPS de verdade
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  };
  const fonts = { styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'] };
  const strict = helmet({
    ...common,
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'https:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'self'"], baseUri: ["'self'"], formAction: ["'self'"], upgradeInsecureRequests: production ? [] : null, ...fonts } },
  });
  const landing = helmet({
    ...common,
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'self'"], baseUri: ["'self'"], upgradeInsecureRequests: production ? [] : null, ...fonts } },
  });
  return (req, res, next) => {
    if (PUBLIC_DELIVERY.test(req.path) || !isPlatformHost(req.headers.host)) return next();
    return (req.path === '/app' || req.path.startsWith('/app/') ? strict : landing)(req, res, next);
  };
}

// ---------- rate limit ----------
const json429 = (message) => (req, res) => res.status(429).json({ error: message });

function limiter({ windowMs, limit, message, key, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, skipSuccessfulRequests,
    ...(key ? { keyGenerator: key } : {}),
    handler: json429(message),
  });
}

/**
 * Conjunto de limitadores. `userKey(req)` devolve o userId (quando já autenticado) ou o IP.
 * Memória do processo: serve para UMA instância web. Com várias, troque o store por Redis.
 */
export function buildLimiters({ userKey, scale = 1 } = {}) {
  const L = (n) => Math.max(1, Math.round(n * scale)); // `scale` existe só pra os testes não esperarem minutos
  const MIN = 60 * 1000;
  const byUser = (req) => userKey(req);
  return {
    // Baseline para toda a /api: segura varredura e força bruta de token.
    api:      limiter({ windowMs: MIN, limit: L(300), message: 'Muitas requisições. Aguarde um instante.' }),
    login:    limiter({ windowMs: 15 * MIN, limit: L(20), skipSuccessfulRequests: true, message: 'Muitas tentativas de login. Tente de novo em alguns minutos.' }),
    // Por e-mail: 5 erros em 15 min travam aquela conta (mesmo que o atacante troque de IP).
    loginEmail: limiter({
      windowMs: 15 * MIN, limit: L(5), skipSuccessfulRequests: true,
      key: (req) => `login:${String(req.body?.email || '').trim().toLowerCase().slice(0, 254)}`,
      message: 'Muitas tentativas para este e-mail. Tente de novo em alguns minutos.',
    }),
    // Renovar sessão / migrar token antigo: o painel chama no máximo algumas vezes por hora por aba; folga pra NAT/escritório.
    refresh:  limiter({ windowMs: 15 * MIN, limit: L(120), message: 'Muitas renovações de sessão. Aguarde alguns minutos.' }),
    register: limiter({ windowMs: 60 * MIN, limit: L(5), message: 'Muitos cadastros deste endereço. Tente novamente mais tarde.' }),
    emailFlow: limiter({ windowMs: 60 * MIN, limit: L(10), message: 'Muitos pedidos de verificação de e-mail. Tente novamente mais tarde.' }),
    upload:   limiter({ windowMs: 10 * MIN, limit: L(20), key: byUser, message: 'Muitos uploads em pouco tempo. Aguarde alguns minutos.' }),
    billing:  limiter({ windowMs: MIN, limit: L(10), key: byUser, message: 'Muitas operações de pagamento. Aguarde um minuto.' }),
    billingPoll: limiter({ windowMs: MIN, limit: L(30), key: byUser, message: 'Muitas consultas de pagamento. Aguarde um minuto.' }),
    webhook:  limiter({ windowMs: MIN, limit: L(120), message: 'Muitas chamadas de webhook.' }),
    ai:       limiter({ windowMs: 10 * MIN, limit: L(15), key: byUser, message: 'Limite de gerações com IA atingido. Aguarde alguns minutos.' }),
  };
}
