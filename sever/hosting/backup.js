// Backup do SQLite FORA da máquina.
//
// Fluxo de cada backup:
//   1. snapshot consistente com a API de backup do SQLite (db.backup): pode rodar com web e worker escrevendo, em modo WAL
//   2. PRAGMA integrity_check no snapshot — banco corrompido NUNCA é enviado como se fosse backup bom
//   3. gzip + criptografia AES-256-GCM (o arquivo tem hash de senha, e-mail e saldo de todo mundo: não vai em claro pra nuvem)
//   4. upload para um bucket S3-compatível (AWS S3, Cloudflare R2, Backblaze B2, MinIO…) + HEAD para conferir o tamanho
//   5. o snapshot em claro é apagado do disco; ficam só os N últimos arquivos (já criptografados) como cópia local rápida
//   6. opcional: avisa um "dead-man's switch" (healthchecks.io etc.) — se os avisos PARAREM, você é alertado
//
// Formato do arquivo (.sqlite.gz.enc):  "VBK1" | iv(12) | AES-256-GCM( gzip( sqlite ) ) | tag(16)
//
// Retenção REMOTA: configure uma regra de ciclo de vida no bucket (ex.: apagar após 30 dias). O código não apaga nada
// remoto de propósito: um bug de limpeza não pode destruir os backups.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { pipeline } from 'node:stream/promises';
import { createS3Client } from './s3.js';
import { logger } from './logger.js';

const MAGIC = Buffer.from('VBK1');
const FILE_RE = /^hosting-\d{8}T\d{6}Z\.sqlite\.gz(\.enc)?$/;
const HOUR = 60 * 60 * 1000;

export const stampOf = (d = new Date()) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

// ---------- configuração ----------
export function parseEncryptionKey(raw) {
  if (!raw) return null;
  const v = String(raw).trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v, 'base64');
  if (buf.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY inválida: precisa ter exatamente 32 bytes (base64 ou 64 caracteres hex). Gere com: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
  return buf;
}

/** Lê o .env. Devolve { s3: null } quando o backup off-site não está configurado (o worker avisa no log). */
export function backupConfigFromEnv(env = process.env, { dataDir } = {}) {
  const num = (name, def) => { const n = Number(env[name]); return Number.isFinite(n) && n >= 0 && env[name] !== '' && env[name] !== undefined ? n : def; };
  const cfg = {
    intervalMs: num('BACKUP_INTERVAL_HOURS', 6) * HOUR,   // 0 = desligado
    retryMs: num('BACKUP_RETRY_MINUTES', 15) * 60 * 1000, // depois de uma falha, espera isso antes de tentar de novo
    localDir: env.BACKUP_LOCAL_DIR || path.join(dataDir || 'data', 'backups'),
    localKeep: Math.max(1, num('BACKUP_LOCAL_KEEP', 3)),
    prefix: String(env.BACKUP_S3_PREFIX ?? 'hosting-sqlite').replace(/^\/+|\/+$/g, ''),
    heartbeatUrl: env.BACKUP_HEARTBEAT_URL || null,
    encryptionKey: parseEncryptionKey(env.BACKUP_ENCRYPTION_KEY),
    allowUnencrypted: env.BACKUP_ALLOW_UNENCRYPTED === 'true',
    s3: null,
  };
  if (env.BACKUP_S3_BUCKET) {
    if (!env.BACKUP_S3_ACCESS_KEY_ID || !env.BACKUP_S3_SECRET_ACCESS_KEY) {
      throw new Error('BACKUP_S3_BUCKET definido, mas faltam BACKUP_S3_ACCESS_KEY_ID e/ou BACKUP_S3_SECRET_ACCESS_KEY');
    }
    if (!cfg.encryptionKey && !cfg.allowUnencrypted) {
      throw new Error('BACKUP_ENCRYPTION_KEY é obrigatória para enviar backup à nuvem (o banco tem hashes de senha, e-mails e saldos). Para aceitar o risco: BACKUP_ALLOW_UNENCRYPTED=true');
    }
    cfg.s3 = {
      endpoint: env.BACKUP_S3_ENDPOINT || undefined,
      region: env.BACKUP_S3_REGION || 'us-east-1',          // R2 aceita 'auto'
      bucket: env.BACKUP_S3_BUCKET,
      accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
      secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
      pathStyle: env.BACKUP_S3_PATH_STYLE ? env.BACKUP_S3_PATH_STYLE === 'true' : undefined,
    };
  }
  return cfg;
}

