'use strict';
// Backup/restauração. Formato .vlbak IDÊNTICO ao do app Android (BackupManager.kt): "VLBK1\n" + u32 BE tamanho + cabeçalho JSON + payload
// (opcionalmente AES-256-GCM, chave PBKDF2-HMAC-SHA256 200k, AAD "vlbak1:<tenant>", tag de 16 bytes no fim). O app importa o que o nó gera, e vice-versa.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { exec } = require('child_process');
const { sha256hex, log } = require('./util');

const MAGIC = Buffer.from('VLBK1\n'), ITER = 200_000;
const sha256File = (f) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const key = (pass, salt, iter) => crypto.pbkdf2Sync(pass, salt, iter, 32, 'sha256');
const mk = (d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 });

class BackupManager {
  constructor(cfg, tenants, engine, keys) {
    this.cfg = cfg; this.tenants = tenants; this.engine = engine; this.keys = keys;
    this.last = new Map(); this.timer = null; this.running = false;
    this.tmp = path.join(cfg.dataDir, 'tmp'); mk(this.tmp);
  }

  // ---------------- snapshot / .vlbak ----------------
  async snapshot(tenant) {
    mk(this.tenants.dir(tenant));
    const f = path.join(this.tenants.dir(tenant), 'snapshot.sqlite'); fs.rmSync(f, { force: true });
    const err = await this.engine.backupTo(tenant, f); if (err) throw new Error('backup: ' + err);
    return { file: f, size: fs.statSync(f).size, sha256: await sha256File(f), createdAt: Date.now() };
  }

