// Worker de cobrança — processo SEPARADO do servidor web.
//   npm run worker            (ou pm2: vagalun-hosting-worker, ver ../ecosystem.config.js)
//
// Jobs:
//   billing           cobrança diária dos planos (idempotente por usuário+dia) e expiração de sites congelados
//   solana-reconcile  varre pagamentos Solana pendentes e confirma on-chain
//   backup            snapshot do SQLite, criptografa e envia ao bucket S3 (ver backup.js; BACKUP_* no .env)
//
// Por que separado: o web reinicia a cada deploy e o worker não depende disso; e o estado não fica na
// memória de ninguém — tudo no SQLite. Se subirem dois workers por engano, uma trava (job_leases) deixa
// só um rodar cada job, e mesmo sem a trava a idempotência impede cobrança em dobro.
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.js';
import { acquireLease, releaseLease } from './db.js';
import { runBillingCycle } from './billing.js';
import { createSolanaVerifier } from './solanaPayments.js';
import { logger, installConsoleJson, installProcessHandlers } from './logger.js';
import { backupConfigFromEnv, runBackup } from './backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const num = (name, def) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : def; };
const DAY_MS = 24 * 60 * 60 * 1000;

export const config = {
  dbFile: process.env.HOSTING_DB_FILE || path.join(__dirname, 'data', 'hosting.sqlite'),
  billingIntervalMs: num('BILLING_INTERVAL_MS', DAY_MS),                 // duração do período de cobrança
  billingTickMs: num('BILLING_TICK_MS', 15 * 60 * 1000),                 // de quanto em quanto tempo checa se há período novo
  frozenDeleteAfterDays: num('FROZEN_DELETE_AFTER_DAYS', 7),
  solanaIntervalMs: num('SOLANA_RECONCILE_INTERVAL_MS', 20000),
  solanaRpcUrl: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
};
// Backup: config inválida NÃO pode derrubar a cobrança. O erro vai pro log a cada tentativa (de BACKUP_RETRY_MINUTES em diante).
try { config.backup = backupConfigFromEnv(process.env, { dataDir: path.join(__dirname, 'data') }); }
catch (e) { config.backup = null; config.backupError = e; }

const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
const log = (msg, extra) => logger.info(msg, extra);

export async function startWorker(cfg = config) {
  const store = openStore({
    file: cfg.dbFile,
    migrationsDir: path.join(__dirname, 'migrations'),
    loadMaps: false,                      // o worker só usa funções SQL; nada de cache em memória
    log: (m) => log(m),
  });
  const solana = createSolanaVerifier({ store, rpcUrl: cfg.solanaRpcUrl, log: (m) => log(m) });

  let stopping = false;
  const running = new Set();
  const timers = [];

  // Roda `fn` se (e só se) conseguir a trava do job. Nunca deixa duas execuções do mesmo job sobrepostas.
  function job(name, ttlMs, fn) {
    return async () => {
      if (stopping || running.has(name)) return;
      if (!acquireLease(store.db, name, OWNER, ttlMs)) return; // outro worker está com o job
      running.add(name);
      try {
        await fn();
      } catch (e) {
        logger.error(`job ${name} falhou`, { error: e.message });
      } finally {
        running.delete(name);
        try { releaseLease(store.db, name, OWNER); } catch { /* banco já fechado no shutdown */ }
      }
    };
  }

  const billingJob = job('billing', 10 * 60 * 1000, async () => {
    const r = runBillingCycle(store, {
      intervalMs: cfg.billingIntervalMs,
      frozenDeleteAfterDays: cfg.frozenDeleteAfterDays,
      log: (m) => log(m),
    });
    if (r.charged || r.frozenSites || r.expired || r.errors) log('ciclo de cobrança', r);
  });

  const solanaJob = job('solana-reconcile', 120 * 1000, async () => {
    const started = Date.now();
    const r = await solana.reconcilePending({ shouldStop: () => stopping || Date.now() - started > 100 * 1000 });
    if (r.confirmed) log('reconciliação Solana', r);
  });

  // Backup: lease de 30 min (um worker só); só roda se estiver "vencido" (último sucesso mais velho que BACKUP_INTERVAL_HOURS)
  // e, depois de uma falha, só tenta de novo após BACKUP_RETRY_MINUTES — sem martelar o bucket nem refazer a cada reinício.
  const backupCfg = cfg.backup || null;
  const backupJob = job('backup', 30 * 60 * 1000, async () => {
    if (cfg.backupError) { store.recordJobFailure('backup', cfg.backupError.message); throw cfg.backupError; }
    await runBackup({ store, cfg: backupCfg, log: logger });
  });
  function backupDue() {
    if (cfg.backupError) { // reporta a configuração quebrada, com a mesma cadência de retentativa
      const st = store.getJobState('backup');
      return !(st?.last_attempt_at && Date.now() - st.last_attempt_at < (backupCfg?.retryMs ?? 15 * 60 * 1000));
    }
    if (!backupCfg?.s3 || !(backupCfg.intervalMs > 0)) return false;
    const st = store.getJobState('backup');
    const t = Date.now();
    if (st?.last_ok_at && t - st.last_ok_at < backupCfg.intervalMs) return false;
    if (st?.last_error && st.last_attempt_at && t - st.last_attempt_at < backupCfg.retryMs) return false; // só após FALHA
    return true;
  }
  const backupTick = () => { if (backupDue()) return backupJob(); };
  if (cfg.backupError) {
    logger.error('backup DESLIGADO por configuração inválida', { error: cfg.backupError.message });
  } else if (!backupCfg?.s3) {
    logger.warn('backup off-site NÃO configurado: o SQLite só existe nesta máquina. Defina BACKUP_S3_* e BACKUP_ENCRYPTION_KEY no .env');
  } else if (!(backupCfg.intervalMs > 0)) {
    logger.warn('backup off-site desligado (BACKUP_INTERVAL_HOURS=0)');
  }
  timers.push(setInterval(backupTick, 60 * 1000));
  const backupBoot = setTimeout(backupTick, 30 * 1000);

  timers.push(setInterval(billingJob, cfg.billingTickMs));
  timers.push(setInterval(solanaJob, cfg.solanaIntervalMs));
  setTimeout(billingJob, 3000); // não espera o primeiro tick (e é seguro: idempotente)
  log('worker iniciado', { owner: OWNER, db: cfg.dbFile, billingIntervalMs: cfg.billingIntervalMs });

  async function stop() {
    if (stopping) return;
    stopping = true;
    timers.forEach(clearInterval);
    clearTimeout(backupBoot);
    const deadline = Date.now() + 15000;
    while (running.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    store.close();
    log('worker encerrado');
  }
  return { store, stop, billingJob, solanaJob, backupJob, backupTick };
}

// Só sobe sozinho quando executado direto (node worker.js), não quando importado pelos testes.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installConsoleJson({ service: 'hosting-worker' }); // console.* do worker e das libs também saem em JSON
  installProcessHandlers();
  const w = await startWorker();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => w.stop().then(() => process.exit(0)));
}
