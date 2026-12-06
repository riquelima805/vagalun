// Sessão por cookie httpOnly + refresh rotativo + CSRF + logs JSON, contra o server.js de verdade.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import Database from 'better-sqlite3';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 4700 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sess-'));
const dbFile = path.join(tmp, 'e2e.sqlite');
const secret = crypto.randomBytes(32).toString('hex');
let proc; let out = ''; let err = '';
let ip = 10;

before(async () => {
  proc = spawn('node', ['server.js'], {
    cwd: root,
    env: { PATH: process.env.PATH, PORT: String(port), JWT_SECRET: secret, HOSTING_DB_FILE: dbFile, REQUIRE_EMAIL_VERIFICATION: 'false',
      PUBLIC_BASE_DOMAIN: 'vagalun.test', GATEWAY_BASE_DOMAIN: 'vagalun.test', CLIENT_URL: 'https://vagalun.test',
      STRIPE_SECRET_KEY: 'sk_test_dummy', SOL_USD_FALLBACK: '100', TRUST_PROXY: '1',
      COOKIE_SECURE: 'true', ACCESS_TOKEN_MINUTES: '0.03', REFRESH_GRACE_SECONDS: '1' }, // access de ~2 s e janela de 1 s: dá pra testar de verdade
  });
  proc.stdout.on('data', (d) => { out += d; }); proc.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('servidor não subiu:\n' + out + err);
});
after(() => { proc?.kill('SIGTERM'); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function jar() {
  const m = new Map();
  return {
    absorb(res) { for (const sc of res.headers.getSetCookie()) { const [pair] = sc.split(';'); const i = pair.indexOf('='); const k = pair.slice(0, i); const v = pair.slice(i + 1); if (v === '') m.delete(k); else m.set(k, v); } },
    header: () => [...m].map(([k, v]) => `${k}=${v}`).join('; '),
    get: (k) => m.get(k), set: (k, v) => m.set(k, v), names: () => [...m.keys()],
  };
}
const AT = '__Host-vagalun_at'; const RT = '__Host-vagalun_rt';
const post = (p, { body = {}, headers = {}, cookie } = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${ip++}`, ...(cookie ? { cookie } : {}), ...headers }, body: JSON.stringify(body) });
const get = (p, { headers = {}, cookie } = {}) => fetch(base + p, { headers: { ...(cookie ? { cookie } : {}), ...headers } });

async function register(email) {
  const res = await post('/api/auth/register', { body: { email, password: 'senhaforte1', name: 'T' } });
  assert.equal(res.status, 200, await res.clone().text());
  const j = await res.json(); const c = jar(); c.absorb(res);
  return { res, j, c };
}

test('registro: cookies httpOnly + Secure + Lax + __Host-; /me funciona SÓ com o cookie; corpo não traz refresh', async () => {
  const { res, j, c } = await register('cookie@t.com');
  const sc = res.headers.getSetCookie();
  assert.equal(sc.length, 2);
  for (const s of sc) {
    assert.match(s, /HttpOnly/i); assert.match(s, /; Secure/i); assert.match(s, /SameSite=Lax/i); assert.match(s, /Path=\//i); assert.doesNotMatch(s, /Domain=/i); assert.match(s, /^__Host-vagalun_(at|rt)=/);
  }
  assert.ok(j.token && j.userId && j.expiresIn);
  assert.equal(JSON.stringify(j).includes(c.get(RT)), false, 'refresh token nunca vai no JSON');
  const me = await get('/api/auth/me', { cookie: c.header() });
  assert.equal(me.status, 200); assert.equal((await me.json()).email, 'cookie@t.com');
  assert.equal((await get('/api/auth/me')).status, 401);
  // Bearer continua valendo para scripts
  assert.equal((await get('/api/auth/me', { headers: { authorization: `Bearer ${j.token}` } })).status, 200);
});

test('login: mesma coisa; senha errada não cria sessão nem cookie', async () => {
  await register('login@t.com');
  const bad = await post('/api/auth/login', { body: { email: 'login@t.com', password: 'errada123' } });
  assert.equal(bad.status, 401); assert.equal(bad.headers.getSetCookie().length, 0);
  const ok = await post('/api/auth/login', { body: { email: 'login@t.com', password: 'senhaforte1' } });
  assert.equal(ok.status, 200); assert.equal(ok.headers.getSetCookie().length, 2);
});

test('access de 15 min expira; /refresh troca por um novo e GIRA o refresh; a sessão continua', async () => {
  const { c } = await register('refresh@t.com');
  await sleep(2600);
  assert.equal((await get('/api/auth/me', { cookie: c.header() })).status, 401, 'access vencido');
  const rt0 = c.get(RT);
  const r = await post('/api/auth/refresh', { cookie: c.header() }); c.absorb(r);
  assert.equal(r.status, 200);
  assert.notEqual(c.get(RT), rt0, 'refresh novo a cada uso');
  assert.equal((await get('/api/auth/me', { cookie: c.header() })).status, 200);
  assert.equal((await post('/api/auth/refresh')).status, 401, 'sem cookie');
});

test('duas abas renovando juntas (dentro da janela) não se derrubam', async () => {
  const { c } = await register('abas@t.com');
  const [a, b] = await Promise.all([post('/api/auth/refresh', { cookie: c.header() }), post('/api/auth/refresh', { cookie: c.header() })]);
  assert.deepEqual([a.status, b.status], [200, 200]);
});

test('refresh antigo reapresentado FORA da janela = roubo: sessão inteira revogada, inclusive o token legítimo', async () => {
  const { c } = await register('reuso@t.com');
  const stolen = c.header();
  const r1 = await post('/api/auth/refresh', { cookie: stolen }); c.absorb(r1);
  assert.equal(r1.status, 200);
  await sleep(1300);
  const replay = await post('/api/auth/refresh', { cookie: stolen });
  assert.equal(replay.status, 401); assert.equal((await replay.json()).reason, 'reuse');
  assert.equal((await post('/api/auth/refresh', { cookie: c.header() })).status, 401, 'o legítimo também caiu');
  assert.match(out, /refresh token reutilizado/);
});

test('logout revoga NO BANCO: o access token que sobrou e o refresh param de valer na hora', async () => {
  const { j, c } = await register('logout@t.com');
  const bearer = { authorization: `Bearer ${j.token}` };
  assert.equal((await get('/api/auth/me', { headers: bearer })).status, 200);
  const rt = c.header();
  const lo = await post('/api/auth/logout', { cookie: c.header(), headers: { origin: 'https://vagalun.test' } });
  assert.equal(lo.status, 200);
  assert.equal(lo.headers.getSetCookie().length, 2, 'apaga os dois cookies');
  assert.equal((await get('/api/auth/me', { headers: bearer })).status, 401, 'access roubado antes do logout não serve mais');
  assert.equal((await post('/api/auth/refresh', { cookie: rt })).status, 401);
});

test('logout-all derruba os outros dispositivos', async () => {
  const a = await register('todos@t.com');
  const l = await post('/api/auth/login', { body: { email: 'todos@t.com', password: 'senhaforte1' } });
  const b = jar(); b.absorb(l);
  const r = await post('/api/auth/logout-all', { headers: { authorization: `Bearer ${(await l.json()).token}` } });
  assert.equal((await r.json()).revoked, 2);
  assert.equal((await post('/api/auth/refresh', { cookie: a.c.header() })).status, 401);
  assert.equal((await post('/api/auth/refresh', { cookie: b.header() })).status, 401);
});

test('CSRF: com cookie, POST de outra origem (inclusive subdomínio de cliente) é barrado; mesma origem, Bearer e GET passam', async () => {
  const { j, c } = await register('csrf@t.com');
  const body = { name: 'csrf-site' };
  for (const origin of ['https://evil.example', 'https://meusite.vagalun.test', 'null']) {
    const r = await post('/api/sites', { body, cookie: c.header(), headers: { origin } });
    assert.equal(r.status, 403, origin);
    assert.equal((await r.json()).error, 'Origem não permitida.');
  }
  assert.equal((await post('/api/sites', { body, cookie: c.header(), headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  const ownOrigin = await post('/api/sites', { body, cookie: c.header(), headers: { origin: base } });
  assert.equal(ownOrigin.status, 200, 'mesma origem passa pelo guarda');
  const panel = await post('/api/sites', { body: { name: 'csrf-site-2' }, cookie: c.header(), headers: { origin: 'https://vagalun.test' } });
  assert.equal(panel.status, 200, 'origem oficial do painel passa');
  // Bearer sem cookie: navegador não anexa Bearer sozinho, então não há o que forjar
  const viaBearer = await post('/api/sites', { body, headers: { authorization: `Bearer ${j.token}`, origin: 'https://evil.example' } });
  assert.notEqual((await viaBearer.json()).error, 'Origem não permitida.', 'o guarda não se aplica a Bearer (aqui a resposta é do limite do plano Free)');
  assert.equal((await get('/api/auth/me', { cookie: c.header(), headers: { origin: 'https://evil.example' } })).status, 200, 'GET não é barrado');
});

test('migração: JWT de 7 dias do localStorage vale até vencer e é trocado por sessão em cookie com teto no vencimento dele', async () => {
  const { j } = await register('legado@t.com');
  const exp = Math.floor(Date.now() / 1000) + 3 * 3600;
  const legacy = jwt.sign({ userId: j.userId, exp }, secret);
  assert.equal((await get('/api/auth/me', { headers: { authorization: `Bearer ${legacy}` } })).status, 200);
  const ex = await post('/api/auth/exchange', { headers: { authorization: `Bearer ${legacy}` } });
  assert.equal(ex.status, 200); assert.equal(ex.headers.getSetCookie().length, 2);
  const db = new Database(dbFile, { readonly: true });
  const row = db.prepare('SELECT hard_expires_at FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC').get(j.userId);
  db.close();
  assert.equal(row.hard_expires_at, exp * 1000, 'não dá pra esticar token antigo');
  const again = await post('/api/auth/exchange', { headers: { authorization: `Bearer ${j.token}` } });
  assert.equal(again.status, 401, 'token novo não é trocável');
  assert.equal((await post('/api/auth/exchange', { headers: { authorization: 'Bearer lixo' } })).status, 401);
});

test('logs: TODO o stdout é JSON; access log tem reqId e path sem query; nenhum token/cookie vaza', async () => {
  const { j, c } = await register('logs@t.com');
  await get('/api/auth/verify-email?token=QUERY_SECRETA_XYZ');
  const rid = 'req-abcdef-123456';
  await get('/api/auth/me', { cookie: c.header(), headers: { 'x-request-id': rid } });
  await sleep(200);
  const lines = out.split('\n').filter(Boolean);
  assert.ok(lines.length > 3);
  const recs = lines.map((l) => { try { return JSON.parse(l); } catch { assert.fail(`linha não é JSON: ${l}`); } });
  for (const r of recs) { assert.ok(r.time && r.level && r.svc === 'hosting-web' && typeof r.msg === 'string'); }
  assert.ok(recs.some((r) => r.msg === 'Hosting Platform Server no ar' && r.port === port), 'banner de boot virou log estruturado');
  const mine = recs.find((r) => r.reqId === rid);
  assert.equal(mine.path, '/api/auth/me'); assert.equal(mine.status, 200); assert.equal(mine.method, 'GET'); assert.ok(mine.userId);
  const v = recs.find((r) => r.path === '/api/auth/verify-email');
  assert.ok(v.status >= 400 && v.level === 'warn');
  const all = out + err;
  for (const s of ['QUERY_SECRETA_XYZ', j.token, c.get(AT), c.get(RT), 'senhaforte1']) assert.equal(all.includes(s), false, `vazou nos logs: ${s.slice(0, 12)}…`);
});
