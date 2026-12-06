// Restaura o banco a partir de um backup. PARE o web e o worker antes (os dois mantêm o arquivo aberto).
//   node scripts/restore-sqlite.js --latest                       baixa o backup mais recente do bucket
//   node scripts/restore-sqlite.js --key hosting-sqlite/hosting-20261129T031500Z.sqlite.gz.enc
//   node scripts/restore-sqlite.js --file ./hosting-2026….sqlite.gz.enc     arquivo que você já baixou
// Opções:  --out <caminho>   (padrão: HOSTING_DB_FILE ou data/hosting.sqlite)    --force   (guarda o banco atual como .pre-restore-*)
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupConfigFromEnv, restoreBackup, latestRemoteKey, tmpFile } from '../backup.js';
import { createS3Client } from '../s3.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const out = val('--out') || process.env.HOSTING_DB_FILE || path.join(root, 'data', 'hosting.sqlite');
let downloaded = null;
try {
  const cfg = backupConfigFromEnv(process.env, { dataDir: path.join(root, 'data') });
  let source = val('--file');
  if (!source) {
    if (!cfg.s3) throw new Error('Informe --file <arquivo> ou configure BACKUP_S3_* no .env para baixar do bucket.');
    const client = createS3Client(cfg.s3);
    const key = val('--key') || (flag('--latest') ? await latestRemoteKey(client, cfg.prefix) : null);
    if (!key) throw new Error('Use --latest, --key <objeto> ou --file <arquivo>.');
    console.log(`Baixando ${key} …`);
    source = downloaded = tmpFile(path.basename(key));
    await client.getToFile(key, source);
  }
  const r = await restoreBackup({ source, outFile: out, key: cfg.encryptionKey, force: flag('--force') });
  console.log(`Restaurado em ${r.outFile}: ${r.users} usuário(s), ${r.sites} site(s), ${r.payments} pagamento(s). integrity_check = ok.`);
  if (r.movedAside) console.log(`Banco anterior guardado em ${r.movedAside}`);
  console.log('Agora suba o web e o worker de novo.');
} catch (e) {
  console.error(`FALHOU: ${e.message}`);
  process.exitCode = 1;
} finally {
  if (downloaded) fs.rmSync(path.dirname(downloaded), { recursive: true, force: true });
}
