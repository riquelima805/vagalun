'use strict';
// Porta de handler/FunctionsRequestHandler.kt + admission/Admission.kt + handler/TrustStore.kt
const fs = require('fs'), os = require('os'), path = require('path');
const { ERR, ProtocolError, E, validId, validSite, Canon, parseInvoke, Fx } = require('./protocol');
const { sha256hex, verifyB58 } = require('./util');

const CHUNK = 512 * 1024, MAX_BUNDLE_WIRE = 900 * 1024, FILE_EXT = new Set(['lua', 'sql', 'json', 'txt']);

class Reply { constructor(header, body = Buffer.alloc(0)) { this.header = header; this.body = body; } }

class Admission {   // no VPS não há bateria/calor: vale fila, CPU média (10 s) e RAM livre (importante com 1 GB)
  constructor(cfg) { this.cfg = cfg; this.win = []; }
  _trim(now) { while (this.win.length && now - this.win[0][0] > 10_000) this.win.shift(); }
  cpuPct() { const now = Date.now(); this._trim(now); return Math.round(this.win.reduce((a, x) => a + x[1], 0) * 100 / 10_000); }
  recordCpu(ms) { const now = Date.now(); this.win.push([now, ms]); this._trim(now); }
  check(depth) {
    if (depth >= this.cfg.maxQueue) return 'BUSY';
    if (this.cpuPct() >= this.cfg.cpuCeilingPct) return 'BUSY';
    if (os.freemem() / 1048576 < this.cfg.minFreeMb) return 'BUSY';
    return null;
  }
}

class FunctionsRequestHandler {
  constructor(cfg, engine, tenants, keys, backups) {
    this.cfg = cfg; this.engine = engine; this.tenants = tenants; this.keys = keys; this.backups = backups;
    this.admission = new Admission(cfg); this.active = 0; this.waiting = 0; this.served = 0; this.refused = 0;
    this.replay = new Map(); this.snapshots = new Map(); this.startedAt = Date.now(); this.waitq = [];
  }
  isGateway(p) { return this.cfg.gatewayPubkeys.includes(p); }
  isOwner(p) { return this.cfg.allowedOwners.includes(p); }
  queueDepth() { return this.active + this.waiting; }

  /** Chamado pelo WebSocket: fila cheia => busy imediato; senão executa com no máximo maxConcurrent ao mesmo tempo. */
  async submit(header, payload) {
    if (this.waiting >= this.cfg.maxQueue) { this.refused++; return this.error(header, 'BUSY', 'queue full'); }
    this.waiting++;
    if (this.active >= this.cfg.maxConcurrent) await new Promise((r) => this.waitq.push(r));
    this.waiting--; this.active++;
    try { return await this.handle(header, payload); }
    finally { this.active--; const n = this.waitq.shift(); if (n) n(); }
  }

  async handle(h, payload) {
    try {
      switch (h.op) {
        case 'invoke': return await this.invoke(h, payload);
        case 'fn_deploy': return h.bundleHash !== undefined ? await this.deployBundle(h, payload) : await this.deploy(h, payload);
        case 'fn_backup_info': return await this.backupInfo(h);
        case 'fn_backup_get': return this.backupGet(h);
        case 'fn_restore_put': return await this.restorePut(h, payload);
        case 'fn_delete': return await this.del(h);
        case 'fn_status': return this.status();
        default: return this.error(h, 'BAD_REQUEST', 'unknown op');
      }
    } catch (e) {
      if (e instanceof ProtocolError) { this.refused++; return this.error(h, e.code, e.message); }
      return this.error(h, 'HOST_FAIL', `${e.name}: ${e.message}`);
    }
  }

