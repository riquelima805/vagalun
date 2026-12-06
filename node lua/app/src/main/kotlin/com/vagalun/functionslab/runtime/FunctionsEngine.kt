package com.vagalun.functionslab.runtime

import android.os.ParcelFileDescriptor
import com.vagalun.functionslab.config.LabConfig
import com.vagalun.functionslab.protocol.ErrorCode
import com.vagalun.functionslab.sandbox.NativeResult
import com.vagalun.functionslab.sandbox.VL
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class InvokeResult(
    val code: ErrorCode?, val status: Int, val headers: Map<String, String>, val body: ByteArray,
    val cpuMs: Long, val instr: Long, val dbReads: Long, val dbWrites: Long, val peakMemKb: Long,
    val err: String?, val wallMs: Long, val log: String,
    /** tempo gasto ANTES de rodar: fila + subida do processo isolado (partida a frio ≈ 1,5 s num aparelho modesto). Não conta no prazo. */
    val startMs: Long = 0,
    /** JSON de efeitos (fx.call / fx.queue) pedido pelo Lua; o gateway executa. null = nenhum. */
    val fx: String? = null
) {
    val ok: Boolean get() = code == null
    companion object {
        fun fail(code: ErrorCode, msg: String, wallMs: Long = 0) = InvokeResult(code, code.http, emptyMap(), ByteArray(0), 0, 0, 0, 0, 0, msg, wallMs, "")
    }
}

/** Executa UMA invocação: sessão de banco (:db) -> processo isolado do cliente -> Lua -> resposta. */
class FunctionsEngine(private val cfg: LabConfig, val tenants: TenantStore, val db: DbClient, val pool: SandboxPool) {
    private val watchdog: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    private val readers = Executors.newCachedThreadPool()

    fun limitsArray(maxMsOverride: Int = 0): LongArray {
        val ms = if (maxMsOverride in 1 until cfg.maxMs) maxMsOverride else cfg.maxMs
        return longArrayOf(cfg.maxInstr, cfg.maxMemMb * 1024L * 1024L, ms.toLong(), cfg.maxDbCalls.toLong(), cfg.maxRespBytes.toLong(),
            cfg.patternBudget, 8192, 4L * 1024 * 1024)
    }

    fun invoke(tenantId: String, method: String, path: String, query: String, headers: Map<String, String>, body: ByteArray, maxMsReq: Int = 0): InvokeResult {
        val t0 = System.nanoTime()
        fun wall() = (System.nanoTime() - t0) / 1_000_000
        val code = tenants.code(tenantId) ?: return InvokeResult.fail(ErrorCode.NOT_FOUND, "tenant not deployed")
        val limits = limitsArray(maxMsReq)
        val maxMs = limits[2]
        val quota = cfg.dbQuotaMb * 1024L * 1024L
        val hdr = StringBuilder().also { sb -> headers.forEach { (k, v) -> sb.append(k).append('\n').append(v).append('\n') } }.toString()
        val bodyBox = arrayOfNulls<ByteArray>(1)
        val cap = cfg.maxRespBytes + 1

        var session: com.vagalun.functionslab.ipc.IDbSession? = null
        var reader: java.util.concurrent.Future<*>? = null
        var wd: java.util.concurrent.ScheduledFuture<*>? = null
        var meta: ByteArray? = null
        var dead: Exception? = null
        var startMs = 0L
        try {
            meta = pool.withRunnerSlot(tenantId) { r, slot ->
                // O PRAZO DA REQUISIÇÃO SÓ COMEÇA AQUI, com o processo isolado pronto. Antes a sessão de banco abria ANTES da subida do
                // processo: numa partida a frio (~1,5 s) o prazo de 500 ms já chegava estourado ao banco e a 1ª requisição de cada cliente dava timeout.
                startMs = wall()
                val s = db.service().openSession(tenantId, quota, maxMs.toInt(), cfg.maxDbCalls, 10_000, 512 * 1024)
                session = s
                val pipe = ParcelFileDescriptor.createPipe()
                val rd = pipe[0]; val wr = pipe[1]
                reader = readers.submit {
                    ParcelFileDescriptor.AutoCloseInputStream(rd).use { ins ->
                        val bo = ByteArrayOutputStream(); val buf = ByteArray(16 * 1024)
                        while (true) { val n = ins.read(buf); if (n < 0) break; if (bo.size() < cap) bo.write(buf, 0, minOf(n, cap - bo.size())) }
                        bodyBox[0] = bo.toByteArray()
                    }
                }
                // vigia do processo principal: se a sandbox não responder (nem se matar) em maxMs+600 APÓS o início, derruba o processo do cliente
                wd = watchdog.schedule({ pool.killSlot(tenantId, slot) }, maxMs + 600, TimeUnit.MILLISECONDS)
                try { r.run(code, method, path, query, hdr, body, limits, System.currentTimeMillis(), s, wr) } finally { runCatching { wr.close() } }
            }
        } catch (e: Exception) { dead = e } finally { wd?.cancel(false) }
        runCatching { reader?.get(2, TimeUnit.SECONDS) }

        val s = session ?: return InvokeResult.fail(ErrorCode.HOST_FAIL, "db/sandbox: ${dead?.javaClass?.simpleName}: ${dead?.message}", wall())
        val counts = try { s.end() } catch (_: Exception) { longArrayOf(0, 0) }   // rollback de transação aberta

        if (meta == null) {
            val ran = wall() - startMs
            // processo morreu: se passou do prazo desde o início da execução, foi o vigia (timeout); senão crash/OOM-kill do sistema
            return if (ran >= maxMs) InvokeResult.fail(ErrorCode.TIMEOUT, "sandbox killed by watchdog", wall())
            else InvokeResult.fail(ErrorCode.HOST_FAIL, "sandbox died: ${dead?.javaClass?.simpleName}", wall())
        }
        val body2 = bodyBox[0] ?: ByteArray(0)
        val r = NativeResult.decodeMeta(meta, body2)
        val headersOut = LinkedHashMap<String, String>().also { m ->
            val parts = r.headers.split('\n'); var i = 0
            while (i + 1 < parts.size) { if (parts[i].isNotEmpty()) m[parts[i]] = parts[i + 1]; i += 2 }
        }
        val fxJson = headersOut.remove(com.vagalun.functionslab.protocol.Fx.HEADER)   // reservado: nunca vai ao cliente como cabeçalho
        val errCode = when (r.code) {
            VL.OK -> null
            VL.SCRIPT_ERROR -> ErrorCode.SCRIPT_ERROR
            VL.TIMEOUT -> ErrorCode.TIMEOUT
            VL.OOM -> ErrorCode.OOM
            VL.QUOTA -> ErrorCode.QUOTA
            VL.SANDBOX -> ErrorCode.SANDBOX_VIOLATION
            else -> ErrorCode.HOST_FAIL
        }
        val status = if (errCode == null) r.status else if (r.status != 0) r.status else errCode.http
        val outBody = if (errCode == null) body2 else ByteArray(0)
        return InvokeResult(errCode, status, if (errCode == null) headersOut else emptyMap(), outBody, r.cpuMs.toLong(), r.instr,
            counts[0], counts[1], r.peakMem / 1024, r.err.ifEmpty { null }, wall(), r.log, startMs,
            if (errCode == null) fxJson else null)
    }

    fun shutdown() { watchdog.shutdownNow(); readers.shutdownNow() }
}
