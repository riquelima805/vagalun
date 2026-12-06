'use strict';
const fs = require('fs'), path = require('path');
const { validId } = require('./protocol');

/** data/fn/<tenantId>/{code.lua, meta.json, db.sqlite}. Escrita atômica (tmp + fsync + rename). Igual ao TenantStore.kt. */
class TenantStore {
  constructor(dataDir) { this.root = path.join(dataDir, 'fn'); fs.mkdirSync(this.root, { recursive: true, mode: 0o700 }); this.cache = new Map(); }
  dir(t) { if (!validId(t)) throw new Error('invalid tenantId'); return path.join(this.root, t); }
  dbFile(t) { return path.join(this.dir(t), 'db.sqlite'); }
  get(t) {
    if (this.cache.has(t)) return this.cache.get(t);
    let m = null; try { m = JSON.parse(fs.readFileSync(path.join(this.dir(t), 'meta.json'), 'utf8')); } catch { }
    if (m && typeof m.tenantId === 'string') { this.cache.set(t, m); return m; } return null;
  }
  code(t) { try { return fs.readFileSync(path.join(this.dir(t), 'code.lua')); } catch { return null; } }
  list() {
    let names = []; try { names = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { }
    return names.filter(validId).map((n) => this.get(n)).filter(Boolean).sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  }
  put(meta, code) { fs.mkdirSync(this.dir(meta.tenantId), { recursive: true, mode: 0o700 }); this._atomic(path.join(this.dir(meta.tenantId), 'code.lua'), code); this._meta(meta); }
  bumpEpoch(t, epoch) { const m = this.get(t); if (m && epoch > m.leaseEpoch) this._meta({ ...m, leaseEpoch: epoch }); }
  delete(t) { this.cache.delete(t); fs.rmSync(this.dir(t), { recursive: true, force: true }); }
  _meta(m) { this._atomic(path.join(this.dir(m.tenantId), 'meta.json'), Buffer.from(JSON.stringify(m))); this.cache.set(m.tenantId, m); }
  _atomic(dest, data) {
    const tmp = dest + '.tmp', fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, dest);
  }
}
module.exports = { TenantStore };
