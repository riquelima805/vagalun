import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { open, tmpDbFile, addUser } from './helpers.mjs';
import { createSessionManager, parseCookies, stripSessionCookies, cookieNamesFor, csrfGuard } from '../sessions.js';

const DAY = 86400000;
const mk = () => open(tmpDbFile());

test('rotate: gira o token; o anterior vale só na janela; fora dela é reuso e revoga a sessão', () => {
  const s = mk();
  const base = { idleMs: 7 * DAY, graceMs: 5000 };
  s.sessionCreate({ id: 's1', userId: 'u1', refreshHash: 'h0', now: 1000, expiresAt: 1000 + 7 * DAY, hardExpiresAt: 1000 + 30 * DAY });
  assert.equal(s.sessionRotate({ presentedHash: 'h0', newHash: 'h1', now: 2000, ...base }).status, 'ok');
  // outra aba ainda com h0, dentro da janela: tudo bem
  assert.equal(s.sessionRotate({ presentedHash: 'h0', newHash: 'h2', now: 3000, ...base }).status, 'ok');
  assert.equal(s.sessionRotate({ presentedHash: 'h2', newHash: 'h3', now: 3500, ...base }).status, 'ok');
  // h2 foi trocado por h3 há mais que a janela: apresentar h2 de novo = token repetido/roubado
  const r = s.sessionRotate({ presentedHash: 'h2', newHash: 'hx', now: 3500 + 6000, ...base });
  assert.equal(r.status, 'reuse');
  assert.equal(s.sessionIsActive('s1', 3500 + 6000), false, 'sessão inteira revogada');
  assert.equal(s.sessionRotate({ presentedHash: 'h3', newHash: 'hy', now: 3500 + 7000, ...base }).status, 'invalid', 'nem o token legítimo funciona mais');
  assert.equal(s.sessionRotate({ presentedHash: 'h0', newHash: 'hw', now: 3500 + 7000, ...base }).status, 'invalid', 'tokens mais velhos que o anterior só são recusados');
  assert.equal(s.sessionRotate({ presentedHash: 'nunca-existiu', newHash: 'hz', now: 1, ...base }).status, 'invalid');
});

test('rotate: expira por inatividade e nunca passa do teto absoluto', () => {
  const s = mk();
  const base = { idleMs: 7 * DAY, graceMs: 1000 };
  s.sessionCreate({ id: 'a', userId: 'u', refreshHash: 'a0', now: 0, expiresAt: 7 * DAY, hardExpiresAt: 10 * DAY });
  // usada no dia 6: renova por inatividade, mas o teto (dia 10) limita
  const r = s.sessionRotate({ presentedHash: 'a0', newHash: 'a1', now: 6 * DAY, ...base });
  assert.equal(r.status, 'ok'); assert.equal(r.expiresAt, 10 * DAY);
  assert.equal(s.sessionRotate({ presentedHash: 'a1', newHash: 'a2', now: 10 * DAY + 1, ...base }).status, 'expired');
  // parada por mais de 7 dias
  s.sessionCreate({ id: 'b', userId: 'u', refreshHash: 'b0', now: 0, expiresAt: 7 * DAY, hardExpiresAt: 30 * DAY });
  assert.equal(s.sessionRotate({ presentedHash: 'b0', newHash: 'b1', now: 8 * DAY, ...base }).status, 'expired');
});

test('revogar por id, por refresh e de todos os dispositivos; gc limpa o velho', () => {
  const s = mk();
  const mkS = (id, user, h) => s.sessionCreate({ id, userId: user, refreshHash: h, now: 0, expiresAt: DAY, hardExpiresAt: DAY });
  mkS('1', 'u', 'h1'); mkS('2', 'u', 'h2'); mkS('3', 'outro', 'h3');
  assert.equal(s.sessionRevokeAllForUser('u', 10), 2);
  assert.equal(s.sessionIsActive('1', 20), false);
  assert.equal(s.sessionIsActive('3', 20), true, 'outro usuário intacto');
  assert.equal(s.sessionRevokeByRefreshHash('h3', 30), 1);
  assert.equal(s.sessionGc(3 * DAY), 3);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM auth_sessions').get().n, 0);
});

test('job_state: tentativa, sucesso e falha', () => {
  const s = mk();
  assert.equal(s.getJobState('backup'), null);
  s.recordJobAttempt('backup', 100);
  s.recordJobFailure('backup', 'bucket fora do ar', 200);
  assert.equal(s.getJobState('backup').last_error, 'bucket fora do ar');
  s.recordJobSuccess('backup', { bytes: 5 }, 300);
  const st = s.getJobState('backup');
  assert.equal(st.last_ok_at, 300); assert.equal(st.last_error, null); assert.deepEqual(JSON.parse(st.detail), { bytes: 5 });
});

