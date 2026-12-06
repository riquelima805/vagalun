import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { logger, _setSink, installConsoleJson, requestLogger, errorLogger, maskText, serializeError } from '../logger.js';

function capture() {
  const lines = [];
  const old = _setSink((l) => lines.push(l));
  return { lines, json: () => lines.map((l) => JSON.parse(l)), restore: () => _setSink(old) };
}
const withEnv = (vars, fn) => {
  const prev = {}; for (const k of Object.keys(vars)) { prev[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(vars)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } }
};

test('uma linha = um objeto JSON com time, level, svc, msg e os campos', () => {
  const c = capture();
  try {
    logger.info('olá', { userId: 'u1', n: 3 });
    logger.warn('cuidado');
    const [a, b] = c.json();
    assert.match(a.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(a.level, 'info'); assert.equal(a.msg, 'olá'); assert.equal(a.userId, 'u1'); assert.equal(a.n, 3);
    assert.equal(a.svc, 'hosting');
    assert.equal(b.level, 'warn');
    assert.ok(c.lines.every((l) => !l.includes('\n')), 'nunca quebra linha');
  } finally { c.restore(); }
});

test('Error vira { err: { name, message, stack, code } }; child herda campos', () => {
  const c = capture();
  try {
    const e = Object.assign(new Error('boom'), { code: 'E_BOOM' });
    logger.error('falhou', e);
    logger.child({ job: 'billing' }).info('rodou', { n: 1 });
    const [a, b] = c.json();
    assert.equal(a.err.message, 'boom'); assert.equal(a.err.code, 'E_BOOM'); assert.match(a.err.stack, /Error: boom/);
    assert.equal(b.job, 'billing'); assert.equal(b.n, 1);
  } finally { c.restore(); }
});

test('segredos: campos com nome de segredo, JWT e Bearer em texto são mascarados (também aninhados)', () => {
  const c = capture();
  try {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.abcdefghijklmnop1234';
    logger.info(`token ${jwt} e Authorization: Bearer abcdefghijklmnopqrstuvwxyz`, {
      password: 'hunter2', authorization: 'Bearer xyz', nested: { apiKey: 'k', refreshToken: 'r', ok: 'visivel' }, cookie: 'a=b', STRIPE_SECRET: 's',
    });
    const [r] = c.json();
    const raw = c.lines[0];
    for (const s of ['hunter2', jwt, 'abcdefghijklmnopqrstuvwxyz', '"k"', '"r"']) assert.equal(raw.includes(s), false, `vazou: ${s}`);
    assert.equal(r.password, '[REDACTED]'); assert.equal(r.nested.apiKey, '[REDACTED]'); assert.equal(r.nested.ok, 'visivel');
    assert.equal(r.cookie, '[REDACTED]'); assert.equal(r.STRIPE_SECRET, '[REDACTED]');
    assert.match(r.msg, /\[JWT\]/); assert.match(r.msg, /Bearer \[REDACTED\]/);
    assert.equal(maskText('sem segredo'), 'sem segredo');
    assert.equal(serializeError(new Error(`falha com Bearer ${'a'.repeat(30)}`)).message.includes('aaaa'), false);
  } finally { c.restore(); }
});

test('referência circular e BigInt não derrubam o log', () => {
  const c = capture();
  try {
    const o = { a: 1 }; o.self = o;
    logger.info('circ', { o, big: 10n });
    const [r] = c.json();
    assert.equal(r.o.self, '[Circular]'); assert.equal(r.big, '10');
  } finally { c.restore(); }
});

test('LOG_LEVEL filtra; LOG_FORMAT=pretty deixa legível; json é o padrão', () => {
  const c = capture();
  try {
    withEnv({ LOG_LEVEL: 'warn' }, () => { logger.info('não aparece'); logger.warn('aparece'); logger.error('também'); });
    assert.deepEqual(c.json().map((r) => r.msg), ['aparece', 'também']);
    c.lines.length = 0;
    withEnv({ LOG_LEVEL: undefined, LOG_FORMAT: 'pretty' }, () => logger.info('bonito', { x: 1 }));
    assert.match(c.lines[0], /INFO  \[hosting\] bonito \{ x: 1 \}/);
    c.lines.length = 0;
    withEnv({ LOG_LEVEL: 'silent' }, () => logger.error('mudo'));
    assert.equal(c.lines.length, 0);
    withEnv({ LOG_SERVICE: 'meu-svc' }, () => logger.info('x'));
    assert.equal(c.json()[0].svc, 'meu-svc');
  } finally { c.restore(); }
});

test('console.log/warn/error do código antigo saem em JSON; Error vira err; %s funciona', () => {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const c = capture();
  try {
    installConsoleJson({ service: 'teste-svc' });
    console.log('[traffic] mês %s: zerado em %d site(s).', '2026-11', 3);
    console.warn('aviso', { a: 1 });
    console.error('❌ Erro ao apagar site:', new Error('EACCES'));
    console.error(new Error('só o erro'));
    const [a, b, d, e] = c.json();
    assert.equal(a.level, 'info'); assert.equal(a.msg, '[traffic] mês 2026-11: zerado em 3 site(s).'); assert.equal(a.svc, 'teste-svc');
    assert.equal(b.level, 'warn'); assert.match(b.msg, /aviso \{ a: 1 \}/);
    assert.equal(d.level, 'error'); assert.equal(d.msg, '❌ Erro ao apagar site:'); assert.equal(d.err.message, 'EACCES');
    assert.equal(e.msg, 'só o erro');
  } finally { Object.assign(console, saved); c.restore(); }
});

async function appWith(routes) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(requestLogger());
  routes(app);
  app.use(errorLogger());
  const srv = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

test('requestLogger: 1 linha por requisição, reqId, só o path (nunca a query), nível por status, /health ok é pulado', async () => {
  const c = capture();
  const { base, close } = await appWith((app) => {
    app.get('/health', (q, r) => r.json({ ok: true }));
    app.get('/api/auth/verify-email', (q, r) => r.status(400).json({ error: 'x' }));
    app.get('/api/boom', () => { throw Object.assign(new Error('segredo interno de implementação'), { stack: 'Error: x\n at y' }); });
    app.use((q, r, next) => { q.userId = 'u9'; next(); });
    app.get('/ok', (q, r) => r.send('oi'));
  });
  try {
    await fetch(`${base}/health`);
    const r1 = await fetch(`${base}/api/auth/verify-email?token=TOKEN_SECRETO_123`);
    const r2 = await fetch(`${base}/ok`, { headers: { 'x-request-id': 'abcdefgh-1234', 'x-forwarded-for': '203.0.113.9', 'user-agent': 'teste/1.0' } });
    const r3 = await fetch(`${base}/ok`, { headers: { 'x-request-id': 'inválido!!' } });
    const r4 = await fetch(`${base}/api/boom`);
    await new Promise((r) => setTimeout(r, 50));
    const recs = c.json();
    assert.equal(recs.some((r) => r.path === '/health'), false, 'healthcheck 200 não polui o log');
    assert.equal(c.lines.join('').includes('TOKEN_SECRETO_123'), false, 'query string jamais é logada');
    const v = recs.find((r) => r.path === '/api/auth/verify-email');
    assert.equal(v.level, 'warn'); assert.equal(v.status, 400); assert.equal(v.method, 'GET'); assert.equal(v.msg, 'request');
    assert.ok(r1.headers.get('x-request-id') && v.reqId === r1.headers.get('x-request-id'));
    const ok = recs.find((r) => r.reqId === 'abcdefgh-1234');
    assert.equal(r2.headers.get('x-request-id'), 'abcdefgh-1234'); assert.equal(ok.ip, '203.0.113.9'); assert.equal(ok.userId, 'u9'); assert.equal(ok.ua, 'teste/1.0');
    assert.equal(typeof ok.durationMs, 'number');
    assert.notEqual(r3.headers.get('x-request-id'), 'inválido!!', 'reqId malformado é descartado (anti log-injection)');
    assert.equal(r4.status, 500);
    assert.deepEqual(await r4.json(), { error: 'Erro interno do servidor.' }, 'não vaza a mensagem do erro');
    const boom = recs.find((r) => r.msg === 'erro não tratado na requisição');
    assert.equal(boom.level, 'error'); assert.equal(boom.err.message, 'segredo interno de implementação'); assert.ok(boom.reqId);
    assert.equal(recs.find((r) => r.msg === 'request' && r.path === '/api/boom').level, 'error');
  } finally { close(); c.restore(); }
});

test('errorLogger: JSON malformado vira 400 com mensagem (warn), não 500', async () => {
  const c = capture();
  const { base, close } = await appWith((app) => { app.use(express.json()); app.post('/x', (q, r) => r.json(q.body)); });
  try {
    const r = await fetch(`${base}/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":' });
    assert.equal(r.status, 400);
    assert.ok((await r.json()).error);
    assert.equal(c.json().find((x) => x.msg === 'erro não tratado na requisição').level, 'warn');
  } finally { close(); c.restore(); }
});