  async invoke(j, body) {
    const h = parseInvoke(j);
    if (body.length > (Fx.isLeg(h.path) ? Fx.MAX_LEG_BODY : this.cfg.maxReqBytes)) throw E('BAD_REQUEST', 'request body too large');
    const tA = process.hrtime.bigint();
    this.checkFresh(h.ts);
    if (!this.isGateway(h.gw)) throw E('BAD_SIGNATURE', 'gateway not trusted');
    if (!verifyB58(h.gw, Canon.invoke(h, sha256hex(body)), h.sig)) throw E('BAD_SIGNATURE', 'bad invoke signature');
    const tB = process.hrtime.bigint();
    const adm = this.admission.check(this.queueDepth() - 1); if (adm) { this.refused++; throw E(adm, 'admission refused'); }
    const tC = process.hrtime.bigint();
    const meta = this.tenants.get(h.tenantId);
    // contrato do gateway: sem o pacote esperado => unknown_bundle; vem ANTES do registro de replay (sem efeito colateral)
    if (h.bundleHash && (!meta || meta.bundleHash !== h.bundleHash)) throw E('UNKNOWN_BUNDLE', `bundle ${h.bundleHash.slice(0, 12)} not on this node`);
    Fx.guard(h.method, h.path);
    this.checkReplay('inv:' + h.reqId);
    if (!meta) throw E('NOT_FOUND', 'tenant not deployed');
    if (meta.siteId && meta.siteId !== h.siteId) throw E('NOT_FOUND', 'site mismatch');
    const writes = h.method !== 'GET' && h.method !== 'HEAD';
    if (writes && h.epoch < meta.leaseEpoch) throw E('STALE_EPOCH', `epoch ${h.epoch} < lease ${meta.leaseEpoch}`);
    if (h.epoch > meta.leaseEpoch) this.tenants.bumpEpoch(h.tenantId, h.epoch);
    const tD = process.hrtime.bigint();
    const r = await this.engine.invoke(h.tenantId, h.method, h.path, h.query, h.headers, body, h.maxMs);
    const tE = process.hrtime.bigint();
    this.admission.recordCpu(r.cpuMs); this.served++;
    const ms = (a, b) => Number(b - a) / 1e6;
    return this.invokeReply(h.reqId, r, { verifyMs: ms(tA, tB), admitMs: ms(tB, tC), metaMs: ms(tC, tD), engineMs: ms(tD, tE) });
  }

  invokeReply(reqId, r, stages) {
    const ok = r.code === null, E_ = r.code ? ERR[r.code] : null;
    const status = r.status ?? (E_ ? E_[1] : 200), sha = sha256hex(r.body);
    const hj = { ok, status, reqId, headers: r.headers, cpuMs: r.cpuMs, instr: r.instr, dbReads: r.dbReads, dbWrites: r.dbWrites, bytesOut: r.body.length, wallMs: r.wallMs, peakMemKb: r.peakMemKb, startMs: r.startMs, bodySha256: sha, nodePubkey: this.keys.pubB58 };
    if (r.fx) { try { hj.fx = JSON.parse(r.fx); } catch { throw E('SCRIPT_ERROR', 'fx: invalid effects json'); } }
    if (E_) { hj.code = E_[0]; hj.err = E_[0]; } if (r.err) hj.detail = r.err;
    const tS = process.hrtime.bigint();
    hj.nodeSig = this.keys.sign(Canon.response(reqId, status, sha)).toString('base64');
    stages.signMs = Number(process.hrtime.bigint() - tS) / 1e6; hj.stageMs = stages;
    return new Reply(hj, r.body);
  }

