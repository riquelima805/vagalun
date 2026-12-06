// Logs estruturados: UM objeto JSON por linha no stdout (o que Docker, journald, Loki, Datadog e CloudWatch esperam).
//
//   { "time":"2026-11-29T23:10:00.123Z", "level":"info", "svc":"hosting-web", "msg":"request",
//     "reqId":"…", "method":"POST", "path":"/api/auth/login", "status":200, "durationMs":84 }
//
// Três jeitos de usar, do mais novo ao mais antigo:
//   1) logger.info('mensagem', { campo: 1 })       código novo
//   2) installConsoleJson({ service })             faz console.log/warn/error do código EXISTENTE (≈70 chamadas
//                                                  em server.js, siteUpload.js, gateway-client/*.cjs…) saírem em JSON
//                                                  sem reescrever nenhuma. Um Error passado como argumento vira o campo `err`.
//   3) requestLogger() / errorLogger()             access log por requisição (com reqId) e handler final de erro do Express
//
// Variáveis (lidas A CADA chamada, porque o dotenv só roda depois dos imports do server.js):
//   LOG_LEVEL   debug | info | warn | error | silent   (padrão: info)
//   LOG_FORMAT  json | pretty                           (padrão: json; `pretty` só pra ler no terminal em dev)
//   LOG_SERVICE nome do serviço no campo `svc`          (padrão: o que o processo passou em installConsoleJson)
//
// Segredos: campos cujo NOME parece segredo (password, token, authorization, cookie, secret, apiKey, seed…) saem como
// "[REDACTED]", e JWT / "Bearer xxx" dentro de texto são mascarados. Mesmo assim: não passe corpo de requisição inteiro.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import util from 'node:util';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const als = new AsyncLocalStorage();
let defaultService = 'hosting';

const minLevel = () => LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;
const isPretty = () => String(process.env.LOG_FORMAT || 'json').toLowerCase() === 'pretty';

// ---------- redação ----------
const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|private|seed|credential/i;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
export const maskText = (s) => String(s).replace(JWT_RE, '[JWT]').replace(BEARER_RE, '$1 [REDACTED]');

export function serializeError(err) {
  if (!(err instanceof Error)) return { message: maskText(String(err)) };
  const out = { name: err.name, message: maskText(err.message) };
  if (err.code !== undefined) out.code = err.code;
  if (err.status !== undefined) out.status = err.status;
  if (err.stack) out.stack = maskText(err.stack);
  if (err.cause) out.cause = serializeError(err.cause);
  return out;
}

function clean(value, depth = 0, seen = new WeakSet()) {
  if (value instanceof Error) return serializeError(value);
  if (typeof value === 'string') return maskText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 4) return '[Object]';
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : clean(v, depth + 1, seen);
  return out;
}

// ---------- escrita ----------
let sink = (line) => process.stdout.write(line + '\n'); // substituível nos testes
export function _setSink(fn) { const old = sink; sink = fn || ((line) => process.stdout.write(line + '\n')); return old; }

function emit(level, msg, fields) {
  if (LEVELS[level] < minLevel()) return;
  const ctx = als.getStore();
  const record = {
    time: new Date().toISOString(),
    level,
    svc: process.env.LOG_SERVICE || defaultService,
    msg: maskText(msg ?? ''),
    ...(ctx?.reqId ? { reqId: ctx.reqId } : {}),
    ...(fields ? clean(fields) : {}),
  };
  if (isPretty()) {
    const { time, level: lv, svc, msg: m, ...rest } = record;
    const extra = Object.keys(rest).length ? ' ' + util.inspect(rest, { breakLength: Infinity, depth: 4 }) : '';
    sink(`${time.slice(11, 23)} ${lv.toUpperCase().padEnd(5)} [${svc}] ${m}${extra}`);
    return;
  }
  let line;
  try { line = JSON.stringify(record); } catch { line = JSON.stringify({ time: record.time, level, svc: record.svc, msg: record.msg, logError: 'campo não serializável' }); }
  sink(line);
}

