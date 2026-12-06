-- 002 — sessões de login revogáveis (refresh token) e estado dos jobs (backup).
--
-- auth_sessions: uma linha por login (um navegador/dispositivo). O navegador guarda só o refresh token
-- num cookie httpOnly; aqui fica apenas o SHA-256 dele (vazou o banco != vazou a sessão).
--   refresh_hash        hash do refresh token atual
--   prev_hash/rotated_at  token anterior, aceito por uma janela curta (duas abas renovando juntas);
--                       fora da janela, apresentar o token anterior = token roubado => a sessão é revogada
--   expires_at          validade por inatividade (renovada a cada rotação)
--   hard_expires_at     teto absoluto (a sessão nunca passa disso, mesmo sendo usada todo dia)
--   revoked_at          logout / logout-all / reuso detectado
CREATE TABLE auth_sessions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  refresh_hash    TEXT NOT NULL UNIQUE,
  prev_hash       TEXT,
  rotated_at      INTEGER,
  created_at      INTEGER NOT NULL,
  last_used_at    INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  hard_expires_at INTEGER NOT NULL,
  revoked_at      INTEGER
);
CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX idx_auth_sessions_prev ON auth_sessions(prev_hash) WHERE prev_hash IS NOT NULL;

-- Estado de jobs periódicos do worker (último sucesso / última tentativa / último erro).
-- Evita refazer backup a cada reinício do worker e deixa o /health mostrar a idade do último backup.
CREATE TABLE job_state (
  name            TEXT PRIMARY KEY,
  last_ok_at      INTEGER,
  last_attempt_at INTEGER,
  last_error      TEXT,
  last_error_at   INTEGER,
  detail          TEXT
);
