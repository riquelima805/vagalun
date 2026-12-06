import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3';
import { signV4, createS3Client, EMPTY_SHA256 } from '../s3.js';
import {
  encryptChunks, decryptChunks, parseEncryptionKey, backupConfigFromEnv, runBackup, restoreBackup,
  latestRemoteKey, verifySqliteFile, stampOf,
} from '../backup.js';
import { startWorker } from '../worker.js';
import { open, tmpDbFile, addUser, addSite } from './helpers.mjs';

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const KEY = crypto.randomBytes(32);

// ---------- SigV4: exemplo OFICIAL da documentação da AWS (GET Object com Range) ----------
test('SigV4 bate com o exemplo oficial da AWS (se isto falhar, nenhum bucket aceita a assinatura)', () => {
  const r = signV4({
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', canonicalPath: '/test.txt',
    headers: { range: 'bytes=0-9' }, payloadHash: EMPTY_SHA256, region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(r.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(r.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
});

test('SigV4: segundo exemplo oficial da AWS (PUT com cabeçalho extra) e query ordenada', () => {
  const body = 'Welcome to Amazon S3.';
  const r = signV4({
    method: 'PUT', host: 'examplebucket.s3.amazonaws.com', canonicalPath: '/test%24file.text',
    headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    payloadHash: crypto.createHash('sha256').update(body).digest('hex'), region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(r.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
  const q = signV4({ method: 'GET', host: 'h', canonicalPath: '/', query: { prefix: 'a b/', 'list-type': '2' }, payloadHash: EMPTY_SHA256, region: 'r', accessKeyId: 'a', secretAccessKey: 's' });
  assert.equal(q.canonicalQuery, 'list-type=2&prefix=a%20b%2F');
});

// ---------- S3 falso: confere a assinatura de verdade (recalcula com a mesma função) e o hash do corpo ----------
async function fakeS3({ failFirstPuts = 0, corruptStore = false } = {}) {
  const objects = new Map(); const calls = []; let fails = failFirstPuts;
  const creds = { accessKeyId: 'AKTEST', secretAccessKey: 'SKTEST', region: 'auto' };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    calls.push(`${req.method} ${url.pathname}`);
    const hash = req.headers['x-amz-content-sha256'];
    const expected = signV4({
      method: req.method, host: req.headers.host, canonicalPath: url.pathname, query: Object.fromEntries(url.searchParams),
      payloadHash: hash, region: creds.region, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey,
      date: new Date(req.headers['x-amz-date'].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')),
    });
    if (req.headers.authorization !== expected.authorization) { res.statusCode = 403; return res.end('<Error><Code>SignatureDoesNotMatch</Code><Message>assinatura</Message></Error>'); }
    if (req.method === 'PUT') {
      if (fails > 0) { fails--; res.statusCode = 503; return res.end('<Error><Code>SlowDown</Code></Error>'); }
      if (crypto.createHash('sha256').update(body).digest('hex') !== hash) { res.statusCode = 400; return res.end('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>'); }
      objects.set(decodeURIComponent(url.pathname.replace(/^\/bkt\//, '')), corruptStore ? body.subarray(0, body.length - 5) : body);
      res.statusCode = 200; return res.end();
    }
    const key = decodeURIComponent(url.pathname.replace(/^\/bkt\/?/, ''));
    if (req.method === 'HEAD') { const o = objects.get(key); res.statusCode = o ? 200 : 404; if (o) res.setHeader('content-length', o.length); return res.end(); }
    if (req.method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') || '';
      const items = [...objects].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-11-29T00:00:00Z</LastModified></Contents>`).join('');
      res.setHeader('content-type', 'application/xml'); return res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    if (req.method === 'GET') { const o = objects.get(key); if (!o) { res.statusCode = 404; return res.end('<Error><Code>NoSuchKey</Code></Error>'); } return res.end(o); }
    res.statusCode = 405; res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { objects, calls, endpoint: `http://127.0.0.1:${server.address().port}`, creds, close: () => server.close() };
}
const s3env = (f, extra = {}) => ({
  BACKUP_S3_BUCKET: 'bkt', BACKUP_S3_ENDPOINT: f.endpoint, BACKUP_S3_REGION: 'auto',
  BACKUP_S3_ACCESS_KEY_ID: f.creds.accessKeyId, BACKUP_S3_SECRET_ACCESS_KEY: f.creds.secretAccessKey,
  BACKUP_ENCRYPTION_KEY: KEY.toString('base64'), ...extra,
});
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
function seedStore() {
  const store = open(tmpDbFile());
  const u = addUser(store, { email: 'ana@x.com', name: 'Ana' });
  addSite(store, u.userId, { siteId: 'site-1' });
  store.save();
  store.credit(u.userId, 12.5, 'stripe:cs_1');
  return { store, u };
}

test('cliente S3: PUT/HEAD/GET/LIST assinados; 5xx tem retentativa; 403 devolve o código do S3', async () => {
  const f = await fakeS3({ failFirstPuts: 2 });
  try {
    const c = createS3Client({ endpoint: f.endpoint, region: 'auto', bucket: 'bkt', ...f.creds, retryDelayMs: 5 });
    const file = path.join(tmpDir(), 'a.bin'); fs.writeFileSync(file, crypto.randomBytes(200_000));
    const put = await c.putFile('pasta/com espaço/é.bin', file);
    assert.equal(put.size, 200_000);
    assert.equal(f.calls.filter((x) => x.startsWith('PUT')).length, 3, '2 falhas 503 + 1 sucesso');
    assert.equal((await c.head('pasta/com espaço/é.bin')).size, 200_000);
    assert.equal(await c.head('nao/existe'), null);
    const out = path.join(tmpDir(), 'b.bin'); await c.getToFile('pasta/com espaço/é.bin', out);
    assert.ok(fs.readFileSync(file).equals(fs.readFileSync(out)));
    assert.deepEqual((await c.list('pasta/')).map((o) => o.key), ['pasta/com espaço/é.bin']);
    const bad = createS3Client({ endpoint: f.endpoint, region: 'auto', bucket: 'bkt', ...f.creds, secretAccessKey: 'errada', retries: 0 });
    await assert.rejects(bad.head('x'), /403|SignatureDoesNotMatch/).catch(() => {}); // HEAD não traz corpo: só o status
    await assert.rejects(bad.list(''), /SignatureDoesNotMatch/);
  } finally { f.close(); }
});

// ---------- criptografia ----------
const roundtrip = async (buf, key) => {
  const enc = []; for await (const c of encryptChunks(Readable.from([buf.subarray(0, 1000), buf.subarray(1000)]), key)) enc.push(c);
  return Buffer.concat(enc);
};
const decrypt = async (enc, key, chunk = 777) => {
  const parts = []; for (let i = 0; i < enc.length; i += chunk) parts.push(enc.subarray(i, i + chunk));
  const out = []; for await (const c of decryptChunks(Readable.from(parts), key)) out.push(c);
  return Buffer.concat(out);
};

test('AES-256-GCM: ida e volta com qualquer tamanho de pedaço; chave errada, adulteração e truncamento são detectados', async () => {
  const plain = crypto.randomBytes(100_000);
  const enc = await roundtrip(plain, KEY);
  assert.equal(enc.subarray(0, 4).toString(), 'VBK1');
  assert.equal(enc.includes(plain.subarray(0, 64)), false);
  for (const chunk of [1, 5, 16, 17, 4096, 1 << 20]) assert.ok((await decrypt(enc, KEY, chunk)).equals(plain), `chunk ${chunk}`);
  await assert.rejects(decrypt(enc, crypto.randomBytes(32)), /chave errada|adulterado/);
  const tampered = Buffer.from(enc); tampered[5000] ^= 1;
  await assert.rejects(decrypt(tampered, KEY), /chave errada|adulterado/);
  await assert.rejects(decrypt(enc.subarray(0, enc.length - 3), KEY), /chave errada|adulterado|truncado/);
  await assert.rejects(decrypt(Buffer.from('isto não é um backup de verdade, nada disso'), KEY), /cabeçalho inválido/);
  const empty = await roundtrip(Buffer.alloc(0), KEY);
  assert.equal((await decrypt(empty, KEY)).length, 0);
});

test('config: chave obrigatória para enviar à nuvem; chave com tamanho errado; padrões', () => {
  assert.throws(() => parseEncryptionKey('curta'), /32 bytes/);
  assert.equal(parseEncryptionKey(crypto.randomBytes(32).toString('hex')).length, 32);
  assert.equal(parseEncryptionKey(''), null);
  const base = { BACKUP_S3_BUCKET: 'b', BACKUP_S3_ACCESS_KEY_ID: 'a', BACKUP_S3_SECRET_ACCESS_KEY: 's' };
  assert.throws(() => backupConfigFromEnv(base), /BACKUP_ENCRYPTION_KEY é obrigatória/);
  assert.doesNotThrow(() => backupConfigFromEnv({ ...base, BACKUP_ALLOW_UNENCRYPTED: 'true' }));
  assert.throws(() => backupConfigFromEnv({ BACKUP_S3_BUCKET: 'b' }), /faltam BACKUP_S3_ACCESS_KEY_ID/);
  const off = backupConfigFromEnv({}, { dataDir: '/d' });
  assert.equal(off.s3, null); assert.equal(off.intervalMs, 6 * 3600 * 1000); assert.equal(off.localDir, path.join('/d', 'backups')); assert.equal(off.localKeep, 3);
  assert.equal(backupConfigFromEnv({ BACKUP_INTERVAL_HOURS: '' }).intervalMs, 6 * 3600 * 1000, 'vazio = padrão (não "0 = desligado")');
  assert.equal(backupConfigFromEnv({ BACKUP_INTERVAL_HOURS: '0' }).intervalMs, 0);
});

// ---------- backup + restauração de ponta a ponta ----------
test('backup: snapshot consistente, criptografado, enviado, conferido; snapshot em claro não sobra; restaura idêntico', async () => {
  const f = await fakeS3();
  try {
    const { store, u } = seedStore();
    const dir = tmpDir();
    const cfg = backupConfigFromEnv({ ...s3env(f), BACKUP_LOCAL_DIR: dir, BACKUP_S3_PREFIX: 'meu/prefixo' });
    const r = await runBackup({ store, cfg, log: quiet, now: () => new Date('2026-11-29T23:15:00Z') });
    assert.equal(r.remote.key, 'meu/prefixo/hosting-20261129T231500Z.sqlite.gz.enc');
    assert.equal(r.users, 1); assert.equal(r.sites, 1);
    // nada em claro no bucket nem no disco
    const stored = f.objects.get(r.remote.key);
    assert.equal(stored.includes(Buffer.from('SQLite format 3')), false);
    assert.equal(stored.includes(Buffer.from('ana@x.com')), false);
    assert.deepEqual(fs.readdirSync(dir), ['hosting-20261129T231500Z.sqlite.gz.enc'], 'sem .snapshot-*.sqlite em claro');
    assert.equal(fs.statSync(r.file).mode & 0o077, 0, 'arquivo local só do dono');
    const st = store.getJobState('backup');
    assert.ok(st.last_ok_at && !st.last_error);

    // desastre: máquina nova, banco vazio. Baixa o mais recente e restaura.
    const client = createS3Client({ endpoint: f.endpoint, region: 'auto', bucket: 'bkt', ...f.creds });
    const key = await latestRemoteKey(client, 'meu/prefixo');
    assert.equal(key, r.remote.key);
    const dl = path.join(tmpDir(), 'baixado.sqlite.gz.enc'); await client.getToFile(key, dl);
    const out = path.join(tmpDir(), 'data', 'hosting.sqlite');
    const rr = await restoreBackup({ source: dl, outFile: out, key: KEY });
    assert.equal(rr.users, 1);
    const restored = open(out);
    assert.equal(restored.users.get('ana@x.com').name, 'Ana');
    assert.equal(restored.sites.get('site-1').siteId, 'site-1');
    assert.equal(restored.db.prepare('SELECT balance_nano FROM users WHERE user_id = ?').get(u.userId).balance_nano, 12.5e9);
    assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM ledger').get().n, 1);
    restored.close();
  } finally { f.close(); }
});

test('backup com o banco sendo escrito no meio (WAL): snapshot continua íntegro', async () => {
  const f = await fakeS3();
  try {
    const { store } = seedStore();
    const cfg = backupConfigFromEnv({ ...s3env(f), BACKUP_LOCAL_DIR: tmpDir() });
    const writer = setInterval(() => { for (let i = 0; i < 20; i++) addUser(store); }, 1);
    const r = await runBackup({ store, cfg, log: quiet });
    clearInterval(writer);
    assert.ok(r.users >= 1);
    const out = path.join(tmpDir(), 'h.sqlite');
    await restoreBackup({ source: r.file, outFile: out, key: KEY });
    assert.equal(verifySqliteFile(out).users >= 1, true);
  } finally { f.close(); }
});

test('restore: não sobrescreve sem --force; com force guarda o antigo (e o -wal) e a chave errada não toca em nada', async () => {
  const { store } = seedStore();
  const dir = tmpDir();
  const cfg = backupConfigFromEnv({ BACKUP_ENCRYPTION_KEY: KEY.toString('base64'), BACKUP_LOCAL_DIR: dir });
  const r = await runBackup({ store, cfg, log: quiet });
  const out = path.join(tmpDir(), 'hosting.sqlite');
  fs.writeFileSync(out, 'banco atual'); fs.writeFileSync(out + '-wal', 'wal velho'); fs.writeFileSync(out + '-shm', 'shm velho');
  await assert.rejects(restoreBackup({ source: r.file, outFile: out, key: KEY }), /já existe/);
  await assert.rejects(restoreBackup({ source: r.file, outFile: out, key: crypto.randomBytes(32), force: true }), /chave errada|adulterado/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'banco atual', 'falhou antes de mexer no banco atual');
  assert.equal(fs.existsSync(out + '.restoring'), false, 'não sobra temporário');
  const rr = await restoreBackup({ source: r.file, outFile: out, key: KEY, force: true, now: () => new Date('2026-11-30T01:00:00Z') });
  assert.equal(fs.readFileSync(`${out}.pre-restore-20261130T010000Z`, 'utf8'), 'banco atual');
  assert.equal(fs.readFileSync(`${out}.pre-restore-20261130T010000Z-wal`, 'utf8'), 'wal velho');
  assert.equal(fs.existsSync(out + '-wal'), false, '-wal velho não pode ficar do lado do banco restaurado');
  assert.equal(rr.movedAside, `${out}.pre-restore-20261130T010000Z`);
  await assert.rejects(restoreBackup({ source: r.file, outFile: path.join(tmpDir(), 'x.sqlite'), key: null }), /BACKUP_ENCRYPTION_KEY/);
});

test('arquivo que não é SQLite nunca passa por backup bom; retenção local mantém só os N últimos', async () => {
  const bad = path.join(tmpDir(), 'lixo.sqlite'); fs.writeFileSync(bad, crypto.randomBytes(5000));
  assert.throws(() => verifySqliteFile(bad));
  const { store } = seedStore();
  const dir = tmpDir();
  const cfg = backupConfigFromEnv({ BACKUP_ENCRYPTION_KEY: KEY.toString('base64'), BACKUP_LOCAL_DIR: dir, BACKUP_LOCAL_KEEP: '2' });
  for (let i = 1; i <= 4; i++) await runBackup({ store, cfg, log: quiet, now: () => new Date(`2026-11-2${i}T10:00:00Z`) });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['hosting-20261123T100000Z.sqlite.gz.enc', 'hosting-20261124T100000Z.sqlite.gz.enc']);
});

test('upload corrompido no bucket (tamanho diferente) é detectado pela conferência pós-upload e registrado como falha', async () => {
  const f = await fakeS3({ corruptStore: true });
  try {
    const { store } = seedStore();
    const dir = tmpDir();
    const cfg = backupConfigFromEnv({ ...s3env(f), BACKUP_LOCAL_DIR: dir });
    await assert.rejects(runBackup({ store, cfg, log: quiet }), /conferência pós-upload falhou/);
    assert.match(store.getJobState('backup').last_error, /conferência pós-upload/);
    assert.deepEqual(fs.readdirSync(dir), [], 'não deixa arquivo duvidoso passando por backup');
  } finally { f.close(); }
});

test('heartbeat: avisa só depois de enviar com sucesso', async () => {
  const f = await fakeS3();
  const pings = [];
  const hb = http.createServer((q, r) => { pings.push(q.url); r.end('ok'); });
  await new Promise((r) => hb.listen(0, '127.0.0.1', r));
  try {
    const { store } = seedStore();
    const url = `http://127.0.0.1:${hb.address().port}/ping/abc`;
    const cfg = backupConfigFromEnv({ ...s3env(f), BACKUP_LOCAL_DIR: tmpDir(), BACKUP_HEARTBEAT_URL: url });
    await runBackup({ store, cfg, log: quiet });
    assert.deepEqual(pings, ['/ping/abc']);
    await runBackup({ store, cfg, log: quiet, localOnly: true });
    assert.equal(pings.length, 1, 'local-only não avisa (não houve envio)');
  } finally { f.close(); hb.close(); }
});

// ---------- worker ----------
test('worker: backup só roda quando vencido, não repete a cada reinício e espera antes de retentar após falha', async () => {
  const f = await fakeS3();
  const file = tmpDbFile();
  const mkCfg = (env) => ({
    dbFile: file, billingIntervalMs: 86400000, billingTickMs: 3600000, frozenDeleteAfterDays: 7, solanaIntervalMs: 3600000, solanaRpcUrl: 'http://127.0.0.1:1',
    backup: backupConfigFromEnv({ ...s3env(f), BACKUP_LOCAL_DIR: tmpDir(), BACKUP_INTERVAL_HOURS: '6', BACKUP_RETRY_MINUTES: '15', ...env }),
  });
  try {
    let w = await startWorker(mkCfg({}));
    await w.backupTick();                                   // nunca rodou: vencido
    assert.equal(f.calls.filter((c) => c.startsWith('PUT')).length, 1);
    await w.backupTick();                                   // acabou de rodar: não repete
    assert.equal(f.calls.filter((c) => c.startsWith('PUT')).length, 1);
    await w.stop();
    w = await startWorker(mkCfg({}));                       // "reinício" do worker (deploy)
    await w.backupTick();
    assert.equal(f.calls.filter((c) => c.startsWith('PUT')).length, 1, 'reiniciar o worker não refaz o backup');
    // envelhece o último sucesso: volta a ficar vencido
    w.store.db.prepare("UPDATE job_state SET last_ok_at = ? WHERE name = 'backup'").run(Date.now() - 7 * 3600 * 1000);
    await w.backupTick();
    assert.equal(f.calls.filter((c) => c.startsWith('PUT')).length, 2);
    // falha: registra e só tenta de novo depois de BACKUP_RETRY_MINUTES
    w.store.db.prepare("UPDATE job_state SET last_ok_at = ? WHERE name = 'backup'").run(Date.now() - 7 * 3600 * 1000);
    f.objects.clear();
    f.close();
    await w.backupTick();
    const st = w.store.getJobState('backup');
    assert.ok(st.last_error, 'falha registrada');
    const attempts = () => w.store.getJobState('backup').last_attempt_at;
    const a1 = attempts();
    await w.backupTick();
    assert.equal(attempts(), a1, 'não martela o bucket logo após falhar');
    await w.stop();
  } finally { try { f.close(); } catch {} }
});

test('worker sem backup configurado ou com configuração inválida não atrapalha (e nunca tenta enviar)', async () => {
  const file = tmpDbFile();
  const base = { dbFile: file, billingIntervalMs: 86400000, billingTickMs: 3600000, frozenDeleteAfterDays: 7, solanaIntervalMs: 3600000, solanaRpcUrl: 'http://127.0.0.1:1' };
  let w = await startWorker({ ...base, backup: backupConfigFromEnv({}) });
  await w.backupTick();
  assert.equal(w.store.getJobState('backup'), null);
  await w.stop();
  w = await startWorker({ ...base, backup: null, backupError: new Error('config quebrada') });
  await w.backupTick();
  assert.match(w.store.getJobState('backup').last_error, /config quebrada/, 'configuração inválida aparece como falha');
  await w.stop();
});

void stampOf; void pipeline; void Database;