// logger.info('msg', {a:1})  |  logger.error('msg', erro)  |  logger.error('msg', { err: erro, userId })
const toFields = (f) => (f instanceof Error ? { err: f } : f);
function makeLogger(base = {}) {
  const wrap = (level) => (msg, fields) => emit(level, msg, { ...base, ...toFields(fields) });
  return {
    debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error'),
    child: (extra) => makeLogger({ ...base, ...extra }),
  };
}
export const logger = makeLogger();

// ---------- console.* -> JSON ----------
let consoleInstalled = false;
export function installConsoleJson({ service } = {}) {
  if (service) defaultService = service;
  if (consoleInstalled) return;
  consoleInstalled = true;
  const route = (level) => (...args) => {
    const errors = args.filter((a) => a instanceof Error);
    const rest = args.filter((a) => !(a instanceof Error));
    let msg = rest.length ? util.format(...rest) : '';
    if (!msg && errors.length) msg = errors[0].message;
    emit(level, msg, errors.length ? { err: errors[0] } : undefined);
  };
  console.log = route('info');
  console.info = route('info');
  console.debug = route('debug');
  console.warn = route('warn');
  console.error = route('error');
}

// Último recurso: loga e derruba o processo (pm2/Docker reiniciam) — é o comportamento padrão do Node, só que em JSON.
export function installProcessHandlers() {
  process.on('uncaughtException', (err) => {
    emit('error', 'uncaughtException', { err, fatal: true });
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    emit('error', 'unhandledRejection', { err: reason instanceof Error ? reason : new Error(String(reason)), fatal: true });
    process.exit(1);
  });
}

// ---------- Express ----------
const REQ_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Access log: uma linha por requisição ao terminar. Registra só o PATH (nunca a query string: ela carrega
 * token de verificação de e-mail etc.) e nunca cabeçalhos/corpo. `/health` com 2xx é pulado (o healthcheck bate a cada 30 s).
 * Monte logo depois de `trust proxy` e ANTES de helmet/cors, para que 403/429 de CORS e rate limit também apareçam.
 */
export function requestLogger({ skip = (req, res) => req.originalUrl === '/health' && res.statusCode < 400 } = {}) {
  return (req, res, next) => {
    const incoming = req.headers['x-request-id'];
    const reqId = typeof incoming === 'string' && REQ_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
    res.setHeader('X-Request-Id', reqId);
    const started = process.hrtime.bigint();
    let logged = false;
    const done = (aborted) => {
      if (logged) return;
      logged = true;
      if (!aborted && skip(req, res)) return;
      const status = res.statusCode;
      const level = aborted || status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      als.run({ reqId }, () => emit(level, aborted ? 'request aborted' : 'request', {
        method: req.method,
        path: String(req.originalUrl || req.url).split('?')[0],
        host: req.headers.host,
        status,
        durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100,
        bytes: Number(res.getHeader('content-length')) || undefined,
        ip: req.ip,
        userId: req.userId,
        ua: req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 200) : undefined,
      }));
    };
    res.on('finish', () => done(false));
    res.on('close', () => done(!res.writableFinished));
    als.run({ reqId }, next);
  };
}

/** Handler FINAL do Express (4 argumentos). Erro 4xx (JSON malformado, corpo grande) = warn + mensagem do erro; o resto = 500 genérico. */
export function errorLogger() {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    const status = Number(err?.status || err?.statusCode) || 500;
    const clientError = status >= 400 && status < 500;
    emit(clientError ? 'warn' : 'error', 'erro não tratado na requisição', {
      err, method: req.method, path: String(req.originalUrl || req.url).split('?')[0], status,
    });
    if (res.headersSent) return req.socket?.destroy();
    res.status(status).json({ error: clientError ? (err.message || 'Requisição inválida') : 'Erro interno do servidor.' });
  };
}
