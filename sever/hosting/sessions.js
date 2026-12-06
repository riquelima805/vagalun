// Sessão de login do painel.
//
// ANTES: JWT de 7 dias devolvido no JSON e guardado em localStorage. Qualquer XSS (ou extensão maliciosa) lia o token
// e o dono ficava com 7 dias de acesso, sem como revogar (logout só apagava a cópia local).
//
// AGORA, dois cookies httpOnly (JavaScript da página NÃO consegue ler):
//   access   JWT de 15 min  { userId, sid }       -> autentica cada chamada
//   refresh  token opaco, 7 dias de inatividade    -> troca por um access novo em POST /api/auth/refresh
//            (teto absoluto de 30 dias). Gira a cada uso; no banco fica só o SHA-256 (auth_sessions).
// Logout, "sair de todos os dispositivos" e reuso de refresh roubado revogam a sessão NA HORA: o access token carrega
// o `sid` e cada chamada confere se a sessão ainda está ativa.
//
// Clientes que não são navegador (scripts, testes) continuam podendo mandar `Authorization: Bearer <access>`.
//
// Por que o nome com __Host-: os sites dos clientes ficam em subdomínios da MESMA plataforma. O prefixo __Host-
// (Secure + Path=/ + sem Domain) impede que uma página de cliente em foo.<dominio> "jogue" um cookie com o mesmo
// nome no navegador da vítima (cookie tossing).
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { logger } from './logger.js';

const DAY = 24 * 60 * 60 * 1000;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newRefreshToken = () => crypto.randomBytes(32).toString('base64url');

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue; // se houver duas com o mesmo nome, vale a primeira (a mais específica)
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* cookie malformado: ignora */ }
  }
  return out;
}

export function cookieNamesFor(secure) {
  const p = secure ? '__Host-' : '';
  return { access: `${p}vagalun_at`, refresh: `${p}vagalun_rt` };
}

/** Tira SÓ os cookies de sessão da plataforma de um cabeçalho Cookie (os cookies do próprio site do cliente passam). */
export function stripSessionCookies(header) {
  if (!header) return header;
  const mine = new Set(['vagalun_at', 'vagalun_rt', '__Host-vagalun_at', '__Host-vagalun_rt']);
  const kept = String(header).split(';').map((s) => s.trim()).filter((p) => p && !mine.has(p.split('=')[0].trim()));
  return kept.length ? kept.join('; ') : undefined;
}

