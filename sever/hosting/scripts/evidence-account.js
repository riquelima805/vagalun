// Quem postou? Dado um fileId, domínio ou siteId, lista conta dona, e-mail, datas e os envios registrados
// (IP, user-agent, horário). Saída em JSON pra juntar ao pacote do gateway (/admin/evidence/:fileId).
//   node scripts/evidence-account.js <fileId|domínio|siteId> [--db caminho/hosting.sqlite]
// Só leitura. Trate a saída como dado pessoal: entregar apenas a autoridade competente.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const di = args.indexOf('--db');
const dbFile = di >= 0 ? args[di + 1] : (process.env.HOSTING_DB_FILE || path.join(root, 'data', 'hosting.sqlite'));
const needle = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--db');
if (!needle) { console.error('uso: node scripts/evidence-account.js <fileId|domínio|siteId> [--db arquivo]'); process.exit(2); }

const db = new Database(dbFile, { readonly: true, fileMustExist: true });
const siteIdGuess = needle.split('.')[0];
const rows = db.prepare('SELECT site_id, user_id, status, created_at, data FROM sites WHERE site_id = ? OR data LIKE ?').all(siteIdGuess, `%${needle}%`);
const out = { query: needle, generatedAt: new Date().toISOString(), matches: [] };
for (const s of rows) {
  const u = db.prepare('SELECT user_id, email, plan, created_at FROM users WHERE user_id = ?').get(s.user_id);
  const uploads = db.prepare('SELECT ts, kind, file_name, size_bytes, ip, user_agent FROM upload_audit WHERE site_id = ? ORDER BY ts').all(s.site_id)
    .map((r) => ({ ...r, at: new Date(r.ts).toISOString() }));
  const sessions = db.prepare('SELECT created_at, last_used_at, revoked_at FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').all(s.user_id)
    .map((r) => ({ created: new Date(r.created_at).toISOString(), lastUsed: new Date(r.last_used_at).toISOString(), revoked: r.revoked_at ? new Date(r.revoked_at).toISOString() : null }));
  out.matches.push({ site: { siteId: s.site_id, status: s.status, createdAt: s.created_at }, account: u || null, uploads, sessions });
}
console.log(JSON.stringify(out, null, 2));
