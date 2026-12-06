'use strict';
const { callHost } = require('./host');
const { W, R, TenantLock } = require('./util');
const { Fx } = require('./protocol');

const VL = { OK: 0, SCRIPT_ERROR: 1, TIMEOUT: 2, OOM: 3, QUOTA: 4, SANDBOX: 5, HOST_FAIL: 6 };
const CODE_NAME = { [VL.SCRIPT_ERROR]: 'SCRIPT_ERROR', [VL.TIMEOUT]: 'TIMEOUT', [VL.OOM]: 'OOM', [VL.QUOTA]: 'QUOTA', [VL.SANDBOX]: 'SANDBOX_VIOLATION' };
const fail = (code, err, wallMs = 0) => ({ code, status: null, headers: {}, body: Buffer.alloc(0), cpuMs: 0, instr: 0, dbReads: 0, dbWrites: 0, peakMemKb: 0, err, wallMs, log: '', startMs: 0, fx: null });

class FunctionsEngine {
  constructor(cfg, tenants) { this.cfg = cfg; this.tenants = tenants; this.locks = new Map(); }
  lockFor(t) { let l = this.locks.get(t); if (!l) { l = new TenantLock(this.cfg.maxPerSite); this.locks.set(t, l); } return l; }
  quota() { return this.cfg.dbQuotaMb * 1024 * 1024; }
  limits(maxMsReq = 0) {
    const c = this.cfg, ms = maxMsReq > 0 && maxMsReq < c.maxMs ? maxMsReq : c.maxMs;
    return [c.maxInstr, c.maxMemMb * 1024 * 1024, ms, c.maxDbCalls, c.maxRespBytes, c.patternBudget, 8192, 4 * 1024 * 1024];
  }

  /** Executa UMA invocação num processo vl-host novo (isolamento por pedido; morre sozinho no timeout/OOM). */
  async invoke(tenantId, method, path, query, headers, body, maxMsReq = 0) {
    const t0 = Date.now(), wall = () => Date.now() - t0;
    const code = this.tenants.code(tenantId); if (!code) return fail('NOT_FOUND', 'tenant not deployed');
    const L = this.limits(maxMsReq), maxMs = L[2];
    let hdr = ''; for (const [k, v] of Object.entries(headers)) hdr += k + '\n' + v + '\n';
    return this.lockFor(tenantId).shared(async () => {
      const tStart = Date.now(), startMs = tStart - t0;   // espera na fila do site não conta no prazo
      const w = new W().str(this.tenants.dbFile(tenantId)).i64(this.quota());
      for (const v of L) w.i64(v);
      w.i64(Date.now()).i64(this.cfg.procAsMb).str(method).str(path).str(query).str(hdr).str(code).str(body);
      const r = await callHost(this.cfg.vlhost, 'run', w.done(), { timeoutMs: maxMs + 1000, maxOut: this.cfg.maxRespBytes + 256 * 1024 });
      const ran = Date.now() - tStart;
      if (r.error) return fail('HOST_FAIL', 'vl-host: ' + r.error, wall());
      if (r.killed === 'timeout' || r.code === 124 || r.signal === 'SIGXCPU' || r.signal === 'SIGALRM') return fail('TIMEOUT', 'sandbox killed by watchdog', wall());
      if (r.killed === 'output') return fail('QUOTA', 'response too large', wall());
      if (r.code !== 0 || !r.out.length) return fail(ran >= maxMs ? 'TIMEOUT' : 'HOST_FAIL', `sandbox died (code=${r.code} signal=${r.signal})`, wall());
      let m; try {
        const rd = new R(r.out);
        m = { code: rd.u32(), status: rd.u32(), instr: rd.i64(), cpuMs: rd.i64(), peak: rd.i64(), dbCalls: rd.u32(), reads: rd.i64(), writes: rd.i64(), err: rd.s(), headers: rd.s(), body: Buffer.from(rd.str()), log: rd.s() };
      } catch (e) { return fail('HOST_FAIL', 'bad vl-host frame: ' + e.message, wall()); }
      const out = {}; const parts = m.headers.split('\n');
      for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) out[parts[i]] = parts[i + 1];
      const fxJson = out[Fx.HEADER]; delete out[Fx.HEADER];   // reservado: nunca vai ao cliente como cabeçalho
      const errCode = m.code === VL.OK ? null : (CODE_NAME[m.code] || 'HOST_FAIL');
      return {
        code: errCode, status: errCode === null ? m.status : (m.status !== 0 ? m.status : null),
        headers: errCode === null ? out : {}, body: errCode === null ? m.body : Buffer.alloc(0),
        cpuMs: m.cpuMs, instr: m.instr, dbReads: m.reads, dbWrites: m.writes, peakMemKb: Math.floor(m.peak / 1024),
        err: m.err || null, wallMs: wall(), log: m.log, startMs, fx: errCode === null ? (fxJson || null) : null,
      };
    });
  }

  // ---- operações de banco (sempre pelo vl-host) ----
  async _str(cmd, frame, timeoutMs = 60000) {
    const r = await callHost(this.cfg.vlhost, cmd, frame, { timeoutMs });
    if (r.error) return 'vl-host: ' + r.error;
    if (r.code !== 0 || !r.out.length) return `vl-host ${cmd} falhou (code=${r.code} signal=${r.signal}${r.killed ? ' ' + r.killed : ''})`;
    return new R(r.out).s();
  }
  /** snapshot online → arquivo novo. "" = ok. */
  backupTo(tenant, dest) { return this._str('backup', new W().str(this.tenants.dbFile(tenant)).i64(this.quota()).str(dest).done()); }
  verifyFile(file) { return this._str('verify', new W().str(file).done()); }
  integrity(tenant) { return this._str('integrity', new W().str(this.tenants.dbFile(tenant)).i64(this.quota()).done()); }
  checkpoint(tenant) { return this._str('checkpoint', new W().str(this.tenants.dbFile(tenant)).i64(this.quota()).done()); }
  /** migrações: [{name, sql}] ordenadas pelo número no início do nome. "" = ok. */
  async migrate(tenant, items) {
    const parsed = items.map((i) => ({ ...i, v: (/^(\d+)/.exec(i.name.split('/').pop()) || [])[1] }));
    const noNum = parsed.find((i) => i.v === undefined); if (noNum) return `${noNum.name}: nome precisa começar com número (ex.: 001_init.sql)`;
    parsed.sort((a, b) => Number(a.v) - Number(b.v));
    for (let i = 1; i < parsed.length; i++) if (Number(parsed[i].v) === Number(parsed[i - 1].v)) return `${parsed[i].name}: versão ${parsed[i].v} duplicada`;
    const w = new W().str(this.tenants.dbFile(tenant)).i64(this.quota()).u32(parsed.length);
    for (const i of parsed) w.i64(Number(i.v)).str(i.sql);
    return this._str('migrate', w.done());
  }
}
module.exports = { FunctionsEngine };