  // ------------------------------------------------------------ deploy (single-file, assinado pelo dono)
  async deploy(j, code) {
    const tenant = String(j.tenantId ?? ''), site = String(j.siteId ?? ''), owner = String(j.owner ?? ''), version = Number.isFinite(Number(j.version)) ? Math.trunc(Number(j.version)) : -1;
    const pkg = String(j.packageSha256 ?? ''), sig = String(j.sig ?? '');
    if (!validId(tenant) || !validId(site) || version < 0) throw E('BAD_REQUEST', 'invalid ids/version');
    if (!code.length || code.length > this.cfg.maxReqBytes) throw E('BAD_REQUEST', 'invalid package size');
    if (!this.isOwner(owner)) throw E('FORBIDDEN', 'owner not allowed on this node');
    if (!verifyB58(owner, Canon.fnManifest(tenant, site, version, pkg, owner), sig)) throw E('BAD_SIGNATURE', 'bad manifest signature');
    if (sha256hex(code) !== pkg) throw E('BAD_SIGNATURE', 'package hash mismatch');
    const cur = this.tenants.get(tenant);
    if (cur) { if (cur.owner !== owner) throw E('FORBIDDEN', 'tenant belongs to another owner'); if (version <= cur.version) throw E('STALE_EPOCH', `version ${version} <= current ${cur.version}`); }
    else if (this.tenants.list().length >= this.cfg.maxTenants) throw E('QUOTA', 'node is full (maxTenants)');
    this.tenants.put({ tenantId: tenant, siteId: site, version, owner, packageSha256: pkg, leaseEpoch: cur?.leaseEpoch ?? 0, deployedAt: Date.now(), bundleHash: '' }, code);
    return new Reply({ ok: true, status: 200, tenantId: tenant, version });
  }

  // ------------------------------------------------------------ deploy de pacote (formato do backend), assinado pelo GATEWAY
  async deployBundle(j, body) {
    const tenant = String(j.tenantId ?? ''), site = String(j.siteId ?? ''), bundle = String(j.bundleHash ?? '');
    const version = Number.isFinite(Number(j.version)) ? Math.trunc(Number(j.version)) : 0, gw = String(j.gw ?? ''), sig = String(j.sig ?? ''), ts = Number.isFinite(Number(j.ts)) ? Math.trunc(Number(j.ts)) : -1;
    if (!validId(tenant) || (site && !validSite(site)) || !bundle || bundle.length > 128 || bundle.includes('\n')) throw E('BAD_REQUEST', 'invalid tenantId/siteId/bundleHash');
    if (!body.length || body.length > MAX_BUNDLE_WIRE) throw E('BAD_REQUEST', 'invalid bundle size');
    this.checkFresh(ts);
    if (!this.isGateway(gw)) throw E('BAD_SIGNATURE', 'gateway not trusted');
    if (!verifyB58(gw, Canon.deployBundle(tenant, site, version, bundle, sha256hex(body), ts), sig)) throw E('BAD_SIGNATURE', 'bad deploy signature');
    this.checkReplay('dep:' + sig);
    let filesJ; try { filesJ = JSON.parse(body.toString('utf8')).files; if (!filesJ || typeof filesJ !== 'object') throw 0; } catch { throw E('BAD_REQUEST', 'body must be {"files":{...}}'); }
    const files = {}; let total = 0, count = 0;
    for (const name of Object.keys(filesJ)) {
      const ext = name.includes('.') ? name.split('.').pop() : '';
      if (!name || name.length > 200 || name.startsWith('/') || name.includes('..') || name.includes('\\') || /[\x00-\x1f]/.test(name) || !FILE_EXT.has(ext)) throw E('BAD_REQUEST', 'invalid file path: ' + name.slice(0, 60));
      if (typeof filesJ[name] !== 'string' || !/^[A-Za-z0-9+/=\s]*$/.test(filesJ[name])) throw E('BAD_REQUEST', 'file not base64: ' + name.slice(0, 60));
      const bytes = Buffer.from(filesJ[name], 'base64'); total += bytes.length; count++; files[name] = bytes;
      if (count > 100 || total > 512 * 1024) throw E('BAD_REQUEST', 'bundle too large (max 100 files / 512 KB)');
    }
    const entry = (j.manifest && typeof j.manifest.entry === 'string' && j.manifest.entry) || 'fn/main.lua';
    const code = files[entry]; if (!code) throw E('BAD_REQUEST', `entry ${entry} not in files`);
    if (code.length > this.cfg.maxReqBytes) throw E('BAD_REQUEST', `entry file larger than ${this.cfg.maxReqBytes / 1024} KB`);
    const cur = this.tenants.get(tenant);
    if (cur && cur.owner !== gw) throw E('FORBIDDEN', 'tenant belongs to another owner/gateway');
    if (!cur && this.tenants.list().length >= this.cfg.maxTenants) throw E('QUOTA', 'node is full (maxTenants)');
    const mig = Object.keys(files).filter((n) => /^fn\/migrations\/[^/]+\.sql$/.test(n)).map((n) => ({ name: n, sql: files[n].toString('utf8') }));
    if (mig.length) {   // migrações aplicadas ANTES de responder ok (contrato do FUNCTIONS.md), sem nenhuma invocação rodando
      fs.mkdirSync(this.tenants.dir(tenant), { recursive: true, mode: 0o700 });
      const err = await this.engine.lockFor(tenant).exclusive(() => this.engine.migrate(tenant, mig));
      if (err) throw E('BAD_REQUEST', 'migration failed: ' + err);
    }
    this.tenants.put({ tenantId: tenant, siteId: site, version, owner: gw, packageSha256: sha256hex(code), leaseEpoch: cur?.leaseEpoch ?? 0, deployedAt: Date.now(), bundleHash: bundle }, code);
    return new Reply({ ok: true, status: 200, tenantId: tenant, bundleHash: bundle, migrations: mig.length });
  }

