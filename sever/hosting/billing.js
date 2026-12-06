// Cobrança diária (em USD) — roda SÓ no worker (worker.js). O web não cobra nada.
//
// Garantias (cada uma é testada em test/billing.test.mjs):
//  * Idempotente por (usuário, período): reiniciar o worker, rodar dois workers ou chamar duas vezes
//    no mesmo dia NÃO debita duas vezes (UNIQUE em billing_history + ref único no ledger).
//  * Cada usuário é cobrado numa transação SQLite: débito, congelamento dos sites e histórico
//    entram juntos ou não entram. Um crash no meio nunca deixa saldo debitado sem registro.
//  * Nada fica só em memória: reiniciar o processo não perde estado.
import { PLAN_ALIASES, planPriceUsdPerDay } from './plans.js';
import { toNano, fromNano } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Chave do período: "YYYY-MM-DD" (UTC) no modo normal; em testes com intervalo < 1 dia, o início do balde. */
export function periodKey(now, intervalMs = DAY_MS) {
  const d = new Date(now);
  if (intervalMs >= DAY_MS) return d.toISOString().slice(0, 10);
  return new Date(Math.floor(d.getTime() / intervalMs) * intervalMs).toISOString();
}

export function runBillingCycle(store, {
  now = new Date(),
  intervalMs = DAY_MS,
  frozenDeleteAfterDays = 7,
  historyMaxDays = 90,
  log = console.log,
} = {}) {
  const { db, tx } = store;
  const period = periodKey(now, intervalMs);
  const stamp = new Date(now).toISOString();

  const q = {
    users: db.prepare('SELECT user_id, plan, balance_nano FROM users'),
    done: db.prepare('SELECT 1 FROM billing_history WHERE user_id = ? AND period = ?'),
    published: db.prepare(
      `SELECT site_id FROM sites
       WHERE user_id = ? AND status NOT IN ('frozen', 'expired') AND COALESCE(json_extract(data, '$.gatewayDomain'), '') <> ''`
    ),
    setBalance: db.prepare('UPDATE users SET balance_nano = ?, updated_at = ? WHERE user_id = ?'),
    ledger: db.prepare(
      "INSERT INTO ledger (user_id, ref, kind, amount_nano, balance_after_nano, created_at) VALUES (?, ?, 'debit', ?, ?, ?)"
    ),
    freeze: db.prepare("UPDATE sites SET status = 'frozen', frozen_at = COALESCE(frozen_at, ?) WHERE site_id = ?"),
    history: db.prepare('INSERT INTO billing_history (user_id, period, data) VALUES (?, ?, ?)'),
  };

  // Cobra UM usuário no período. Tudo ou nada.
  const chargeUser = tx((userId) => {
    if (q.done.get(userId, period)) return { skipped: true };

    const u = db.prepare('SELECT plan, balance_nano FROM users WHERE user_id = ?').get(userId);
    if (!u) return { skipped: true };
    const plan = PLAN_ALIASES[u.plan] || u.plan || 'free';
    const perDay = planPriceUsdPerDay(plan);
    const sitesNow = q.published.all(userId);
    const entry = { date: period, plan, sitesCount: sitesNow.length, costUsd: 0, balanceAfter: fromNano(u.balance_nano), status: 'ok' };

    // Free, ou sem site publicado: só registra o dia (a linha do tempo do painel não fica com buraco).
    if (perDay <= 0 || sitesNow.length === 0) {
      q.history.run(userId, period, JSON.stringify(entry));
      return { charged: false };
    }

    // A cobrança é por CONTA (assinatura do plano), não por site.
    const cost = toNano(perDay);
    entry.costUsd = +perDay.toFixed(9);

    if (u.balance_nano >= cost) {
      const after = u.balance_nano - cost;
      q.setBalance.run(after, stamp, userId);
      q.ledger.run(userId, `bill:${userId}:${period}`, cost, after, stamp);
      entry.balanceAfter = fromNano(after);
      q.history.run(userId, period, JSON.stringify(entry));
      return { charged: true, cost };
    }

    // Saldo insuficiente: zera o que tinha e congela os sites publicados.
    if (u.balance_nano > 0) {
      q.ledger.run(userId, `bill:${userId}:${period}`, u.balance_nano, 0, stamp);
      q.setBalance.run(0, stamp, userId);
    }
    for (const s of sitesNow) q.freeze.run(stamp, s.site_id);
    entry.balanceAfter = 0;
    entry.status = u.balance_nano > 0 ? 'insufficient_partial' : 'frozen';
    q.history.run(userId, period, JSON.stringify(entry));
    return { charged: false, frozen: sitesNow.length };
  });

  const result = { period, users: 0, charged: 0, frozenSites: 0, skipped: 0, expired: 0, errors: 0 };
  for (const { user_id } of q.users.all()) {
    result.users++;
    try {
      const r = chargeUser(user_id);
      if (r.skipped) result.skipped++;
      if (r.charged) result.charged++;
      if (r.frozen) { result.frozenSites += r.frozen; log(`🧊 ${r.frozen} site(s) do usuário ${user_id} congelados — saldo insuficiente.`); }
    } catch (e) {
      // Um usuário com problema não trava os outros; ele será tentado de novo no próximo ciclo (idempotente).
      result.errors++;
      log(`[billing] falha ao cobrar ${user_id}: ${e.message}`);
    }
  }

  // Congelado há mais de N dias vira 'expired'; o web apaga os arquivos (ele sabe falar com o gateway).
  const cutoff = new Date(new Date(now).getTime() - frozenDeleteAfterDays * DAY_MS).toISOString();
  result.expired = db.prepare(
    "UPDATE sites SET status = 'expired' WHERE status = 'frozen' AND frozen_at IS NOT NULL AND frozen_at <= ?"
  ).run(cutoff).changes;

  // Histórico: só os últimos N dias.
  const oldest = new Date(new Date(now).getTime() - historyMaxDays * DAY_MS).toISOString().slice(0, 10);
  db.prepare('DELETE FROM billing_history WHERE period < ?').run(oldest);

  return result;
}