  /** Escreve o .vlbak de um conteúdo (arquivo) em outPath. pass vazio => sem cifra. */
  async _writeVlbak(srcFile, outPath, hdrExtra, aadName, pass) {
    const size = fs.statSync(srcFile).size, sha = await sha256File(srcFile);
    const hdr = { v: 1, ...hdrExtra, createdAt: Date.now(), size, sha256: sha };
    let cipher = null;
    if (pass) {
      const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
      cipher = crypto.createCipheriv('aes-256-gcm', key(pass, salt, ITER), iv); cipher.setAAD(Buffer.from('vlbak1:' + aadName));
      Object.assign(hdr, { enc: 'aes-gcm', kdf: 'pbkdf2-sha256', iter: ITER, salt: salt.toString('base64'), iv: iv.toString('base64') });
    } else hdr.enc = 'none';
    const h = Buffer.from(JSON.stringify(hdr)), len = Buffer.alloc(4); len.writeUInt32BE(h.length);
    const tmp = outPath + '.tmp'; mk(path.dirname(outPath));
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, Buffer.concat([MAGIC, len, h]));
      const inp = fs.openSync(srcFile, 'r'); const buf = Buffer.alloc(64 * 1024); let n;
      try { while ((n = fs.readSync(inp, buf, 0, buf.length, null)) > 0) fs.writeSync(fd, cipher ? cipher.update(buf.subarray(0, n)) : buf.subarray(0, n)); } finally { fs.closeSync(inp); }
      if (cipher) { fs.writeSync(fd, cipher.final()); fs.writeSync(fd, cipher.getAuthTag()); }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, outPath); return hdr;
  }

  /** Lê um .vlbak (inteiro em memória: limitado à cota do banco, 32 MB), decifra e confere o sha256. Devolve {hdr, data} ou {error}. */
  readVlbak(file, pass) {
    try {
      const b = fs.readFileSync(file);
      if (!b.subarray(0, MAGIC.length).equals(MAGIC)) return { error: 'arquivo não é um backup .vlbak' };
      const hl = b.readUInt32BE(MAGIC.length); if (hl <= 0 || hl > 8192) return { error: 'cabeçalho inválido' };
      const hdr = JSON.parse(b.subarray(MAGIC.length + 4, MAGIC.length + 4 + hl).toString()); let data = b.subarray(MAGIC.length + 4 + hl);
      if (hdr.enc === 'aes-gcm') {
        if (!pass) return { error: 'backup cifrado: informe a senha (BACKUP_PASSPHRASE)' };
        const d = crypto.createDecipheriv('aes-256-gcm', key(pass, Buffer.from(hdr.salt, 'base64'), hdr.iter), Buffer.from(hdr.iv, 'base64'));
        d.setAAD(Buffer.from('vlbak1:' + (hdr.kind === 'node-state' ? 'node-state' : hdr.tenantId)));
        d.setAuthTag(data.subarray(data.length - 16));
        try { data = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]); } catch { return { error: 'senha errada ou arquivo adulterado' }; }
      }
      if (sha256hex(data) !== hdr.sha256) return { error: 'sha256 não confere (arquivo corrompido ou senha errada)' };
      return { hdr, data };
    } catch (e) { return { error: 'falha: ' + e.message }; }
  }

  async exportTenant(tenant, outPath, pass = this.cfg.backupPassphrase) {
    const snap = await this.snapshot(tenant);
    try { return await this._writeVlbak(snap.file, outPath, { tenantId: tenant }, tenant, pass); } finally { fs.rmSync(snap.file, { force: true }); }
  }
  async importTenant(tenant, vlbakFile, pass = this.cfg.backupPassphrase) {
    const r = this.readVlbak(vlbakFile, pass); if (r.error) return r.error;
    if (r.hdr.kind === 'node-state') return 'isto é um backup de estado do nó, use "restore-state"';
    mk(this.tenants.dir(tenant)); const staged = path.join(this.tenants.dir(tenant), 'restore.stage'); fs.writeFileSync(staged, r.data, { mode: 0o600 });
    try { return await this.restoreFromFile(tenant, staged); } finally { fs.rmSync(staged, { force: true }); }
  }

  /** Valida (integrity_check) e substitui o banco. Segura TODAS as permissões do site: nenhuma invocação roda durante a troca. Mantém o anterior se falhar. */
  async restoreFromFile(tenant, file) {
    const v = await this.engine.verifyFile(file); if (v !== 'ok') return 'banco do backup inválido: ' + v;
    if (fs.statSync(file).size > this.engine.quota()) return `backup maior que a cota do cliente (${this.cfg.dbQuotaMb} MB)`;
    return this.engine.lockFor(tenant).exclusive(async () => {
      const dir = this.tenants.dir(tenant), dest = path.join(dir, 'db.sqlite'), prev = dest + '.prev';
      fs.rmSync(prev, { force: true });
      if (fs.existsSync(dest)) fs.renameSync(dest, prev);
      fs.rmSync(dest + '-wal', { force: true }); fs.rmSync(dest + '-shm', { force: true });
      try { fs.renameSync(file, dest); } catch { fs.copyFileSync(file, dest); }
      const chk = await this.engine.integrity(tenant);
      if (chk !== 'ok') { fs.rmSync(dest, { force: true }); if (fs.existsSync(prev)) fs.renameSync(prev, dest); return `pós-restauração falhou (${chk}); banco anterior mantido`; }
      fs.rmSync(prev, { force: true }); this.last.set(tenant, Date.now()); return '';
    });
  }

  // ---------------- backup automático ----------------
  tenantBackups(tenant, dir = this.cfg.backupDir) {
    const d = path.join(dir, tenant); let n = []; try { n = fs.readdirSync(d).filter((x) => x.endsWith('.vlbak')); } catch { }
    return n.sort().reverse().map((x) => path.join(d, x));        // nomes têm timestamp ISO: ordem lexicográfica = cronológica
  }
  _changedSince(tenant) {
    const base = this.tenants.dbFile(tenant); let m = 0;
    for (const s of ['', '-wal']) { try { m = Math.max(m, fs.statSync(base + s).mtimeMs); } catch { } }
    return m > (this.last.get(tenant) || 0);
  }
  async backupTenantNow(tenant, force = false) {
    if (!force && !this._changedSince(tenant)) return null;
    if (!fs.existsSync(this.tenants.dbFile(tenant))) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-'), out = path.join(this.cfg.backupDir, tenant, `${tenant}-${stamp}.vlbak`);
    const started = Date.now();
    await this.exportTenant(tenant, out); this.last.set(tenant, started);
    this._prune(this.cfg.backupDir, tenant); await this._mirror(out, tenant); await this._hook(out); return out;
  }
  _prune(dir, tenant) { for (const f of this.tenantBackups(tenant, dir).slice(this.cfg.backupKeep)) fs.rmSync(f, { force: true }); }
  async _mirror(file, sub) {
    if (!this.cfg.backupMirrorDir) return;
    try { const d = path.join(this.cfg.backupMirrorDir, sub); mk(d); fs.copyFileSync(file, path.join(d, path.basename(file))); this._prune(this.cfg.backupMirrorDir, sub); }
    catch (e) { log('[backup] espelho falhou:', e.message); }
  }
  _hook(file) {
    if (!this.cfg.backupHook) return Promise.resolve();
    return new Promise((res) => exec(this.cfg.backupHook, { env: { ...process.env, VL_BACKUP_FILE: file }, timeout: 120000 }, (err) => { if (err) log('[backup] hook falhou:', err.message); res(); }));
  }

  /** Estado do nó: identidade (seed) + meta/código de todos os clientes. Sem isso, perder o disco = perder o nome no signaling e a época (anti-rollback). */
  async backupStateNow() {
    const state = { identitySeedHex: this.keys.seed.toString('hex'), nodeId: this.keys.nodeId, tenants: this.tenants.list().map((m) => ({ meta: m, code: (this.tenants.code(m.tenantId) || Buffer.alloc(0)).toString('base64') })) };
    const f = path.join(this.tmp, 'state.json'); fs.writeFileSync(f, JSON.stringify(state), { mode: 0o600 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-'), out = path.join(this.cfg.backupDir, '_node', `node-state-${stamp}.vlbak`);
    try { await this._writeVlbak(f, out, { kind: 'node-state', tenantId: '_node' }, 'node-state', this.cfg.backupPassphrase); } finally { fs.rmSync(f, { force: true }); }
    this._prune(this.cfg.backupDir, '_node'); await this._mirror(out, '_node');
    if (!this.cfg.backupPassphrase && !this._warned) { this._warned = true; log('[backup] AVISO: sem BACKUP_PASSPHRASE o backup guarda a chave do nó e os dados em claro (arquivos 0600).'); }
    return out;
  }
  async restoreState(file, pass = this.cfg.backupPassphrase) {
    const r = this.readVlbak(file, pass); if (r.error) return r.error;
    let st; try { st = JSON.parse(r.data.toString()); } catch { return 'estado inválido'; }
    this.keys.restoreSeed(Buffer.from(st.identitySeedHex, 'hex'));
    for (const t of st.tenants || []) this.tenants.put(t.meta, Buffer.from(t.code, 'base64'));
    return '';
  }

  async runAll(force = false) {
    if (this.running) return; this.running = true;
    try {
      for (const m of this.tenants.list()) {
        try { const o = await this.backupTenantNow(m.tenantId, force); if (o) log('[backup]', m.tenantId, '->', path.basename(o)); }
        catch (e) { log('[backup] falha em', m.tenantId, e.message); }
      }
      try { await this.backupStateNow(); } catch (e) { log('[backup] estado falhou:', e.message); }
      this.cleanup();
    } finally { this.running = false; }
  }
  cleanup() {   // sobras de operações interrompidas (snapshot expirado, upload de restore abandonado)
    for (const m of this.tenants.list()) {
      const d = this.tenants.dir(m.tenantId);
      for (const f of fs.readdirSync(d)) if (/^(restore-.*\.part|restore\.stage|snapshot\.sqlite|.*\.tmp)$/.test(f)) { try { if (Date.now() - fs.statSync(path.join(d, f)).mtimeMs > 15 * 60_000) fs.rmSync(path.join(d, f), { force: true }); } catch { } }
    }
  }
  start() {
    if (this.cfg.backupIntervalMin <= 0) return;
    this.timer = setInterval(() => this.runAll().catch(() => { }), this.cfg.backupIntervalMin * 60_000); this.timer.unref();
  }
  async stop() { clearInterval(this.timer); if (this.cfg.backupOnShutdown) await this.runAll(); }

  /** No boot: banco ausente/corrompido => restaura o backup válido mais recente (local, depois espelho). */
  async recoverOnBoot() {
    for (const m of this.tenants.list()) {
      const db = this.tenants.dbFile(m.tenantId), exists = fs.existsSync(db);
      if (exists && (await this.engine.integrity(m.tenantId)) === 'ok') continue;
      if (exists) { const q = db + '.corrupt-' + Date.now(); fs.renameSync(db, q); fs.rmSync(db + '-wal', { force: true }); fs.rmSync(db + '-shm', { force: true }); log('[recover]', m.tenantId, 'banco corrompido guardado em', path.basename(q)); }
      const cands = [...this.tenantBackups(m.tenantId), ...(this.cfg.backupMirrorDir ? this.tenantBackups(m.tenantId, this.cfg.backupMirrorDir) : [])];
      let ok = false;
      for (const f of cands) { const e = await this.importTenant(m.tenantId, f); if (!e) { log('[recover]', m.tenantId, 'restaurado de', path.basename(f)); ok = true; break; } log('[recover] ignorando', path.basename(f), '-', e); }
      if (!ok && !exists) log('[recover]', m.tenantId, 'sem banco e sem backup válido (será criado vazio no 1º uso)');
    }
  }
  /** Disco novo/zerado: se não há identidade mas há backup de estado, restaura identidade + clientes + bancos. */
  async recoverStateIfEmpty(wasNewIdentity) {
    if (!wasNewIdentity) return false;
    const dirs = [path.join(this.cfg.backupDir, '_node')].concat(this.cfg.backupMirrorDir ? [path.join(this.cfg.backupMirrorDir, '_node')] : []);
    for (const d of dirs) {
      let n = []; try { n = fs.readdirSync(d).filter((x) => x.endsWith('.vlbak')).sort().reverse(); } catch { }
      for (const x of n) { const e = await this.restoreState(path.join(d, x)); if (!e) { log('[recover] identidade e clientes restaurados de', x); return true; } log('[recover] estado', x, '-', e); }
    }
    return false;
  }
}
module.exports = { BackupManager };
