// Sobe o server.js de verdade (porta aleatória, SQLite temporário) e ataca por HTTP.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { buildZip } from './zipBuilder.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 4100 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
let proc; let log = '';

before(async () => {
  proc = spawn('node', ['server.js'], {
    cwd: root,
    env: { PATH: process.env.PATH, PORT: String(port), HOSTING_INTERNAL_TOKEN: 'tok-e2e-0123456789abcdef', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
      HOSTING_DB_FILE: path.join(tmp, 'e2e.sqlite'), REQUIRE_EMAIL_VERIFICATION: 'false',
      PUBLIC_BASE_DOMAIN: 'vagalun.test', GATEWAY_BASE_DOMAIN: 'vagalun.test', CLIENT_URL: 'https://vagalun.test',
      STRIPE_SECRET_KEY: 'sk_test_dummy', SOL_USD_FALLBACK: '100', TRUST_PROXY: '1', ZIP_MAX_UNCOMPRESSED_MB: '1', CORS_ORIGINS: 'https://painel.parceiro.com' },
  });
  proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('servidor não subiu:\n' + log);
});
after(() => { proc?.kill('SIGTERM'); });

const J = (path_, body, headers = {}) => fetch(base + path_, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('health usa o SQLite', async () => {
  const j = await (await fetch(`${base}/health`)).json();
  assert.equal(j.status, 'ok'); assert.equal(j.db, 'sqlite');
});

test('helmet na plataforma; NÃO nos sites de clientes', async () => {
  const plat = await fetch(`${base}/health`);
  assert.equal(plat.headers.get('x-content-type-options'), 'nosniff');
  assert.match(plat.headers.get('content-security-policy') || '', /default-src 'self'/);
  // fetch() não deixa trocar o Host; usa http cru para simular acesso ao site de um cliente
  const tenantHeaders = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/', headers: { host: 'meusite.vagalun.test' } }, (res) => { res.resume(); resolve(res.headers); }).on('error', reject));
  assert.equal(tenantHeaders['content-security-policy'], undefined);
  assert.equal(tenantHeaders['x-frame-options'], undefined);
});

test('CORS: origem da lista passa; origem estranha não recebe cabeçalho; entrega pública fica aberta', async () => {
  const ok = await fetch(`${base}/api/billing/plans`, { headers: { origin: 'https://painel.parceiro.com' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://painel.parceiro.com');
  const own = await fetch(`${base}/api/billing/plans`, { headers: { origin: 'https://vagalun.test' } });
  assert.equal(own.headers.get('access-control-allow-origin'), 'https://vagalun.test');
  const bad = await fetch(`${base}/api/billing/plans`, { headers: { origin: 'https://evil.example' } });
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(`${base}/api/auth/login`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const pub = await fetch(`${base}/p2p/abc`, { headers: { origin: 'https://qualquer.site' } });
  assert.equal(pub.headers.get('access-control-allow-origin'), '*');
});

test('cadastro valida e-mail/senha e normaliza e-mail; login funciona', async () => {
  assert.equal((await J('/api/auth/register', { email: 'x', password: '12345678' })).status, 400);
  assert.equal((await J('/api/auth/register', { email: 'a@b.com', password: 'curta' })).status, 400);
  const r = await J('/api/auth/register', { email: ' Ana@Teste.com ', password: 'senhaforte1', name: 'Ana' });
  assert.equal(r.status, 200);
  assert.equal((await J('/api/auth/register', { email: 'ana@teste.com', password: 'senhaforte1' })).status, 400, 'duplicado por caixa');
  const l = await J('/api/auth/login', { email: 'ANA@teste.com', password: 'senhaforte1' });
  assert.equal(l.status, 200); assert.ok((await l.json()).token);
});

test('login: força bruta por e-mail trava com 429 (e o IP-limit não é o que pegou)', async () => {
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await J('/api/auth/login', { email: 'vitima@x.com', password: 'errada123' })).status);
  assert.deepEqual(codes.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(codes[5], 429);
  const r = await J('/api/auth/login', { email: 'vitima@x.com', password: 'errada123' });
  assert.match((await r.json()).error, /Muitas tentativas/);
});

test('webhook Stripe sem STRIPE_WEBHOOK_SECRET é recusado (não aceita pagamento forjado)', async () => {
  const r = await fetch(`${base}/api/billing/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_x', metadata: { userId: 'x', amountUsd: '999' } } } }) });
  assert.equal(r.status, 400);
});

// Cada usuário de teste vem de um "IP" diferente (TRUST_PROXY=1): o limite de cadastro é por IP.
async function login(email) {
  const ip = { 'x-forwarded-for': `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
  await J('/api/auth/register', { email, password: 'senhaforte1', name: 'T' }, ip);
  return (await (await J('/api/auth/login', { email, password: 'senhaforte1' }, ip)).json()).token;
}
const upload = (token, siteId, buf) => {
  const fd = new FormData(); fd.append('file', new Blob([buf]), 'site.zip');
  return fetch(`${base}/api/sites/${siteId}/upload`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd });
};

test('upload de ZIP malicioso é recusado ANTES de tocar o disco; limite de uploads vale', async () => {
  const token = await login('up@teste.com');
  const site = await (await J('/api/sites', { name: 's' }, { authorization: `Bearer ${token}` })).json();
  const sitesDir = path.join(root, 'sites');

  const trav = await upload(token, site.siteId, buildZip([{ name: 'index.html', data: 'x' }, { name: '../../../pwn.txt', data: 'pwn' }]));
  assert.equal(trav.status, 400);
  assert.equal((await trav.json()).code, 'PATH_TRAVERSAL');
  assert.equal(fs.existsSync(path.join(root, 'pwn.txt')), false);
  assert.equal(fs.existsSync(path.join(sitesDir, 'pwn.txt')), false);
  assert.deepEqual(fs.readdirSync(path.join(sitesDir, site.siteId)), [], 'pasta do site continua vazia');

  const notZip = await upload(token, site.siteId, Buffer.from('<?php system($_GET[0]); ?>'));
  assert.equal(notZip.status, 400);

  // teto global de descompactação (ZIP_MAX_UNCOMPRESSED_MB=1 neste teste): 5 MB → 413, sem gravar
  const big = await upload(token, site.siteId, buildZip([{ name: 'a.bin', data: Buffer.alloc(5 * 1024 * 1024, 1) }]));
  assert.equal(big.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(sitesDir, site.siteId)), []);

  // rate limit de upload (20 / 10 min por usuário): já gastamos 3
  let last;
  for (let i = 0; i < 20; i++) last = await upload(token, site.siteId, Buffer.from('nao e zip'));
  assert.equal(last.status, 429);
});

test('/files/extract e demais rotas exigem login', async () => {
  const r = await J('/api/sites/x/files/extract', { path: 'a.zip' });
  assert.equal(r.status, 401);
});

test('planos em USD, free generoso', async () => {
  const j = await (await fetch(`${base}/api/billing/plans`)).json();
  assert.equal(j.currency, 'USD');
  assert.equal(j.plans.pro.priceUsd, 2);
  assert.ok(j.plans.free.storageMB >= 100);
});

test('recarga em SOL: valor em USD, cotação travada, mínimo/máximo; plano pelo saldo exige saldo', async () => {
  const token = await login('rec@teste.com');
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await J('/api/billing/solana/recharge', { amountUsd: 0.2 }, auth)).status, 400);
  assert.equal((await J('/api/billing/solana/recharge', { amountUsd: 999999 }, auth)).status, 400);
  const r = await J('/api/billing/solana/recharge', { amountUsd: 20 }, auth);
  assert.equal(r.status, 200);
  const o = await r.json();
  assert.equal(o.amountUsd, 20); assert.equal(o.solUsdRate, 100); assert.equal(o.solanaAmount, 0.2);
  assert.ok(o.qrCodeImage.startsWith('data:image'));
  const buy = await J('/api/billing/solana', { plan: 'pro' }, auth);
  assert.equal((await buy.json()).solanaAmount, 0.02);          // US$ 2 / US$ 100 por SOL
  const sw = await J('/api/billing/plan', { plan: 'pro' }, auth);
  assert.equal(sw.status, 402);                                  // sem saldo ainda
  assert.equal((await J('/api/billing/plan', { plan: 'nope' }, auth)).status, 400);
});

test('/internal/delivery-charge: exige o token interno e valida o lote', async () => {
  const body = JSON.stringify({ batchId: 'e2e-1', items: [{ domain: 'x', files: { naoEhVideo: 1000 } }] });
  const call = (headers, b = body) => fetch(`${base}/internal/delivery-charge`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: b });
  assert.equal((await call({})).status, 401);
  assert.equal((await call({ authorization: 'Bearer errado' })).status, 401);
  const ok = await call({ authorization: 'Bearer tok-e2e-0123456789abcdef' });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).results.map((r) => [r.chargedUsd, r.reason]), [[0, 'not-billable']]);
  const bad = await call({ authorization: 'Bearer tok-e2e-0123456789abcdef' }, JSON.stringify({ batchId: '../x', items: [] }));
  assert.equal(bad.status, 400);
});
