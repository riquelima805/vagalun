// Abertura do SQLite, migrações versionadas e trava (lease) de jobs.
// Usado pelo servidor web E pelo worker: os dois processos abrem o MESMO arquivo (modo WAL).
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');   // leitores não bloqueiam o escritor; queda no meio da escrita não corrompe
  db.pragma('synchronous = FULL');   // saldo e pagamento: prefere durabilidade a velocidade
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');  // web e worker escrevendo juntos esperam até 5 s em vez de falhar
  return db;
}

/**
 * Aplica migrations/NNN_nome.sql em ordem. Cada arquivo roda numa transação IMMEDIATE
 * (dois processos subindo juntos não aplicam a mesma migração duas vezes) e fica registrado
 * em schema_migrations com checksum: editar uma migração já aplicada derruba o boot.
 * Nova mudança de esquema = novo arquivo (002_..., 003_...), nunca editar os antigos.
 */
export function runMigrations(db, dir, log = console.log) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    checksum   TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);

  const files = fs.readdirSync(dir).filter((f) => /^\d{3,}_.+\.sql$/.test(f)).sort();
  const applied = [];
  for (const file of files) {
    const version = parseInt(file, 10);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    const apply = db.transaction(() => {
      const row = db.prepare('SELECT checksum FROM schema_migrations WHERE version = ?').get(version);
      if (row) {
        if (row.checksum !== checksum) {
          throw new Error(`migração ${file} foi alterada depois de aplicada (checksum diferente). Crie uma nova migração em vez de editar.`);
        }
        return false;
      }
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)').run(version, file, checksum);
      return true;
    });
    if (apply.immediate()) {
      applied.push(file);
      log(`[db] migração aplicada: ${file}`);
    }
  }
  return applied;
}

/** Tenta pegar a trava `name` por ttlMs. Só um dono por vez; trava vencida pode ser retomada. */
export function acquireLease(db, name, owner, ttlMs) {
  const now = Date.now();
  const tx = db.transaction(() => {
    const r = db.prepare(
      `INSERT INTO job_leases (name, owner, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
       WHERE job_leases.owner = excluded.owner OR job_leases.expires_at <= ?`
    ).run(name, owner, now + ttlMs, now);
    return r.changes === 1;
  });
  return tx.immediate();
}

export function releaseLease(db, name, owner) {
  db.prepare('DELETE FROM job_leases WHERE name = ? AND owner = ?').run(name, owner);
}