test('cookies: parse, nomes __Host- só no modo seguro, strip tira só os da plataforma', () => {
  assert.deepEqual(parseCookies('a=1; b=x%20y; a=2; =x; c'), { a: '1', b: 'x y' });
  assert.deepEqual(cookieNamesFor(true), { access: '__Host-vagalun_at', refresh: '__Host-vagalun_rt' });
  assert.deepEqual(cookieNamesFor(false), { access: 'vagalun_at', refresh: 'vagalun_rt' });
  assert.equal(stripSessionCookies('__Host-vagalun_at=AAA; tema=escuro; vagalun_rt=BBB; carrinho=3'), 'tema=escuro; carrinho=3');
  assert.equal(stripSessionCookies('vagalun_at=AAA'), undefined);
  assert.equal(stripSessionCookies(undefined), undefined);
});

function fakeRes() {
  const cookies = []; const cleared = [];
  return { cookies, cleared, cookie(n, v, o) { cookies.push({ n, v, o }); }, clearCookie(n, o) { cleared.push({ n, o }); } };
}
const reqWith = (cookieHeader, extra = {}) => ({ headers: { cookie: cookieHeader, ...extra } });
const cookieHeaderFrom = (res) => res.cookies.map((c) => `${c.n}=${c.v}`).join('; ');

function manager(over = {}) {
  const store = mk();
  let t = 1_000_000;
  const m = createSessionManager({ store, jwtSecret: 'x'.repeat(40), secureCookies: true, now: () => t, graceMs: 2000, ...over });
  return { store, m, advance: (ms) => { t += ms; }, now: () => t };
}

test('issue: dois cookies httpOnly/Secure/Lax, refresh nunca vai no corpo e só o hash fica no banco', () => {
  const { store, m } = manager();
  const res = fakeRes();
  const out = m.issue(res, 'u1');
  assert.deepEqual(Object.keys(out).sort(), ['expiresIn', 'sid', 'token']);
  const [at, rt] = res.cookies;
  assert.equal(at.n, '__Host-vagalun_at'); assert.equal(rt.n, '__Host-vagalun_rt');
  for (const c of res.cookies) { assert.equal(c.o.httpOnly, true); assert.equal(c.o.secure, true); assert.equal(c.o.sameSite, 'lax'); assert.equal(c.o.path, '/'); assert.equal(c.o.domain, undefined); }
  assert.equal(at.o.maxAge, 15 * 60 * 1000);
  assert.equal(rt.o.maxAge, 7 * DAY);
  const row = store.db.prepare('SELECT * FROM auth_sessions').get();
  assert.notEqual(row.refresh_hash, rt.v); assert.equal(row.refresh_hash.length, 64);
  assert.equal(JSON.stringify(row).includes(rt.v), false);
});

test('resolve: cookie ok; revogada = cai na hora; Bearer ok; adulterado e expirado caem', () => {
  const { m, store } = manager();
  const res = fakeRes();
  const { token, sid } = m.issue(res, 'u1');
  const viaCookie = m.resolve(reqWith(cookieHeaderFrom(res)));
  assert.deepEqual({ ...viaCookie }, { userId: 'u1', sid, via: 'cookie' });
  assert.equal(m.resolve({ headers: { authorization: `Bearer ${token}` } }).via, 'bearer');
  assert.equal(m.resolve({ headers: { authorization: `Bearer ${token}x` } }), null);
  assert.equal(m.resolve({ headers: {} }), null);
  store.sessionRevoke(sid);
  assert.equal(m.resolve(reqWith(cookieHeaderFrom(res))), null, 'revogou no banco, o access token de 15 min deixa de valer já');
  const old = jwt.sign({ userId: 'u1', sid }, 'x'.repeat(40), { expiresIn: -10 });
  assert.equal(m.resolve({ headers: { authorization: `Bearer ${old}` } }), null);
  const naoHS = jwt.sign({ userId: 'u1', sid }, 'x'.repeat(40), { algorithm: 'HS512' });
  assert.equal(m.resolve({ headers: { authorization: `Bearer ${naoHS}` } }), null, 'só HS256');
});