export function createSessionManager({
  store, jwtSecret,
  secureCookies = false,
  accessMinutes = 15,
  idleDays = 7,
  maxDays = 30,
  graceMs = 30 * 1000,
  allowLegacyTokens = true,
  userExists = () => true,
  now = () => Date.now(),
}) {
  const names = cookieNamesFor(secureCookies);
  const accessSeconds = Math.round(accessMinutes * 60);
  const idleMs = idleDays * DAY;
  const maxMs = maxDays * DAY;
  const base = { httpOnly: true, secure: secureCookies, sameSite: 'lax', path: '/' };

  const signAccess = (userId, sid) => jwt.sign({ userId, sid }, jwtSecret, { algorithm: 'HS256', expiresIn: accessSeconds });
  const verify = (token) => { try { return jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }); } catch { return null; } };

  function setCookies(res, { accessToken, refreshToken, refreshMaxAgeMs }) {
    res.cookie(names.access, accessToken, { ...base, maxAge: accessSeconds * 1000 });
    res.cookie(names.refresh, refreshToken, { ...base, maxAge: refreshMaxAgeMs });
  }
  function clearCookies(res) {
    res.clearCookie(names.access, base);
    res.clearCookie(names.refresh, base);
  }

  /** Cria a sessão (linha em auth_sessions + os dois cookies). Devolve o access token pra quem não usa cookie. */
  function issue(res, userId, { hardExpiresAt } = {}) {
    const t = now();
    const sid = crypto.randomUUID();
    const refreshToken = newRefreshToken();
    const hard = Math.min(hardExpiresAt ?? Infinity, t + maxMs);
    const expiresAt = Math.min(t + idleMs, hard);
    store.sessionCreate({ id: sid, userId, refreshHash: sha256(refreshToken), now: t, expiresAt, hardExpiresAt: hard });
    const accessToken = signAccess(userId, sid);
    setCookies(res, { accessToken, refreshToken, refreshMaxAgeMs: expiresAt - t });
    return { token: accessToken, expiresIn: accessSeconds, sid };
  }

  /** POST /api/auth/refresh */
  function refresh(req, res) {
    const rt = parseCookies(req.headers.cookie)[names.refresh];
    if (!rt) return { ok: false, reason: 'missing' };
    const t = now();
    const newToken = newRefreshToken();
    const r = store.sessionRotate({ presentedHash: sha256(rt), newHash: sha256(newToken), now: t, idleMs, graceMs });
    if (r.status !== 'ok') {
      if (r.status === 'reuse') logger.warn('refresh token reutilizado: sessão revogada (possível roubo)', { userId: r.userId, sid: r.sid });
      clearCookies(res);
      return { ok: false, reason: r.status };
    }
    if (!userExists(r.userId)) {
      store.sessionRevoke(r.sid, t);
      clearCookies(res);
      return { ok: false, reason: 'no_user' };
    }
    const accessToken = signAccess(r.userId, r.sid);
    setCookies(res, { accessToken, refreshToken: newToken, refreshMaxAgeMs: r.expiresAt - t });
    return { ok: true, userId: r.userId, token: accessToken, expiresIn: accessSeconds };
  }

  /** Quem está chamando? { userId, sid, via: 'bearer' | 'cookie' } ou null. Resultado fica em req._auth. */
  function resolve(req) {
    if (req._auth !== undefined) return req._auth;
    let found = null;
    const header = req.headers.authorization;
    if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
      const p = verify(header.replace(/^Bearer\s+/i, '').trim());
      if (p?.userId) {
        if (p.sid) { if (store.sessionIsActive(p.sid, now())) found = { userId: p.userId, sid: p.sid, via: 'bearer' }; }
        else if (allowLegacyTokens) found = { userId: p.userId, sid: null, via: 'bearer', legacy: true }; // JWT de 7 dias emitido antes desta versão
      }
    }
    if (!found) {
      const at = parseCookies(req.headers.cookie)[names.access];
      const p = at ? verify(at) : null;
      if (p?.userId && p.sid && store.sessionIsActive(p.sid, now())) found = { userId: p.userId, sid: p.sid, via: 'cookie' };
    }
    req._auth = found;
    return found;
  }

  const hasSessionCookies = (req) => {
    const c = parseCookies(req.headers.cookie);
    return !!(c[names.access] || c[names.refresh]);
  };

  /** POST /api/auth/logout: revoga a sessão do navegador (não exige estar logado) e apaga os cookies. */
  function logout(req, res) {
    const c = parseCookies(req.headers.cookie);
    const t = now();
    if (c[names.refresh]) store.sessionRevokeByRefreshHash(sha256(c[names.refresh]), t);
    const who = resolve(req);
    if (who?.sid) store.sessionRevoke(who.sid, t);
    clearCookies(res);
  }

  /** POST /api/auth/logout-all */
  function logoutAll(userId, res) {
    const n = store.sessionRevokeAllForUser(userId, now());
    clearCookies(res);
    return n;
  }

  /**
   * POST /api/auth/exchange — migração: troca o JWT antigo (que o painel guardava no localStorage) por uma sessão em cookie.
   * A sessão nova NUNCA vive além do que o token antigo ainda viveria (não dá pra "renovar" um token vazado por aqui).
   */
  function exchangeLegacy(req, res) {
    if (!allowLegacyTokens) return { ok: false, reason: 'disabled' };
    const header = req.headers.authorization;
    const p = typeof header === 'string' ? verify(header.replace(/^Bearer\s+/i, '').trim()) : null;
    if (!p?.userId || p.sid) return { ok: false, reason: 'invalid' };
    if (!userExists(p.userId)) return { ok: false, reason: 'no_user' };
    const s = issue(res, p.userId, { hardExpiresAt: (p.exp || 0) * 1000 });
    return { ok: true, userId: p.userId, token: s.token, expiresIn: s.expiresIn };
  }

  return { names, issue, refresh, resolve, logout, logoutAll, exchangeLegacy, clearCookies, hasSessionCookies, signAccess, accessSeconds };
}

/**
 * Defesa contra CSRF para quem usa COOKIE. SameSite=Lax já barra POST vindo de outro SITE, mas os sites dos clientes são
 * subdomínios (mesmo "site"): uma página em foo.<dominio> pode mandar POST com os cookies da vítima. Então, em método
 * que altera estado e com cookie de sessão na requisição, o Origin tem que ser o da própria plataforma (ou da lista).
 * Chamadas só com Authorization: Bearer (sem cookie) não passam por aqui: o navegador não anexa Bearer sozinho.
 */
export function csrfGuard({ allowedOrigins, hasSessionCookies }) {
  const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
  return (req, res, next) => {
    if (SAFE.has(req.method) || !hasSessionCookies(req)) return next();
    const origin = req.headers.origin;
    let ok;
    if (origin) ok = origin === `${req.protocol}://${req.headers.host}` || allowedOrigins.has(origin);
    else {
      const site = req.headers['sec-fetch-site']; // navegadores modernos sempre mandam; clientes sem navegador não têm cookie
      ok = !site || site === 'same-origin' || site === 'none';
    }
    if (ok) return next();
    logger.warn('requisição com cookie de sessão bloqueada por Origin', { method: req.method, path: String(req.originalUrl).split('?')[0], origin: origin || null });
    return res.status(403).json({ error: 'Origem não permitida.' });
  };
}
