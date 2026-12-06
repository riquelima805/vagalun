-- 003 — registro de quem enviou o quê (conta, IP, user-agent, horário).
-- Serve pra atender ordem judicial / denúncia às autoridades. Marco Civil da Internet (art. 15) pede guarda de
-- registros de acesso a aplicações por 6 meses: a limpeza abaixo (job) só deve apagar o que for mais velho que isso.
CREATE TABLE upload_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,           -- epoch ms
  user_id    TEXT NOT NULL,
  site_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,              -- zip | file
  file_name  TEXT,
  size_bytes INTEGER,
  ip         TEXT,
  user_agent TEXT
);
CREATE INDEX idx_upload_audit_site ON upload_audit(site_id, ts);
CREATE INDEX idx_upload_audit_user ON upload_audit(user_id, ts);