// ---------- criptografia em streaming ----------
export async function* encryptChunks(source, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  yield Buffer.concat([MAGIC, iv]);
  for await (const chunk of source) { const out = cipher.update(chunk); if (out.length) yield out; }
  const last = cipher.final(); if (last.length) yield last;
  yield cipher.getAuthTag();
}

// Atenção: GCM só autentica no FIM. Quem usa isto grava num arquivo temporário e só promove depois que o fluxo termina sem erro.
export async function* decryptChunks(source, key) {
  let head = Buffer.alloc(0); let decipher = null; let tail = Buffer.alloc(0);
  for await (const chunk of source) {
    let data = chunk;
    if (!decipher) {
      head = Buffer.concat([head, data]);
      if (head.length < 16) continue;
      if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('arquivo não é um backup do hosting (cabeçalho inválido)');
      decipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(4, 16));
      decipher.setAAD(MAGIC);
      data = head.subarray(16); head = null;
    }
    tail = Buffer.concat([tail, data]);
    if (tail.length > 16) {
      const out = tail.subarray(0, tail.length - 16);
      tail = tail.subarray(tail.length - 16);
      yield decipher.update(out);
    }
  }
  if (!decipher || tail.length !== 16) throw new Error('backup truncado ou inválido');
  decipher.setAuthTag(tail);
  try { const last = decipher.final(); if (last.length) yield last; }
  catch { throw new Error('falha ao autenticar o backup: chave errada ou arquivo adulterado/corrompido'); }
}

// ---------- snapshot / verificação ----------
export function verifySqliteFile(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`integrity_check falhou: ${integrity}`);
    const count = (t) => { try { return db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch { return null; } };
    return { users: count('users'), sites: count('sites'), payments: count('payments') };
  } finally { db.close(); }
}

async function pack(snapshotFile, outFile, key) {
  const steps = [fs.createReadStream(snapshotFile), zlib.createGzip({ level: 6 })];
  if (key) steps.push((src) => encryptChunks(src, key));
  steps.push(fs.createWriteStream(outFile, { mode: 0o600 }));
  await pipeline(...steps);
}

async function unpack(inFile, outFile, key) {
  const enc = inFile.endsWith('.enc');
  if (enc && !key) throw new Error('o arquivo é criptografado (.enc): informe BACKUP_ENCRYPTION_KEY');
  if (!enc) {
    await pipeline(fs.createReadStream(inFile), zlib.createGunzip(), fs.createWriteStream(outFile, { mode: 0o600 }));
    return;
  }
  // GCM só autentica no FIM do arquivo. Descriptografa primeiro (autentica), depois descompacta: assim "chave errada"
  // aparece como "chave errada" e não como um erro enigmático do gzip lendo lixo.
  const gz = `${outFile}.gz.tmp`;
  try {
    await pipeline(fs.createReadStream(inFile), (src) => decryptChunks(src, key), fs.createWriteStream(gz, { mode: 0o600 }));
    await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(outFile, { mode: 0o600 }));
  } finally { fs.rmSync(gz, { force: true }); }
}

// Um SQLite em modo WAL abre com -wal/-shm ao lado; apagar só o .sqlite deixaria dados em claro no disco.
const rmSqlite = (file) => { for (const ext of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + ext, { force: true }); };

function pruneLocal(dir, keep) {
  const files = fs.readdirSync(dir).filter((f) => FILE_RE.test(f)).sort().reverse();
  const removed = files.slice(keep);
  for (const f of removed) fs.rmSync(path.join(dir, f), { force: true });
  return removed.length;
}

// ---------- backup ----------
/**
 * @param store   openStore(): precisa de store.db e (opcional) job_state
 * @param cfg     backupConfigFromEnv()
 * @param opts    { localOnly } só gera o arquivo local, sem enviar
 */
