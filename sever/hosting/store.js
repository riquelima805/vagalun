// Camada de persistência do hosting sobre SQLite (substitui data/db.json).
//
// Dois jeitos de acesso, de propósito:
//  1) users / sites / videos continuam sendo "Map" em memória (o resto do server.js, aiGenerate.js e
//     siteUpload.js não precisa mudar). Mas agora cada set()/delete() vai direto pro banco, e
//     saveDB() = store.save() grava, numa única transação, só as linhas que realmente mudaram.
//  2) Dinheiro e estado de cobrança NÃO vivem no objeto em memória. user.balance, user.plan,
//     site.status e site.frozenAt são "propriedades-espelho": ler/escrever vai pro SQLite na hora.
//     Assim o worker de cobrança (outro processo) e o web enxergam sempre o mesmo valor, e o
//     saveDB() do web nunca sobrescreve um saldo que o worker acabou de debitar.
//     Pagamentos, livro-razão e histórico de cobrança são acessados só por funções (sem cache).
import { openDatabase, runMigrations } from './db.js';
import { PLANS, PLAN_ALIASES, planPriceUsdPerDay } from './plans.js';

// Todo valor em dinheiro do sistema é USD. Guardado como inteiro em "nano-USD" (1 USD = 1e9).
export const NANO = 1e9;
export const toNano = (units) => Math.round(Number(units || 0) * NANO);
export const fromNano = (nano) => (nano || 0) / NANO;
const nowIso = () => new Date().toISOString();

function hasAccessor(obj, prop) {
  const d = Object.getOwnPropertyDescriptor(obj, prop);
  return !!(d && (d.get || d.set));
}

// JSON do objeto SEM os campos que vivem em colunas próprias (e sem disparar os getters-espelho).
function serializeWithout(obj, skip) {
  const copy = {};
  for (const k of Object.keys(obj)) if (!skip.has(k)) copy[k] = obj[k];
  return JSON.stringify(copy);
}

class PersistentMap extends Map {
  constructor(spec, log) {
    super();
    this.spec = spec;
    this.log = log;
    this.snap = new Map(); // chave -> último JSON gravado (detecta o que mudou)
  }

  loadRows(rows) {
    for (const row of rows) {
      const [key, value] = this.spec.fromRow(row);
      this.spec.attach(value);
      Map.prototype.set.call(this, key, value);
      this.snap.set(key, this.spec.serialize(value));
    }
  }

  set(key, value) {
    this.spec.upsert(key, value);   // grava já: um crash logo depois não perde o registro
    this.spec.attach(value);
    this.snap.set(key, this.spec.serialize(value));
    return super.set(key, value);
  }

  delete(key) {
    const had = super.has(key);
    if (had) this.spec.remove(key);
    this.snap.delete(key);
    return super.delete(key);
  }

  clear() { throw new Error('PersistentMap.clear() não é permitido'); }

  /** Grava só o que mudou. Linha que sumiu do banco (apagada por outro processo) NÃO é recriada. */
  flush() {
    let written = 0;
    for (const [key, value] of [...this.entries()]) {
      const json = this.spec.serialize(value);
      if (json === this.snap.get(key)) continue;
      if (this.spec.update(key, value, json)) {
        this.snap.set(key, json);
        written++;
      } else {
        this.log(`[store] ${this.spec.name} ${key} não existe mais no banco; removido da memória.`);
        super.delete(key);
        this.snap.delete(key);
      }
    }
    return written;
  }
}