test('refresh: roda os cookies; cookie ausente/inválido limpa; usuário apagado revoga', () => {
  const { m, store, advance } = manager({ userExists: (id) => id !== 'sumiu' });
  const first = fakeRes(); const { sid } = m.issue(first, 'u1');
  const rt0 = first.cookies[1].v;
  assert.equal(m.refresh({ headers: {} }, fakeRes()).reason, 'missing');
  advance(60_000);
  const res = fakeRes();
  const r = m.refresh(reqWith(`__Host-vagalun_rt=${rt0}`), res);
  assert.equal(r.ok, true);
  assert.notEqual(res.cookies[1].v, rt0, 'refresh novo a cada uso');
  assert.equal(store.sessionIsActive(sid, 1_100_000), true);
  const bad = fakeRes();
  assert.equal(m.refresh(reqWith('__Host-vagalun_rt=lixo'), bad).ok, false);
  assert.equal(bad.cleared.length, 2, 'cookies apagados');
  const g = fakeRes(); m.issue(g, 'sumiu');
  assert.equal(m.refresh(reqWith(`__Host-vagalun_rt=${g.cookies[1].v}`), fakeRes()).reason, 'no_user');
});

test('logout revoga a sessão e logoutAll revoga todas', () => {
  const { m, store } = manager();
  const a = fakeRes(); const b = fakeRes();
  const sa = m.issue(a, 'u1'); const sb = m.issue(b, 'u1');
  m.logout(reqWith(cookieHeaderFrom(a)), fakeRes());
  assert.equal(store.sessionIsActive(sa.sid, 1_000_001), false);
  assert.equal(store.sessionIsActive(sb.sid, 1_000_001), true);
  assert.equal(m.logoutAll('u1', fakeRes()), 1);
  assert.equal(store.sessionIsActive(sb.sid, 1_000_001), false);
});

test('legado: JWT antigo (sem sid) vale até vencer; troca por sessão que NÃO ultrapassa o vencimento dele; dá pra desligar', () => {
  const secret = 'x'.repeat(40);
  const { m, store } = manager({ now: () => Date.now() }); // jsonwebtoken usa o relógio real: o do gerenciador também
  const exp = Math.floor(Date.now() / 1000) + 3600; // vence em 1 h
  const legacy = jwt.sign({ userId: 'u1', exp }, secret);
  const req = { headers: { authorization: `Bearer ${legacy}` } };
  assert.equal(m.resolve(req).legacy, true);
  const res = fakeRes();
  const r = m.exchangeLegacy({ headers: { authorization: `Bearer ${legacy}` } }, res);
  assert.equal(r.ok, true);
  const row = store.db.prepare('SELECT hard_expires_at, expires_at FROM auth_sessions').get();
  assert.equal(row.hard_expires_at, exp * 1000);
  assert.ok(row.expires_at <= exp * 1000);
  // token novo (com sid) não pode ser "trocado": senão renovaria token vazado indefinidamente
  assert.equal(m.exchangeLegacy({ headers: { authorization: `Bearer ${r.token}` } }, fakeRes()).ok, false);
  const off = manager({ now: () => Date.now(), allowLegacyTokens: false });
  const fresh = () => ({ headers: { authorization: `Bearer ${legacy}` } }); // resolve() guarda o resultado em req._auth: requisição nova
  assert.equal(off.m.resolve(fresh()), null);
  assert.equal(off.m.exchangeLegacy(fresh(), fakeRes()).reason, 'disabled');
});

test('csrfGuard: com cookie, método que altera estado exige Origin da plataforma; Bearer e GET passam', () => {
  const allowed = new Set(['https://app.exemplo.com']);
  let cookies = true;
  const g = csrfGuard({ allowedOrigins: allowed, hasSessionCookies: () => cookies });
  const run = (req) => { let out = 'next'; g({ protocol: 'https', originalUrl: '/api/x', ...req }, { status(c) { out = c; return { json() {} }; } }, () => {}); return out === 'next' ? 'next' : out; };
  // next() não muda `out`; 403 sim
  const pass = (req) => { let called = false; let code = null; g({ protocol: 'https', originalUrl: '/api/x', ...req }, { status(c) { code = c; return { json() {} }; } }, () => { called = true; }); return called ? 'ok' : code; };
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', origin: 'https://app.exemplo.com' } }), 'ok');
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', origin: 'https://parceiro.com' } }), 403);
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', origin: 'https://meusite.exemplo.com' } }), 403, 'subdomínio de cliente é same-site mas NÃO é da plataforma');
  assert.equal(pass({ method: 'DELETE', headers: { host: 'app.exemplo.com', origin: 'null' } }), 403);
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', 'sec-fetch-site': 'same-site' } }), 403);
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', 'sec-fetch-site': 'same-origin' } }), 'ok');
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com' } }), 'ok', 'cliente sem navegador');
  assert.equal(pass({ method: 'GET', headers: { host: 'app.exemplo.com', origin: 'https://evil.com' } }), 'ok');
  cookies = false;
  assert.equal(pass({ method: 'POST', headers: { host: 'app.exemplo.com', origin: 'https://evil.com' } }), 'ok', 'sem cookie não há o que forjar');
  void run; void addUser;
});
