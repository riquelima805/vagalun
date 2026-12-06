import test from 'node:test';
import assert from 'node:assert/strict';
import { open, tmpDbFile, addUser, addSite } from './helpers.mjs';
import { runBillingCycle } from '../billing.js';
import { planPriceUsdPerDay } from '../plans.js';

const D = (s) => new Date(s);
const run = (store, now, extra = {}) => runBillingCycle(store, { now: D(now), log: () => {}, ...extra });
const perDay = planPriceUsdPerDay('pro');

function scenario(balance = 1, plan = 'pro') {
  const file = tmpDbFile();
  const web = open(file);
  const u = addUser(web, { plan });
  addSite(web, u.userId, { siteId: 's1' });
  if (balance) web.credit(u.userId, balance, 'seed');
  return { file, web, u, worker: open(file, { loadMaps: false }) };
}

test('debita 1x por dia, mesmo rodando várias vezes no mesmo dia', () => {
  const { u, worker } = scenario(1);
  run(worker, '2026-11-29T01:00:00Z'); run(worker, '2026-11-29T09:00:00Z'); run(worker, '2026-11-29T23:59:00Z');
  assert.ok(Math.abs(u.balance - (1 - perDay)) < 1e-8);
  run(worker, '2026-11-30T00:10:00Z');
  assert.ok(Math.abs(u.balance - (1 - 2 * perDay)) < 1e-8);
});

test('REINÍCIO: processo novo no mesmo dia não cobra de novo (o bug do setTimeout de boot)', () => {
  const { file, u } = scenario(1);
  for (let i = 0; i < 4; i++) { const w = open(file, { loadMaps: false }); run(w, '2026-11-29T10:00:00Z'); w.close(); }
  assert.ok(Math.abs(u.balance - (1 - perDay)) < 1e-8);
});

