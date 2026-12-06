-- 001_init.sql — esquema inicial do hosting (substitui data/db.json).
--
-- Regra de dono dos campos (importante com web + worker em processos separados):
--   * users.balance_nano e users.plan   -> só mudam por transação SQL (store.credit / billing worker).
--   * sites.status e sites.frozen_at    -> idem (worker congela, web reaproveita ao descongelar).
--   * payments.status/signature         -> só muda por UPDATE condicional (status = 'pending').
-- O resto do objeto (perfil, rotas publicadas, mídia, ...) vive no JSON da coluna `data`, escrita só pelo web.
-- Saldo é em USD, INTEIRO em "nano-USD" (1 USD = 1e9): sem erro de ponto flutuante e com CHECK >= 0.

CREATE TABLE users (
  user_id      TEXT PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  plan         TEXT NOT NULL DEFAULT 'free',
  balance_nano INTEGER NOT NULL DEFAULT 0 CHECK (balance_nano >= 0),
  data         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sites (
  site_id    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'ready',   -- ready | frozen | expired
  frozen_at  TEXT,
  data       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_sites_user ON sites(user_id);
CREATE INDEX idx_sites_not_ready ON sites(status) WHERE status <> 'ready';

CREATE TABLE videos (
  file_id    TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE payments (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  method       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',   -- pending | completed
  reference    TEXT,
  signature    TEXT,
  created_at   TEXT NOT NULL,
  confirmed_at TEXT,
  data         TEXT NOT NULL
);
-- Uma mesma transação on-chain nunca confirma dois pagamentos.
CREATE UNIQUE INDEX uq_payments_signature ON payments(signature) WHERE signature IS NOT NULL;
CREATE INDEX idx_payments_pending ON payments(method, status, created_at);
CREATE INDEX idx_payments_user ON payments(user_id);

-- Livro-razão: toda entrada/saída de saldo. `ref` é UNIQUE => idempotência
-- (ex.: "stripe:cs_123", "solana:<paymentId>", "bill:<userId>:<período>").
CREATE TABLE ledger (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            TEXT NOT NULL,
  ref                TEXT NOT NULL UNIQUE,
  kind               TEXT NOT NULL CHECK (kind IN ('credit','debit')),
  amount_nano        INTEGER NOT NULL CHECK (amount_nano >= 0),
  balance_after_nano INTEGER NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_ledger_user ON ledger(user_id, id);

-- Uma linha por (usuário, período de cobrança). UNIQUE => reiniciar o worker
-- ou subir dois não cobra duas vezes no mesmo dia.
CREATE TABLE billing_history (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  period  TEXT NOT NULL,
  data    TEXT NOT NULL,
  UNIQUE (user_id, period)
);

-- Trava de execução dos jobs (só um worker roda cada job por vez).
CREATE TABLE job_leases (
  name       TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
