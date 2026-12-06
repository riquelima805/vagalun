package com.vagalun.functionslab.handler

import com.vagalun.functionslab.admission.AdmissionController
import com.vagalun.functionslab.backup.BackupManager
import com.vagalun.functionslab.config.LabConfig
import com.vagalun.functionslab.crypto.NodeKeys
import com.vagalun.functionslab.protocol.*
import com.vagalun.functionslab.runtime.DbClient
import com.vagalun.functionslab.runtime.FunctionsEngine
import com.vagalun.functionslab.runtime.InvokeResult
import com.vagalun.functionslab.runtime.TenantMeta
import com.vagalun.functionslab.runtime.TenantStore
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.util.Base64
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class Reply(val header: JSONObject, val body: ByteArray)

/** Recebe cada pedido processado pelo caminho real (relay -> submit). Usado pela telemetria; nunca pode derrubar o pedido. */
fun interface RequestRecorder {
    fun onRequest(op: String, h: JSONObject, bodyIn: Int, r: Reply, queueWaitMs: Long, depthAtArrival: Int, handleMs: Long)
}

/**
 * Operações do nó de funções. PRÓPRIO: não toca no ShardRequestHandler do app principal.
 * Toda operação que muda ou lê dado de cliente é ASSINADA (gateway para invoke; dono do site para deploy/backup/restore/delete):
 * o campo `from` do relay NÃO é confiável (prefixos de infra se registram sem assinatura no signaling).
 */
