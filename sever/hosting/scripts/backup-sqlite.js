// Faz UM backup agora (o worker já faz sozinho a cada BACKUP_INTERVAL_HOURS; isto é para testar a configuração,
// rodar antes de um deploy arriscado ou agendar por cron/systemd timer em vez do worker).
//   node scripts/backup-sqlite.js              snapshot + criptografa + envia ao bucket
//   node scripts/backup-sqlite.js --local-only só gera o arquivo local, não envia
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.js';
import { backupConfigFromEnv, runBackup } from '../backup.js';
import { logger } from '../logger.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });
process.env.LOG_SERVICE ||= 'hosting-backup-cli';

const localOnly = process.argv.includes('--local-only');
let store;
try {
  const cfg = backupConfigFromEnv(process.env, { dataDir: path.join(root, 'data') });
  if (!cfg.s3 && !localOnly) {
    console.error('Backup off-site NÃO configurado (faltam BACKUP_S3_BUCKET etc. no .env). Use --local-only para só gerar o arquivo local.');
    process.exit(2);
  }
  store = openStore({
    file: process.env.HOSTING_DB_FILE || path.join(root, 'data', 'hosting.sqlite'),
    migrationsDir: path.join(root, 'migrations'),
    loadMaps: false,
    log: (m) => logger.info(m),
  });
  const r = await runBackup({ store, cfg, localOnly });
  console.log(`OK: ${r.file} (${r.bytes} bytes${r.encrypted ? ', criptografado' : ''})${r.remote ? `\nEnviado para s3://${r.remote.bucket}/${r.remote.key}` : ''}`);
} catch (e) {
  logger.error('backup falhou', e);
  console.error(`FALHOU: ${e.message}`);
  process.exitCode = 1;
} finally {
  try { store?.close(); } catch { /* já fechado */ }
}