export function openStore({ file, migrationsDir, log = console.log, loadMaps = true }) {
  const db = openDatabase(file);
  runMigrations(db, migrationsDir, log);

  // Transação que já pega o lock de escrita no início (evita SQLITE_BUSY_SNAPSHOT ao subir de leitura pra escrita).
  const tx = (fn) => { const t = db.transaction(fn); return (...args) => t.immediate(...args); };

  const q = {
    userBalance: db.prepare('SELECT balance_nano FROM users WHERE user_id = ?'),
    userPlan: db.prepare('SELECT plan FROM users WHERE user_id = ?'),
    setPlan: db.prepare('UPDATE users SET plan = ? WHERE user_id = ?'),
    siteState: db.prepare('SELECT status, frozen_at FROM sites WHERE site_id = ?'),
    setSiteStatus: db.prepare('UPDATE sites SET status = ? WHERE site_id = ?'),
    setSiteFrozenAt: db.prepare('UPDATE sites SET frozen_at = ? WHERE site_id = ?'),
    frozenCount: db.prepare("SELECT COUNT(*) AS n FROM sites WHERE user_id = ? AND status = 'frozen'"),
    unfreeze: db.prepare("UPDATE sites SET status = 'ready', frozen_at = NULL WHERE user_id = ? AND status = 'frozen'"),
    addBalance: db.prepare('UPDATE users SET balance_nano = balance_nano + ?, updated_at = ? WHERE user_id = ?'),
    subBalance: db.prepare('UPDATE users SET balance_nano = balance_nano - ?, updated_at = ? WHERE user_id = ?'),
    ledgerByRef: db.prepare('SELECT amount_nano FROM ledger WHERE ref = ?'),
    debitedSince: db.prepare(
      "SELECT COALESCE(SUM(amount_nano), 0) AS n FROM ledger WHERE user_id = ? AND kind = 'debit' AND ref LIKE ? AND created_at >= ?"
    ),
    insertLedger: db.prepare(
      'INSERT OR IGNORE INTO ledger (user_id, ref, kind, amount_nano, balance_after_nano, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ),
  };

  // ---------- users ----------
  const USER_COLUMNS = new Set(['balance', 'plan']);
  const usersSpec = {
    name: 'users',
    fromRow: (row) => { const u = JSON.parse(row.data); return [u.email ?? row.email, u]; },
    serialize: (u) => serializeWithout(u, USER_COLUMNS),
    attach(u) {
      if (hasAccessor(u, 'balance')) return;
      Object.defineProperty(u, 'balance', {
        enumerable: true, configurable: true,
        get() { return fromNano(q.userBalance.get(u.userId)?.balance_nano); },
        set() { throw new Error('user.balance é somente leitura: use store.credit() ou o worker de cobrança.'); },
      });
      Object.defineProperty(u, 'plan', {
        enumerable: true, configurable: true,
        get() { return q.userPlan.get(u.userId)?.plan ?? 'free'; },
        set(v) { q.setPlan.run(v, u.userId); },
      });
    },
    upsert(key, u) {
      const plain = !hasAccessor(u, 'balance');
      const plan = plain ? (u.plan || 'free') : 'free';
      const balanceNano = plain ? toNano(u.balance) : 0;
      db.prepare(
        `INSERT INTO users (user_id, email, plan, balance_nano, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, data = excluded.data, updated_at = ?`
      ).run(u.userId, u.email, plan, balanceNano, usersSpec.serialize(u), nowIso());
    },
    update(key, u, json) {
      return db.prepare('UPDATE users SET email = ?, data = ?, updated_at = ? WHERE user_id = ?')
        .run(u.email, json, nowIso(), u.userId).changes > 0;
    },
    remove(key) { db.prepare('DELETE FROM users WHERE email = ?').run(key); },
  };

  // ---------- sites ----------
  const SITE_COLUMNS = new Set(['status', 'frozenAt']);
  const sitesSpec = {
    name: 'sites',
    fromRow: (row) => [row.site_id, JSON.parse(row.data)],
    serialize: (s) => serializeWithout(s, SITE_COLUMNS),
    attach(s) {
      if (hasAccessor(s, 'status')) return;
      Object.defineProperty(s, 'status', {
        enumerable: true, configurable: true,
        get() { return q.siteState.get(s.siteId)?.status ?? 'ready'; },
        set(v) { q.setSiteStatus.run(v, s.siteId); },
      });
      Object.defineProperty(s, 'frozenAt', {
        enumerable: true, configurable: true,
        get() { return q.siteState.get(s.siteId)?.frozen_at ?? undefined; },
        set(v) { q.setSiteFrozenAt.run(v ? String(v) : null, s.siteId); },
      });
    },
    upsert(key, s) {
      const plain = !hasAccessor(s, 'status');
      db.prepare(
        `INSERT INTO sites (site_id, user_id, status, frozen_at, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site_id) DO UPDATE SET user_id = excluded.user_id, data = excluded.data, updated_at = ?`
      ).run(s.siteId, s.userId, plain ? (s.status || 'ready') : 'ready', plain ? (s.frozenAt || null) : null, sitesSpec.serialize(s), nowIso());
    },
    update(key, s, json) {
      return db.prepare('UPDATE sites SET user_id = ?, data = ?, updated_at = ? WHERE site_id = ?')
        .run(s.userId, json, nowIso(), s.siteId).changes > 0;
    },
    remove(key) { db.prepare('DELETE FROM sites WHERE site_id = ?').run(key); },
  };

  // ---------- videos ----------
  const videosSpec = {
    name: 'videos',
    fromRow: (row) => [row.file_id, JSON.parse(row.data)],
    serialize: (v) => JSON.stringify(v),
    attach() {},
    upsert(key, v) {
      db.prepare(
        `INSERT INTO videos (file_id, data) VALUES (?, ?)
         ON CONFLICT(file_id) DO UPDATE SET data = excluded.data, updated_at = ?`
      ).run(key, JSON.stringify(v), nowIso());
    },
    update(key, v, json) {
      return db.prepare('UPDATE videos SET data = ?, updated_at = ? WHERE file_id = ?').run(json, nowIso(), key).changes > 0;
    },
    remove(key) { db.prepare('DELETE FROM videos WHERE file_id = ?').run(key); },
  };

  const users = new PersistentMap(usersSpec, log);
  const sites = new PersistentMap(sitesSpec, log);
  const videos = new PersistentMap(videosSpec, log);

  if (loadMaps) {
    users.loadRows(db.prepare('SELECT user_id, email, data FROM users').all());
    sites.loadRows(db.prepare('SELECT site_id, data FROM sites').all());
    videos.loadRows(db.prepare('SELECT file_id, data FROM videos').all());
    log(`💾 SQLite carregado: ${users.size} usuário(s), ${sites.size} site(s)`);
  }

  /** Substitui o antigo saveDB(): uma transação, só linhas alteradas. */
  const save = tx(() => users.flush() + sites.flush() + videos.flush());

  // ---------- dinheiro: tudo em transação, tudo idempotente por `ref` ----------

  // Descongela os sites do usuário se o saldo já cobre a cobrança. Chamar DENTRO de uma transação.
  function unfreezeIfSolventInTx(userId) {
    if (q.frozenCount.get(userId).n === 0) return 0;
    const perDay = planPriceUsdPerDay(q.userPlan.get(userId)?.plan);
    const balance = fromNano(q.userBalance.get(userId)?.balance_nano);
    if (perDay > 0 && balance < perDay * q.frozenCount.get(userId).n) return 0;
    return q.unfreeze.run(userId).changes;
  }

  // Credita `units` ao saldo. `ref` único: repetir o mesmo ref (retry do Stripe, web + worker
  // confirmando o mesmo pagamento) NÃO credita de novo. Chamar DENTRO de uma transação.
  function creditInTx(userId, units, ref, { plan } = {}) {
    const nano = toNano(units);
    if (!(nano > 0)) throw new Error(`crédito inválido (${units}) para ${ref}`);
    if (plan && !PLANS[PLAN_ALIASES[plan] || plan]) throw new Error(`plano inválido: ${plan}`);
    const row = q.userBalance.get(userId);
    if (!row) throw new Error(`usuário ${userId} não existe (ref ${ref})`);
    const balanceAfter = row.balance_nano + nano;
    const ins = q.insertLedger.run(userId, ref, 'credit', nano, balanceAfter, nowIso());
    if (ins.changes === 0) return { applied: false, duplicate: true, balance: fromNano(row.balance_nano) };
    q.addBalance.run(nano, nowIso(), userId);
    if (plan) q.setPlan.run(plan, userId);
    unfreezeIfSolventInTx(userId);
    return { applied: true, duplicate: false, balance: fromNano(balanceAfter) };
  }

  const credit = tx(creditInTx);

  // Debita até `units` do saldo, sem nunca deixá-lo negativo. `ref` único: repetir o mesmo ref (retry do
  // gateway com o mesmo batchId) NÃO debita de novo e devolve o valor já debitado na 1ª vez.
  // `maxUnits` é um teto (ex.: gasto diário). Registra o débito no ledger mesmo quando o valor é 0, para o
  // ref ficar "queimado" e a repetição devolver 0. Chamar DENTRO de uma transação.
  function debitUpToInTx(userId, units, ref, { maxUnits = Infinity } = {}) {
    const want = toNano(units);
    if (!(want >= 0)) throw new Error(`débito inválido (${units}) para ${ref}`);
    const row = q.userBalance.get(userId);
    if (!row) throw new Error(`usuário ${userId} não existe (ref ${ref})`);
    const dup = q.ledgerByRef.get(ref);
    if (dup) return { applied: false, duplicate: true, chargedUsd: fromNano(dup.amount_nano), balance: fromNano(row.balance_nano) };
    const cap = Number.isFinite(maxUnits) ? Math.max(0, toNano(maxUnits)) : Infinity;
    const nano = Math.max(0, Math.min(want, row.balance_nano, cap));
    const after = row.balance_nano - nano;
    q.insertLedger.run(userId, ref, 'debit', nano, after, nowIso());
    if (nano > 0) q.subBalance.run(nano, nowIso(), userId);
    return { applied: true, duplicate: false, chargedUsd: fromNano(nano), balance: fromNano(after) };
  }
  const debitUpTo = tx(debitUpToInTx);

  // Quanto o usuário já gastou desde `sinceIso` em débitos cujo ref começa com `prefix` (teto diário).
  const debitedUsdSince = (userId, prefix, sinceIso) =>
    fromNano(q.debitedSince.get(userId, `${prefix}%`, sinceIso).n);

  // ---------- pagamentos ----------
  const paymentFromRow = (row) => row && ({
    ...JSON.parse(row.data),
    status: row.status,
    signature: row.signature,
    confirmedAt: row.confirmed_at || undefined,
  });

  function createPayment(p) {
    db.prepare(
      `INSERT INTO payments (id, user_id, method, status, reference, created_at, data)
       VALUES (?, ?, ?, 'pending', ?, ?, ?)`
    ).run(p.id, p.userId, p.method, p.reference || null, new Date(p.createdAt || Date.now()).toISOString(), JSON.stringify(p));
    return getPayment(p.id);
  }

  function getPayment(id) {
    return paymentFromRow(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));
  }

  function listPendingPayments({ method, maxAgeMs }) {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    return db.prepare(
      "SELECT * FROM payments WHERE method = ? AND status = 'pending' AND created_at >= ? ORDER BY created_at"
    ).all(method, cutoff).map(paymentFromRow);
  }

  // Confirma um pagamento Solana E credita saldo/plano numa transação só.
  // O UPDATE condicional (status = 'pending') é o "claim": se web e worker confirmarem ao mesmo
  // tempo, só um vence e o outro recebe applied:false — sem crédito duplicado, sem estado pela metade.
  // Crédito = o USD combinado no pedido (payment.amountUsd, cotação travada), não o SOL bruto pago.
  const completeSolanaPayment = tx((id, signature) => {
    const row = db.prepare("SELECT data FROM payments WHERE id = ? AND status = 'pending'").get(id);
    if (!row) return { applied: false, payment: getPayment(id) };
    const amountUsd = JSON.parse(row.data).amountUsd;
    if (!(amountUsd > 0)) throw new Error(`pagamento ${id} sem amountUsd`);
    db.prepare("UPDATE payments SET status = 'completed', signature = ?, confirmed_at = ? WHERE id = ?")
      .run(signature, nowIso(), id);
    const payment = getPayment(id);
    const c = creditInTx(payment.userId, amountUsd, `solana:${id}`, { plan: payment.plan || undefined });
    return { applied: true, payment, credit: amountUsd, balance: c.balance };
  });

  // Troca de plano usando o SALDO (que é USD). Exige saldo pra pelo menos 1 dia do plano novo.
  // Quem chama (server.js) confere antes se os sites/armazenamento atuais cabem no plano novo.
  const changePlan = tx((userId, plan) => {
    const key = PLAN_ALIASES[plan] || plan;
    if (!PLANS[key]) return { ok: false, reason: 'INVALID_PLAN' };
    const row = q.userBalance.get(userId);
    if (!row) return { ok: false, reason: 'NO_USER' };
    const perDay = planPriceUsdPerDay(key);
    if (perDay > 0 && row.balance_nano < toNano(perDay)) return { ok: false, reason: 'INSUFFICIENT_BALANCE', neededUsd: perDay };
    q.setPlan.run(key, userId);
    unfreezeIfSolventInTx(userId);
    return { ok: true, plan: key };
  });

  // ---------- histórico de cobrança / ciclo de vida de sites ----------
  function getBillingHistory(userId, days) {
    return db.prepare('SELECT data FROM billing_history WHERE user_id = ? ORDER BY period DESC LIMIT ?')
      .all(userId, days).map((r) => JSON.parse(r.data)).reverse();
  }

  const listExpiredSiteIds = () => db.prepare("SELECT site_id FROM sites WHERE status = 'expired'").all().map((r) => r.site_id);

  // ---------- sessões de login (refresh token) ----------
  // Só SQL. A política (tempos, cookies, hash do token) mora em sessions.js. Tempos em epoch-ms.
  const sessionCreate = (s) => db.prepare(
    `INSERT INTO auth_sessions (id, user_id, refresh_hash, created_at, last_used_at, expires_at, hard_expires_at)
     VALUES (@id, @userId, @refreshHash, @now, @now, @expiresAt, @hardExpiresAt)`
  ).run(s);

  /**
   * Troca o refresh token. Devolve { status: 'ok', sid, userId } | { status: 'invalid' | 'expired' | 'reuse' }.
   *  - hash atual              => rotaciona (o anterior fica aceito por graceMs)
   *  - hash anterior, na janela => 2ª aba renovando junto: rotaciona de novo, sem punir
   *  - hash anterior, fora da janela => reuso (token roubado): revoga a sessão inteira
   */
  const sessionRotate = tx(({ presentedHash, newHash, now, idleMs, graceMs }) => {
    const cur = db.prepare('SELECT * FROM auth_sessions WHERE refresh_hash = ?').get(presentedHash);
    const prev = cur ? null : db.prepare('SELECT * FROM auth_sessions WHERE prev_hash = ?').get(presentedHash);
    const row = cur || prev;
    if (!row) return { status: 'invalid' };
    if (row.revoked_at) return { status: 'invalid' };
    if (prev && now - (row.rotated_at || 0) > graceMs) {
      db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?').run(now, row.id);
      return { status: 'reuse', sid: row.id, userId: row.user_id };
    }
    if (row.expires_at <= now || row.hard_expires_at <= now) return { status: 'expired' };
    const expiresAt = Math.min(now + idleMs, row.hard_expires_at);
    db.prepare(
      'UPDATE auth_sessions SET refresh_hash = ?, prev_hash = ?, rotated_at = ?, last_used_at = ?, expires_at = ? WHERE id = ?'
    ).run(newHash, presentedHash, now, now, expiresAt, row.id);
    return { status: 'ok', sid: row.id, userId: row.user_id, expiresAt };
  });

  const sessionIsActive = (sid, now = Date.now()) => {
    const r = db.prepare('SELECT user_id, expires_at, hard_expires_at, revoked_at FROM auth_sessions WHERE id = ?').get(sid);
    return !!r && !r.revoked_at && r.expires_at > now && r.hard_expires_at > now;
  };
  const sessionRevoke = (sid, now = Date.now()) =>
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, sid).changes;
  const sessionRevokeByRefreshHash = (hash, now = Date.now()) =>
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE (refresh_hash = ? OR prev_hash = ?) AND revoked_at IS NULL').run(now, hash, hash).changes;
  const sessionRevokeAllForUser = (userId, now = Date.now()) =>
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId).changes;
  // Apaga sessões vencidas/revogadas há mais de 1 dia (mantém um pouco de rastro pra investigação).
  const sessionGc = (now = Date.now()) =>
    db.prepare('DELETE FROM auth_sessions WHERE MIN(hard_expires_at, expires_at) < ? OR revoked_at < ?')
      .run(now - 86400000, now - 86400000).changes;

  // ---------- estado de jobs (backup etc.) ----------
  const getJobState = (name) => db.prepare('SELECT * FROM job_state WHERE name = ?').get(name) || null;
  const recordJobAttempt = (name, now = Date.now()) => db.prepare(
    `INSERT INTO job_state (name, last_attempt_at) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`
  ).run(name, now);
  const recordJobSuccess = (name, detail, now = Date.now()) => db.prepare(
    `INSERT INTO job_state (name, last_ok_at, last_attempt_at, last_error, detail) VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT(name) DO UPDATE SET last_ok_at = excluded.last_ok_at, last_attempt_at = excluded.last_attempt_at,
       last_error = NULL, detail = excluded.detail`
  ).run(name, now, now, detail ? JSON.stringify(detail) : null);
  const recordJobFailure = (name, error, now = Date.now()) => db.prepare(
    `INSERT INTO job_state (name, last_attempt_at, last_error, last_error_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
       last_error = excluded.last_error, last_error_at = excluded.last_error_at`
  ).run(name, now, String(error).slice(0, 500), now);

  return {
    db, tx, users, sites, videos, save,
    credit, creditInTx, debitUpTo, debitUpToInTx, debitedUsdSince, unfreezeIfSolventInTx, changePlan,
    createPayment, getPayment, listPendingPayments, completeSolanaPayment,
    getBillingHistory, listExpiredSiteIds,
    sessionCreate, sessionRotate, sessionIsActive, sessionRevoke, sessionRevokeByRefreshHash, sessionRevokeAllForUser, sessionGc,
    getJobState, recordJobAttempt, recordJobSuccess, recordJobFailure,
    close() { db.close(); },
  };
}