export async function runBackup({ store, cfg, localOnly = false, log = logger, s3 = null, now = () => new Date() }) {
  const t0 = Date.now();
  const doUpload = !!cfg.s3 && !localOnly;
  const client = doUpload ? (s3 || createS3Client(cfg.s3)) : null;
  store?.recordJobAttempt?.('backup');
  const stamp = stampOf(now());
  fs.mkdirSync(cfg.localDir, { recursive: true, mode: 0o700 });
  const snapshot = path.join(cfg.localDir, `.snapshot-${stamp}.sqlite`);
  const final = path.join(cfg.localDir, `hosting-${stamp}.sqlite.gz${cfg.encryptionKey ? '.enc' : ''}`);
  try {
    await store.db.backup(snapshot);
    const counts = verifySqliteFile(snapshot);
    await pack(snapshot, final, cfg.encryptionKey);
    const bytes = fs.statSync(final).size;
    let remote = null;
    if (client) {
      const key = `${cfg.prefix ? cfg.prefix + '/' : ''}${path.basename(final)}`;
      const put = await client.putFile(key, final);
      const head = await client.head(key);
      if (!head || head.size !== put.size) throw new Error(`conferência pós-upload falhou (esperado ${put.size} bytes, bucket tem ${head ? head.size : 'nada'})`);
      remote = { bucket: cfg.s3.bucket, key };
    }
    const pruned = pruneLocal(cfg.localDir, cfg.localKeep);
    const result = { file: final, bytes, encrypted: !!cfg.encryptionKey, remote, localPruned: pruned, ...counts, durationMs: Date.now() - t0 };
    store?.recordJobSuccess?.('backup', { bytes, remote, encrypted: result.encrypted });
    log.info('backup do SQLite concluído', { bytes, encrypted: result.encrypted, remote, users: counts.users, sites: counts.sites, durationMs: result.durationMs, localOnly });
    if (doUpload && cfg.heartbeatUrl) {
      try { await fetch(cfg.heartbeatUrl, { signal: AbortSignal.timeout(10000) }); }
      catch (e) { log.warn('aviso de heartbeat do backup falhou', { error: e.message }); }
    }
    return result;
  } catch (e) {
    store?.recordJobFailure?.('backup', e.message);
    fs.rmSync(final, { force: true }); // não deixa um arquivo pela metade parecer backup
    throw e;
  } finally {
    rmSqlite(snapshot); // o snapshot em claro (e seus -wal/-shm) nunca fica no disco
  }
}

// ---------- restauração ----------
const BACKUP_KEY_RE = /hosting-\d{8}T\d{6}Z\.sqlite\.gz(\.enc)?$/;

/** Acha o objeto mais recente do prefixo (o carimbo no nome ordena como texto). */
export async function latestRemoteKey(client, prefix) {
  const items = (await client.list(prefix ? `${prefix}/` : '')).filter((o) => BACKUP_KEY_RE.test(o.key));
  if (!items.length) throw new Error('nenhum backup encontrado no bucket');
  return items.map((o) => o.key).sort().pop();
}

/**
 * Restaura para outFile. Não sobrescreve nada sem `force`; com `force`, o banco atual (e seus -wal/-shm, que se ficassem
 * corromperiam o restaurado) vai para <out>.pre-restore-<carimbo>. PARE o web e o worker antes.
 */
export async function restoreBackup({ source, outFile, key, force = false, now = () => new Date() }) {
  if (fs.existsSync(outFile) && !force) throw new Error(`${outFile} já existe. Use --force para guardar o atual como .pre-restore-* e restaurar por cima.`);
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const tmp = `${outFile}.restoring`;
  try {
    await unpack(source, tmp, key);
    const counts = verifySqliteFile(tmp);
    for (const ext of ['-wal', '-shm']) fs.rmSync(tmp + ext, { force: true });
    const stamp = stampOf(now());
    let movedAside = null;
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(outFile + ext)) {
        fs.renameSync(outFile + ext, `${outFile}.pre-restore-${stamp}${ext}`);
        if (ext === '') movedAside = `${outFile}.pre-restore-${stamp}`;
      }
    }
    fs.renameSync(tmp, outFile);
    return { outFile, movedAside, ...counts };
  } catch (e) {
    rmSqlite(tmp);
    throw e;
  }
}

export const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbk-')), name);