  // ------------------------------------------------------------ backup / restore / delete (dono do site)
  ownerOp(j, op, ...args) {
    const tenant = String(j.tenantId ?? ''), owner = String(j.owner ?? ''), ts = Number.isFinite(Number(j.ts)) ? Math.trunc(Number(j.ts)) : -1, sig = String(j.sig ?? '');
    if (!validId(tenant)) throw E('BAD_REQUEST', 'invalid tenantId');
    this.checkFresh(ts);
    const meta = this.tenants.get(tenant); if (!meta) throw E('NOT_FOUND', 'tenant not deployed');
    if (meta.owner !== owner) throw E('FORBIDDEN', 'not the tenant owner');
    if (!verifyB58(owner, Canon.op(op, tenant, ts, ...args), sig)) throw E('BAD_SIGNATURE', 'bad op signature');
    this.checkReplay('op:' + sig); return meta;
  }
  async backupInfo(j) {
    const m = this.ownerOp(j, 'backup_info');
    const adm = this.admission.check(this.queueDepth() - 1); if (adm) throw E(adm, 'admission refused');
    const snap = await this.backups.snapshot(m.tenantId); this.snapshots.set(m.tenantId, snap);
    return new Reply({ ok: true, status: 200, size: snap.size, sha256: snap.sha256, snapshotId: snap.createdAt, maxChunk: CHUNK });
  }
  backupGet(j) {
    const off = Number.isFinite(Number(j.offset)) ? Math.trunc(Number(j.offset)) : -1, len = Number.isFinite(Number(j.length)) ? Math.trunc(Number(j.length)) : -1;
    const m = this.ownerOp(j, 'backup_get', String(off), String(len));
    const snap = this.snapshots.get(m.tenantId); if (!snap) throw E('NOT_FOUND', 'no snapshot: call fn_backup_info first');
    if (Date.now() - snap.createdAt > 10 * 60_000) throw E('NOT_FOUND', 'snapshot expired');
    if (off < 0 || len <= 0 || len > CHUNK || off >= snap.size) throw E('BAD_REQUEST', 'bad range');
    const n = Math.min(len, snap.size - off), buf = Buffer.alloc(n), fd = fs.openSync(snap.file, 'r');
    try { fs.readSync(fd, buf, 0, n, off); } finally { fs.closeSync(fd); }
    return new Reply({ ok: true, status: 200, offset: off, length: n, last: off + n >= snap.size }, buf);
  }
  async restorePut(j, chunk) {
    const up = String(j.uploadId ?? ''), off = Number.isFinite(Number(j.offset)) ? Math.trunc(Number(j.offset)) : -1, total = Number.isFinite(Number(j.total)) ? Math.trunc(Number(j.total)) : -1;
    const full = String(j.fullSha256 ?? ''), last = j.last === true || j.last === 'true';
    if (!/^[a-z0-9]{8,32}$/.test(up)) throw E('BAD_REQUEST', 'invalid uploadId');
    const m = this.ownerOp(j, 'restore_put', up, String(off), String(total), full, String(last), sha256hex(chunk));
    if (total <= 0 || total > this.engine.quota() || chunk.length > CHUNK) throw E('BAD_REQUEST', 'bad total/chunk');
    const f = path.join(this.tenants.dir(m.tenantId), `restore-${up}.part`), have = fs.existsSync(f) ? fs.statSync(f).size : 0;
    if (off !== have) return new Reply({ ok: false, status: 409, code: 'bad_request', err: 'bad_request', detail: 'offset mismatch', have });
    if (have + chunk.length > total) throw E('BAD_REQUEST', 'chunk beyond total');
    const fd = fs.openSync(f, 'a', 0o600); try { fs.writeSync(fd, chunk); } finally { fs.closeSync(fd); }
    if (!last) return new Reply({ ok: true, status: 200, have: fs.statSync(f).size });
    if (fs.statSync(f).size !== total) { fs.rmSync(f, { force: true }); throw E('BAD_REQUEST', 'size != total'); }
    const sha = await new Promise((res, rej) => { const h = require('crypto').createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
    if (sha !== full) { fs.rmSync(f, { force: true }); throw E('BAD_SIGNATURE', 'fullSha256 mismatch'); }
    const err = await this.backups.restoreFromFile(m.tenantId, f); fs.rmSync(f, { force: true });
    if (err) throw E('BAD_REQUEST', err);
    return new Reply({ ok: true, status: 200, restored: true });
  }
  async del(j) {
    const m = this.ownerOp(j, 'delete');
    await this.engine.lockFor(m.tenantId).exclusive(async () => {
      // apaga o cliente mas guarda um último .vlbak antes (rede de segurança contra "delete" por engano)
      try { await this.backups.backupTenantNow(m.tenantId, true); } catch { }
      this.tenants.delete(m.tenantId);
    });
    this.engine.locks.delete(m.tenantId);
    return new Reply({ ok: true, status: 200 });
  }
  status() {
    return new Reply({ ok: true, status: 200, role: 'lab', cap: 'compute', queue: this.queueDepth(), cpuPct: this.admission.cpuPct(), tenants: this.tenants.list().length,
      served: this.served, refused: this.refused, node: this.keys.pubB58, name: this.keys.nodeId, impl: 'node', uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      freeMb: Math.floor(os.freemem() / 1048576) });
  }

  checkFresh(ts) { if (Math.abs(Date.now() - ts) > this.cfg.tsSkewSec * 1000) throw E('BAD_SIGNATURE', 'timestamp outside allowed skew'); }
  checkReplay(k) { if (this.replay.has(k)) throw E('BAD_SIGNATURE', 'replayed request'); this.replay.set(k, Date.now()); if (this.replay.size > 8192) this.replay.delete(this.replay.keys().next().value); }
  error(h, c, msg) {
    const e = ERR[c];
    return new Reply({ ok: false, status: e[1], err: e[0], code: e[0], detail: msg, reqId: String(h?.reqId ?? ''), cpuMs: 0, instr: 0, dbReads: 0, dbWrites: 0, bytesOut: 0 });
  }
}
module.exports = { FunctionsRequestHandler };
