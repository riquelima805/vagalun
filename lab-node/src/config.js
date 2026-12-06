'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.join(__dirname, '..');

// .env simples (não sobrescreve variáveis já definidas no ambiente / systemd)
function loadEnv() {
  const files = (process.env.ENV_FILE || path.join(ROOT, '.env')).split(':');
  for (const f of files) {
    let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (!m || line.trim().startsWith('#')) continue;
      let v = m[2]; if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  }
}
loadEnv();
const e = process.env;
const num = (k, d) => { const n = Number(e[k]); return e[k] !== undefined && e[k] !== '' && Number.isFinite(n) ? n : d; };
const list = (k) => (e[k] || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
const cores = Math.max(1, os.cpus().length);
const dataDir = path.resolve(e.DATA_DIR || path.join(ROOT, 'data'));

module.exports = {
  ROOT, dataDir, cores,
  // identidade / rede
  nodeName: (e.NODE_NAME || '').trim().toLowerCase(),          // vazio => "lab-" + hash da chave (igual ao app Android)
  signalingUrls: list('SIGNALING_URLS').concat(list('SIGNALING_URL')),
  gatewayPubkeys: list('GATEWAY_PUBKEYS'),                     // pubkeys base58 dos gateways autorizados (invoke/deploy)
  allowedOwners: list('ALLOWED_OWNERS'),                       // pubkeys base58 de donos autorizados a publicar código (pacote single-file)
  vlhost: path.resolve(e.VLHOST_BIN || path.join(ROOT, 'native', 'vl-host')),
  // limites da sandbox (mesmos padrões do app)
  maxInstr: num('MAX_INSTR', 5_000_000), maxMemMb: num('MAX_MEM_MB', 16), maxMs: num('MAX_MS', 500), maxDbCalls: num('MAX_DB_CALLS', 100),
  dbQuotaMb: num('DB_QUOTA_MB', 32), patternBudget: num('PATTERN_BUDGET', 3_000_000),
  maxReqBytes: 256 * 1024, maxRespBytes: 1024 * 1024,
  maxTenants: num('MAX_TENANTS', 20),
  procAsMb: num('PROC_AS_MB', 256),                             // teto de memória virtual do processo Lua+SQLite (RLIMIT_AS)
  // admissão / carga (VPS de 1 GB: poucos processos simultâneos)
  maxConcurrent: num('MAX_CONCURRENT', 3), maxQueue: num('MAX_QUEUE', 32), maxPerSite: num('MAX_PER_SITE', 1),
  cpuCeilingPct: num('CPU_CEILING_PCT', 85 * cores), minFreeMb: num('MIN_FREE_MB', 80), tsSkewSec: num('TS_SKEW_SEC', 120),
  // backup
  backupDir: path.resolve(e.BACKUP_DIR || path.join(dataDir, 'backups')),
  backupMirrorDir: e.BACKUP_MIRROR_DIR ? path.resolve(e.BACKUP_MIRROR_DIR) : '',
  backupIntervalMin: num('BACKUP_INTERVAL_MIN', 30), backupKeep: num('BACKUP_KEEP', 12),
  backupPassphrase: e.BACKUP_PASSPHRASE || '',
  backupOnShutdown: (e.BACKUP_ON_SHUTDOWN || '1') !== '0',
  backupHook: e.BACKUP_HOOK || '',                              // comando opcional após cada backup (ex.: rclone copy "$VL_BACKUP_FILE" remoto:bucket)
  statusPort: num('STATUS_PORT', 0), statusHost: e.STATUS_HOST || '127.0.0.1',
};