class FunctionsRequestHandler(
    private val cfg: LabConfig, private val trust: TrustStore, private val engine: FunctionsEngine, private val admission: AdmissionController,
    private val tenants: TenantStore, private val db: DbClient, private val keys: NodeKeys, private val backups: BackupManager,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val recorder: RequestRecorder? = null
) {
    private val exec = ThreadPoolExecutor(cfg.maxConcurrent, cfg.maxConcurrent, 30, TimeUnit.SECONDS, ArrayBlockingQueue(cfg.maxQueue))
    private val replay = object : LinkedHashMap<String, Long>(1024, 0.75f, false) { override fun removeEldestEntry(e: MutableMap.MutableEntry<String, Long>) = size > 8192 }
    private val served = AtomicLong(); private val refused = AtomicLong()
    private val snapshots = HashMap<String, BackupManager.Snapshot>()

    fun queueDepth(): Int = exec.queue.size + exec.activeCount
    fun stats(): Pair<Long, Long> = served.get() to refused.get()

    /** Chamado pela thread do WebSocket: devolve na hora (fila cheia => busy) e responde pelo callback quando terminar. */
    fun submit(header: JSONObject, payload: ByteArray, reply: (Reply) -> Unit) {
        val enq = System.nanoTime(); val depth = queueDepth()
        try {
            exec.execute {
                val t0 = System.nanoTime(); val waitMs = (t0 - enq) / 1_000_000
                val r = handle(header, payload)
                record(header, payload.size, r, waitMs, depth, (System.nanoTime() - t0) / 1_000_000)
                reply(r)
            }
        } catch (_: RejectedExecutionException) {
            refused.incrementAndGet(); val r = error(header, ErrorCode.BUSY, "queue full")
            record(header, payload.size, r, 0, depth, 0); reply(r)
        }
    }
    private fun record(h: JSONObject, bytesIn: Int, r: Reply, waitMs: Long, depth: Int, handleMs: Long) {
        try { recorder?.onRequest(h.optString("op"), h, bytesIn, r, waitMs, depth, handleMs) } catch (_: Throwable) { }
    }

    fun handle(h: JSONObject, payload: ByteArray): Reply = try {
        when (h.optString("op")) {
            "invoke" -> invoke(h, payload)
            "fn_deploy" -> if (h.has("bundleHash")) deployBundle(h, payload) else deploy(h, payload)
            "fn_backup_info" -> backupInfo(h)
            "fn_backup_get" -> backupGet(h)
            "fn_restore_put" -> restorePut(h, payload)
            "fn_delete" -> delete(h)
            "fn_status" -> status(h)
            else -> error(h, ErrorCode.BAD_REQUEST, "unknown op")
        }
    } catch (e: ProtocolException) { refused.incrementAndGet(); error(h, e.code, e.message ?: "") }
    catch (e: Exception) { error(h, ErrorCode.HOST_FAIL, "${e.javaClass.simpleName}: ${e.message}") }

    // ------------------------------------------------------------------ invoke
    private fun invoke(j: JSONObject, body: ByteArray): Reply {
        val h = Parse.invoke(j)
        if (body.size > (if (Fx.isLeg(h.path)) Fx.MAX_LEG_BODY else cfg.maxReqBytes)) throw ProtocolException(ErrorCode.BAD_REQUEST, "request body too large")
        val tA = System.nanoTime()
        checkFresh(h.ts)
        if (!trust.isGateway(h.gw)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "gateway not trusted")
        if (!Sig.verifyB58(h.gw, Canon.invoke(h, Sig.sha(body)), h.sig)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "bad invoke signature")
        val tB = System.nanoTime()
        admission.check(queueDepth() - 1)?.let { refused.incrementAndGet(); throw ProtocolException(it, "admission refused") }
        val tC = System.nanoTime()

        val meta = tenants.get(h.tenantId)
        // Contrato do backend (FUNCTIONS.md): sem o pacote esperado => "unknown_bundle"; o gateway então manda fn_deploy e repete UMA vez.
        // Vem ANTES do registro de replay: responder unknown_bundle não tem efeito colateral, e o retry do gateway usa reqId novo de qualquer forma.
        if (h.bundleHash.isNotEmpty() && (meta == null || meta.bundleHash != h.bundleHash)) throw ProtocolException(ErrorCode.UNKNOWN_BUNDLE, "bundle ${h.bundleHash.take(12)} not on this node")
        Fx.guard(h.method, h.path)   // só depois da assinatura: path e corpo estão cobertos por ela
        checkReplay("inv:${h.reqId}")
        if (meta == null) throw ProtocolException(ErrorCode.NOT_FOUND, "tenant not deployed")
        if (meta.siteId.isNotEmpty() && meta.siteId != h.siteId) throw ProtocolException(ErrorCode.NOT_FOUND, "site mismatch")
        val writes = h.method != "GET" && h.method != "HEAD"
        if (writes && h.epoch < meta.leaseEpoch) throw ProtocolException(ErrorCode.STALE_EPOCH, "epoch ${h.epoch} < lease ${meta.leaseEpoch}")
        if (h.epoch > meta.leaseEpoch) tenants.bumpEpoch(h.tenantId, h.epoch)

        val tD = System.nanoTime()
        val r = engine.invoke(h.tenantId, h.method, h.path, h.query, h.headers, body, h.maxMs)
        val tE = System.nanoTime()
        admission.recordCpu(r.cpuMs)
        served.incrementAndGet()
        // stageMs (0.6, aditivo): verifyMs = frescor+confiança+assinatura do invoke; admitMs; metaMs = tenant/replay/época; engineMs = engine.invoke inteiro.
        // O que falta até o handleMs total é a montagem/assinatura da resposta (signMs, medido em invokeReply) e a fila.
        val stages = JSONObject().put("verifyMs", (tB - tA) / 1e6).put("admitMs", (tC - tB) / 1e6)
            .put("metaMs", (tD - tC) / 1e6).put("engineMs", (tE - tD) / 1e6)
        return invokeReply(h.reqId, r, stages)
    }

    private fun invokeReply(reqId: String, r: InvokeResult, stages: JSONObject? = null): Reply {
        val sha = Sig.sha(r.body)
        val hj = JSONObject().put("ok", r.ok).put("status", r.status).put("reqId", reqId)
            .put("headers", JSONObject(r.headers as Map<*, *>)).put("cpuMs", r.cpuMs).put("instr", r.instr)
            .put("dbReads", r.dbReads).put("dbWrites", r.dbWrites).put("bytesOut", r.body.size).put("wallMs", r.wallMs)
            .put("peakMemKb", r.peakMemKb).put("startMs", r.startMs).put("bodySha256", sha).put("nodePubkey", keys.pubB58)
        // Efeitos (FX): campo ADITIVO de topo. O gateway lê `h.fx` (calls/resume/state/queue). Fora do nodeSig (ver FUNCTIONS-FX.md).
        r.fx?.let { f -> try { hj.put("fx", JSONObject(f)) } catch (e: org.json.JSONException) { throw ProtocolException(ErrorCode.SCRIPT_ERROR, "fx: invalid effects json") } }
        r.code?.let { hj.put("code", it.wire).put("err", it.wire) }; r.err?.let { hj.put("detail", it) }
        val tS = System.nanoTime()
        hj.put("nodeSig", Base64.getEncoder().encodeToString(keys.sign(Canon.response(reqId, r.status, sha).toByteArray())))
        if (stages != null) { stages.put("signMs", (System.nanoTime() - tS) / 1e6); hj.put("stageMs", stages) }
        return Reply(hj, r.body)
    }

    // ------------------------------------------------------------------ deploy
    private fun deploy(j: JSONObject, code: ByteArray): Reply {
        val tenant = j.optString("tenantId"); val site = j.optString("siteId"); val owner = j.optString("owner")
        val version = j.optLong("version", -1); val pkg = j.optString("packageSha256"); val sig = j.optString("sig")
        if (!Ids.valid(tenant) || !Ids.valid(site) || version < 0) throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid ids/version")
        if (code.isEmpty() || code.size > cfg.maxReqBytes) throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid package size")
        if (!trust.isOwner(owner)) throw ProtocolException(ErrorCode.FORBIDDEN, "owner not allowed on this node")
        if (!Sig.verifyB58(owner, Canon.fnManifest(tenant, site, version, pkg, owner), sig)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "bad manifest signature")
        if (Sig.sha(code) != pkg) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "package hash mismatch")
        val cur = tenants.get(tenant)
        if (cur != null) {
            if (cur.owner != owner) throw ProtocolException(ErrorCode.FORBIDDEN, "tenant belongs to another owner")
            if (version <= cur.version) throw ProtocolException(ErrorCode.STALE_EPOCH, "version $version <= current ${cur.version}")
        } else if (tenants.list().size >= cfg.maxTenants) throw ProtocolException(ErrorCode.QUOTA, "node is full (maxTenants)")
        tenants.put(TenantMeta(tenant, site, version, owner, pkg, cur?.leaseEpoch ?: 0, clock()), code)
        engine.pool.prewarm(tenant)
        return Reply(JSONObject().put("ok", true).put("status", 200).put("tenantId", tenant).put("version", version), ByteArray(0))
    }


    // ------------------------------------------------------------------ deploy de pacote (formato do backend), assinado pelo GATEWAY
    private val FILE_EXT = setOf("lua", "sql", "json", "txt")
    private fun deployBundle(j: JSONObject, body: ByteArray): Reply {
        val tenant = j.optString("tenantId"); val site = j.optString("siteId", ""); val bundle = j.optString("bundleHash")
        val version = j.optLong("version", 0); val gw = j.optString("gw"); val sig = j.optString("sig"); val ts = j.optLong("ts", -1)
        if (!Ids.valid(tenant) || (site.isNotEmpty() && !Ids.validSite(site)) || bundle.isEmpty() || bundle.length > 128 || bundle.any { it == '\n' })
            throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid tenantId/siteId/bundleHash")
        if (body.isEmpty() || body.size > MAX_BUNDLE_WIRE) throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid bundle size")
        checkFresh(ts)
        if (!trust.isGateway(gw)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "gateway not trusted")
        if (!Sig.verifyB58(gw, Canon.deployBundle(tenant, site, version, bundle, Sig.sha(body), ts), sig)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "bad deploy signature")
        checkReplay("dep:$sig")

        // arquivos {caminho: base64}
        val filesJ = try { JSONObject(String(body, Charsets.UTF_8)).getJSONObject("files") } catch (e: Exception) { throw ProtocolException(ErrorCode.BAD_REQUEST, "body must be {\"files\":{...}}") }
        val files = LinkedHashMap<String, ByteArray>(); var total = 0
        for (name in filesJ.keys()) {
            val ext = name.substringAfterLast('.', "")
            if (name.isEmpty() || name.length > 200 || name.startsWith("/") || name.contains("..") || name.contains("\\") || name.any { it.code < 0x20 } || ext !in FILE_EXT)
                throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid file path: ${name.take(60)}")
            val bytes = try { Base64.getDecoder().decode(filesJ.getString(name)) } catch (e: Exception) { throw ProtocolException(ErrorCode.BAD_REQUEST, "file not base64: ${name.take(60)}") }
            total += bytes.size; files[name] = bytes
            if (files.size > 100 || total > 512 * 1024) throw ProtocolException(ErrorCode.BAD_REQUEST, "bundle too large (max 100 files / 512 KB)")
        }
        val entry = j.optJSONObject("manifest")?.optString("entry", "")?.ifEmpty { null } ?: "fn/main.lua"
        val code = files[entry] ?: throw ProtocolException(ErrorCode.BAD_REQUEST, "entry $entry not in files")
        if (code.size > cfg.maxReqBytes) throw ProtocolException(ErrorCode.BAD_REQUEST, "entry file larger than ${cfg.maxReqBytes / 1024} KB")

        val cur = tenants.get(tenant)
        if (cur != null && cur.owner != gw) throw ProtocolException(ErrorCode.FORBIDDEN, "tenant belongs to another owner/gateway")
        if (cur == null && tenants.list().size >= cfg.maxTenants) throw ProtocolException(ErrorCode.QUOTA, "node is full (maxTenants)")

        // migrações fn/migrations/NNN_*.sql: aplicadas ANTES de responder ok (contrato do FUNCTIONS.md)
        val mig = files.filterKeys { it.matches(Regex("^fn/migrations/[^/]+\\.sql$")) }
        if (mig.isNotEmpty()) {
            val lock = engine.pool.lockFor(tenant); lock.lock()
            try {
                val err = db.service().migrate(tenant, cfg.dbQuotaMb * 1024L * 1024L, mig.keys.toTypedArray(), mig.values.map { String(it, Charsets.UTF_8) }.toTypedArray())
                if (err.isNotEmpty()) throw ProtocolException(ErrorCode.BAD_REQUEST, "migration failed: $err")
            } finally { lock.unlock() }
        }
        engine.pool.kill(tenant)   // código novo => processo novo
        tenants.put(TenantMeta(tenant, site, version, gw, Sig.sha(code), cur?.leaseEpoch ?: 0, clock(), bundle), code)
        engine.pool.prewarm(tenant)
        return Reply(JSONObject().put("ok", true).put("status", 200).put("tenantId", tenant).put("bundleHash", bundle).put("migrations", mig.size), ByteArray(0))
    }

    // ------------------------------------------------------------------ backup / restore / delete (dono do site)
    private fun ownerOp(j: JSONObject, op: String, vararg args: String): TenantMeta {
        val tenant = j.optString("tenantId"); val owner = j.optString("owner"); val ts = j.optLong("ts", -1); val sig = j.optString("sig")
        if (!Ids.valid(tenant)) throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid tenantId")
        checkFresh(ts)
        val meta = tenants.get(tenant) ?: throw ProtocolException(ErrorCode.NOT_FOUND, "tenant not deployed")
        if (meta.owner != owner) throw ProtocolException(ErrorCode.FORBIDDEN, "not the tenant owner")
        if (!Sig.verifyB58(owner, Canon.op(op, tenant, ts, *args), sig)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "bad op signature")
        checkReplay("op:$sig")
        return meta
    }

    private fun backupInfo(j: JSONObject): Reply {
        val m = ownerOp(j, "backup_info")
        admission.check(queueDepth() - 1)?.let { throw ProtocolException(it, "admission refused") }
        val snap = backups.snapshot(m.tenantId)
        synchronized(snapshots) { snapshots[m.tenantId] = snap }
        return Reply(JSONObject().put("ok", true).put("status", 200).put("size", snap.size).put("sha256", snap.sha256).put("snapshotId", snap.createdAt).put("maxChunk", CHUNK), ByteArray(0))
    }

    private fun backupGet(j: JSONObject): Reply {
        val off = j.optLong("offset", -1); val len = j.optInt("length", -1)
        val m = ownerOp(j, "backup_get", off.toString(), len.toString())
        val snap = synchronized(snapshots) { snapshots[m.tenantId] } ?: throw ProtocolException(ErrorCode.NOT_FOUND, "no snapshot: call fn_backup_info first")
        if (clock() - snap.createdAt > 10 * 60_000) throw ProtocolException(ErrorCode.NOT_FOUND, "snapshot expired")
        if (off < 0 || len <= 0 || len > CHUNK || off >= snap.size) throw ProtocolException(ErrorCode.BAD_REQUEST, "bad range")
        val n = minOf(len.toLong(), snap.size - off).toInt()
        val buf = ByteArray(n); RandomAccessFile(snap.file, "r").use { it.seek(off); it.readFully(buf) }
        return Reply(JSONObject().put("ok", true).put("status", 200).put("offset", off).put("length", n).put("last", off + n >= snap.size), buf)
    }

    private fun restorePut(j: JSONObject, chunk: ByteArray): Reply {
        val up = j.optString("uploadId"); val off = j.optLong("offset", -1); val total = j.optLong("total", -1)
        val full = j.optString("fullSha256"); val last = j.optBoolean("last", false)
        if (!up.matches(Regex("^[a-z0-9]{8,32}$"))) throw ProtocolException(ErrorCode.BAD_REQUEST, "invalid uploadId")
        val m = ownerOp(j, "restore_put", up, off.toString(), total.toString(), full, last.toString(), Sig.sha(chunk))
        val maxBytes = cfg.dbQuotaMb * 1024L * 1024L
        if (total <= 0 || total > maxBytes || chunk.size > CHUNK) throw ProtocolException(ErrorCode.BAD_REQUEST, "bad total/chunk")
        val f = File(tenants.dir(m.tenantId), "restore-$up.part")
        val have = if (f.exists()) f.length() else 0L
        if (off != have) return Reply(JSONObject().put("ok", false).put("status", 409).put("code", ErrorCode.BAD_REQUEST.wire).put("err", ErrorCode.BAD_REQUEST.wire).put("detail", "offset mismatch").put("have", have), ByteArray(0))
        if (have + chunk.size > total) throw ProtocolException(ErrorCode.BAD_REQUEST, "chunk beyond total")
        f.parentFile?.mkdirs(); RandomAccessFile(f, "rw").use { it.seek(off); it.write(chunk) }
        if (!last) return Reply(JSONObject().put("ok", true).put("status", 200).put("have", f.length()), ByteArray(0))
        if (f.length() != total) { f.delete(); throw ProtocolException(ErrorCode.BAD_REQUEST, "size != total") }
        if (backups.sha256(f) != full) { f.delete(); throw ProtocolException(ErrorCode.BAD_SIGNATURE, "fullSha256 mismatch") }
        val err = backups.restoreFromFile(m.tenantId, f); f.delete()
        if (err.isNotEmpty()) throw ProtocolException(ErrorCode.BAD_REQUEST, err)
        return Reply(JSONObject().put("ok", true).put("status", 200).put("restored", true), ByteArray(0))
    }

    private fun delete(j: JSONObject): Reply {
        val m = ownerOp(j, "delete")
        engine.pool.lockFor(m.tenantId).let { l -> l.lock(); try { db.service().closeTenant(m.tenantId); engine.pool.kill(m.tenantId); tenants.delete(m.tenantId) } finally { l.unlock() } }
        return Reply(JSONObject().put("ok", true).put("status", 200), ByteArray(0))
    }

    private fun status(j: JSONObject): Reply {
        val (s, r) = stats()
        return Reply(JSONObject().put("ok", true).put("status", 200).put("role", "lab").put("cap", "compute").put("queue", queueDepth())
            .put("cpuPct", admission.cpuPct()).put("tenants", tenants.list().size).put("served", s).put("refused", r).put("node", keys.pubB58), ByteArray(0))
    }

    // ------------------------------------------------------------------ util
    private fun checkFresh(ts: Long) { if (kotlin.math.abs(clock() - ts) > cfg.tsSkewSec * 1000L) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "timestamp outside allowed skew") }
    private fun checkReplay(key: String) { synchronized(replay) { if (replay.containsKey(key)) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "replayed request"); replay[key] = clock() } }

    /** Formato que o gateway entende: `err` = código (busy, timeout, unknown_bundle...), `detail` = texto. `code` repete o código (apps de teste). */
    private fun error(h: JSONObject, c: ErrorCode, msg: String) = Reply(
        JSONObject().put("ok", false).put("status", c.http).put("err", c.wire).put("code", c.wire).put("detail", msg).put("reqId", h.optString("reqId"))
            .put("cpuMs", 0).put("instr", 0).put("dbReads", 0).put("dbWrites", 0).put("bytesOut", 0), ByteArray(0))

    fun shutdown() { exec.shutdownNow() }
    companion object { const val CHUNK = 512 * 1024; const val MAX_BUNDLE_WIRE = 900 * 1024 }
}