test('DOIS workers ao mesmo tempo: cobra uma vez só', () => {
  const { file, u } = scenario(1);
  const a = open(file, { loadMaps: false }), b = open(file, { loadMaps: false });
  run(a, '2026-11-29T10:00:00Z'); run(b, '2026-11-29T10:00:01Z');
  assert.ok(Math.abs(u.balance - (1 - perDay)) < 1e-8);
  assert.equal(a.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='debit'").get().n, 1);
});

test('saldo insuficiente: zera, congela os sites e registra; recarga descongela', () => {
  const { u, worker, web } = scenario(0);
  const site = web.sites.get('s1');
  run(worker, '2026-11-29T10:00:00Z');
  assert.equal(u.balance, 0);
  assert.equal(site.status, 'frozen');
  assert.equal(worker.getBillingHistory(u.userId, 10)[0].status, 'frozen');
  worker.credit(u.userId, 1, 'stripe:recarga');
  assert.equal(site.status, 'ready');
  assert.equal(site.frozenAt, undefined);
});

test('saldo parcial: debita o que tinha (status insufficient_partial)', () => {
  const { u, worker } = scenario(perDay / 2);
  run(worker, '2026-11-29T10:00:00Z');
  assert.equal(u.balance, 0);
  assert.equal(worker.getBillingHistory(u.userId, 1)[0].status, 'insufficient_partial');
});

test('free e usuário sem site publicado: só registra o dia, não debita', () => {
  const { u, worker } = scenario(1, 'free');
  run(worker, '2026-11-29T10:00:00Z');
  assert.equal(u.balance, 1);
  assert.equal(worker.getBillingHistory(u.userId, 1)[0].costUsd, 0);
});

test('congelado há mais de N dias vira expired; o web lista pra apagar', () => {
  const { worker, web } = scenario(0);
  run(worker, '2026-11-01T10:00:00Z', { frozenDeleteAfterDays: 7 });
  assert.equal(web.sites.get('s1').status, 'frozen');
  const r = run(worker, '2026-11-10T10:00:00Z', { frozenDeleteAfterDays: 7 });
  assert.equal(r.expired, 1);
  assert.deepEqual(web.listExpiredSiteIds(), ['s1']);
});

test('histórico antigo é podado', () => {
  const { u, worker } = scenario(1);
  run(worker, '2026-01-01T10:00:00Z'); run(worker, '2026-11-29T10:00:00Z', { historyMaxDays: 90 });
  assert.deepEqual(worker.getBillingHistory(u.userId, 100).map((h) => h.date), ['2026-11-29']);
});

test('pagamento Solana de plano: confirmar 2x (web + worker) credita 1x o USD do pedido e ativa o plano', () => {
  const { file, u, web } = scenario(0, 'free');
  // pedido: plano pro = US$ 2, cotação travada em US$ 100/SOL => 0.02 SOL
  web.createPayment({ id: 'p1', userId: u.userId, method: 'solana', reference: 'ref1', recipient: 'T', amountUsd: 2, solUsdRate: 100, solanaAmount: 0.02, plan: 'pro', createdAt: new Date() });
  const worker = open(file, { loadMaps: false });
  const r1 = web.completeSolanaPayment('p1', 'sigA');
  const r2 = worker.completeSolanaPayment('p1', 'sigA');
  assert.equal(r1.applied, true); assert.equal(r2.applied, false);
  assert.equal(u.balance, 2, 'credita o USD do pedido, não o SOL');
  assert.equal(u.plan, 'pro');
  assert.equal(web.getPayment('p1').status, 'completed');
  assert.equal(web.listPendingPayments({ method: 'solana', maxAgeMs: 1e9 }).length, 0);
});

test('recarga Solana credita o USD pedido; mesma assinatura não confirma dois pagamentos', () => {
  const { u, web } = scenario(0, 'free');
  const mk = (id) => web.createPayment({ id, userId: u.userId, method: 'solana', reference: id, amountUsd: 20, solUsdRate: 200, solanaAmount: 0.1, plan: null, createdAt: new Date() });
  mk('r1'); mk('r2');
  web.completeSolanaPayment('r1', 'sigX');
  assert.equal(u.balance, 20);
  assert.equal(u.plan, 'free');
  assert.throws(() => web.completeSolanaPayment('r2', 'sigX'), /UNIQUE/);
  assert.equal(u.balance, 20);
  assert.equal(web.getPayment('r2').status, 'pending'); // rollback: continua pendente
});

test('pedido sem amountUsd não confirma (nunca credita valor indefinido)', () => {
  const { u, web } = scenario(0, 'free');
  web.createPayment({ id: 'old', userId: u.userId, method: 'solana', reference: 'o', solanaAmount: 1, createdAt: new Date() });
  assert.throws(() => web.completeSolanaPayment('old', 'sigZ'), /sem amountUsd/);
  assert.equal(u.balance, 0);
});

test('trocar de plano pelo saldo: exige saldo de 1 dia; descongela ao entrar', () => {
  const { u, web } = scenario(0, 'free');
  const bad = web.changePlan(u.userId, 'pro');
  assert.equal(bad.ok, false); assert.equal(bad.reason, 'INSUFFICIENT_BALANCE');
  web.credit(u.userId, 5, 'stripe:x');
  assert.deepEqual(web.changePlan(u.userId, 'pro'), { ok: true, plan: 'pro' });
  assert.equal(u.plan, 'pro');
  assert.equal(web.changePlan(u.userId, 'free').ok, true);   // voltar pro free sempre pode
  assert.equal(web.changePlan(u.userId, 'inexistente').reason, 'INVALID_PLAN');
});

test('tudo em USD: pro custa US$ 2/mês = US$ 0,0667/dia e o histórico mostra costUsd', () => {
  const { u, worker } = scenario(1);
  run(worker, '2026-11-29T10:00:00Z');
  const h = worker.getBillingHistory(u.userId, 1)[0];
  assert.ok(Math.abs(h.costUsd - 2 / 30) < 1e-8);
  assert.equal(h.costSol, undefined);
});
