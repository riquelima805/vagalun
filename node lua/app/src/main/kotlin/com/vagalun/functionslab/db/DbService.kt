package com.vagalun.functionslab.db

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import com.vagalun.functionslab.ipc.IDbService
import com.vagalun.functionslab.ipc.IDbSession
import com.vagalun.functionslab.protocol.Ids
import java.io.File

/**
 * Processo ":db" (NÃO isolado: precisa abrir os arquivos do app). Um arquivo SQLite por cliente em files/fn/<tenantId>/db.sqlite.
 * Se o SQLite tiver um bug explorável, o estrago fica neste processo — longe do processo principal (chave do nó, signaling).
 * Um escritor por banco: o lock do tenant serializa as chamadas nativas (SQLITE_THREADSAFE=2: 1 conexão por vez).
 */
class DbService : Service() {
    /** lock: monitor (também usado para esperar). txOwner: a sessão que tem uma transação aberta nesta conexão — com vários pedidos do mesmo site ao mesmo tempo,
     *  só ela pode executar SQL até o COMMIT/ROLLBACK/fim da sessão; as outras esperam (dentro do prazo delas). Sem isso, uma transação seria misturada com a de outro pedido. */
    private class Tenant(val ptr: Long, val quota: Long) { val lock = java.lang.Object(); var txOwner: Any? = null }

    /** 1 = BEGIN, 2 = COMMIT/END/ROLLBACK (não "ROLLBACK TO"), 0 = outro. */
    private fun sqlKind(sql: ByteArray): Int {
        var i = 0; while (i < sql.size && sql[i] <= 32) i++
        val n = minOf(sql.size - i, 24); if (n <= 0) return 0
        val w = String(sql, i, n, Charsets.US_ASCII).uppercase()
        return when {
            w.startsWith("BEGIN") -> 1
            w.startsWith("COMMIT") || w.startsWith("END") -> 2
            w.startsWith("ROLLBACK") && !w.removePrefix("ROLLBACK").trimStart().startsWith("TO") -> 2
            else -> 0
        }
    }
    private val tenants = HashMap<String, Tenant>()

    private fun dir(t: String) = File(File(filesDir, "fn"), t)

    @Synchronized private fun handle(t: String, quota: Long): Tenant {
        require(Ids.valid(t)) { "invalid tenantId" }
        tenants[t]?.let { if (it.quota == quota) return it; synchronized(it.lock) { NativeDb.close(it.ptr) }; tenants.remove(t) }
        val d = dir(t); d.mkdirs()
        // CAMINHO CANÔNICO: no Android filesDir é /data/user/0/<pkg>/files e /data/user/0 é link simbólico para /data/data. O SQLite foi
        // compilado com SQLITE_OPEN_NOFOLLOW e recusa (CANTOPEN) qualquer link no caminho; resolvidos os links ele abre normalmente.
        val p = NativeDb.open(File(d, "db.sqlite").canonicalPath, quota, 10_000, 512 * 1024)
        if (p == 0L) throw IllegalStateException("open: " + NativeDb.lastError())
        return Tenant(p, quota).also { tenants[t] = it }
    }

    private fun errWire(status: Int, msg: String): ByteArray {
        val m = msg.toByteArray(); val o = ByteArray(5 + m.size)
        o[0] = status.toByte(); o[1] = m.size.toByte(); o[2] = (m.size shr 8).toByte(); o[3] = (m.size shr 16).toByte(); o[4] = (m.size shr 24).toByte()
        System.arraycopy(m, 0, o, 5, m.size); return o
    }

    private inner class Session(val tn: Tenant, val maxCalls: Int, val deadlineAt: Long) : IDbSession.Stub() {
        @Volatile var ended = false
        var calls = 0
        private val before: LongArray = synchronized(tn.lock) { NativeDb.stats(tn.ptr) }

        override fun exec(sql: ByteArray, params: ByteArray): ByteArray {
            if (ended) return errWire(5, "session ended")
            if (++calls > maxCalls) return errWire(4, "database call limit exceeded")
            val kind = sqlKind(sql)
            synchronized(tn.lock) {
                // outra sessão do mesmo site tem uma transação aberta: espera ela terminar (ou o prazo acabar)
                while (tn.txOwner != null && tn.txOwner !== this) {
                    val w = deadlineAt - SystemClock.elapsedRealtime()
                    if (w <= 0) return errWire(5, "time limit exceeded (waiting for another request's transaction)")
                    tn.lock.wait(w)
                }
                val left = deadlineAt - SystemClock.elapsedRealtime()
                if (left <= 0) return errWire(5, "time limit exceeded")
                if (kind == 1 && tn.txOwner == null) tn.txOwner = this
                val r = NativeDb.exec(tn.ptr, sql, params, left)
                val ok = r.isNotEmpty() && r[0].toInt() == 0
                if (kind == 1 && !ok && tn.txOwner === this) { tn.txOwner = null; tn.lock.notifyAll() }
                if (kind == 2 && ok && tn.txOwner === this) { tn.txOwner = null; tn.lock.notifyAll() }
                return r
            }
        }
        override fun end(): LongArray = synchronized(tn.lock) {
            ended = true
            // script abortado no meio de uma transação => rollback. Só se a transação aberta é DESTA sessão (senão desfaria a de outro pedido do mesmo site).
            if (tn.txOwner === this || tn.txOwner == null) NativeDb.reset(tn.ptr)
            if (tn.txOwner === this) { tn.txOwner = null; tn.lock.notifyAll() }
            val s = NativeDb.stats(tn.ptr)
            longArrayOf(s[0] - before[0], s[1] - before[1])
        }
    }

    private fun safePath(path: String): Boolean {
        val c = File(path).canonicalPath
        return c.startsWith(File(filesDir, "fn").canonicalPath + File.separator)
    }

    private val binder = object : IDbService.Stub() {
        override fun pid(): Int = Process.myPid()
        override fun procInfo(): String = com.vagalun.functionslab.lab.ProcSelf.snapshotString("db")
        override fun openSession(tenantId: String, quotaBytes: Long, maxMs: Int, maxCalls: Int, maxRows: Int, maxResultBytes: Int): IDbSession =
            Session(handle(tenantId, quotaBytes), maxCalls, SystemClock.elapsedRealtime() + maxMs)
        override fun backup(tenantId: String, destPath: String, quotaBytes: Long): String {
            if (!safePath(destPath)) return "path not allowed"
            val t = handle(tenantId, quotaBytes)
            val r = synchronized(t.lock) { NativeDb.backup(t.ptr, destPath) }
            return if (r == 0) "" else NativeDb.lastError().ifEmpty { "backup failed" }
        }
        override fun integrity(tenantId: String, quotaBytes: Long): String { val t = handle(tenantId, quotaBytes); return synchronized(t.lock) { NativeDb.integrity(t.ptr) } }
        override fun verifyFile(path: String): String = if (!safePath(path)) "FAIL: path not allowed" else NativeDb.verifyFile(File(path).canonicalPath)
        override fun closeTenant(tenantId: String) {
            synchronized(this@DbService) { tenants.remove(tenantId) }?.let { synchronized(it.lock) { NativeDb.checkpoint(it.ptr); NativeDb.close(it.ptr) } }
        }
        override fun migrate(tenantId: String, quotaBytes: Long, names: Array<String>, sqls: Array<String>): String {
            if (names.size != sqls.size) return "invalid migration arrays"
            val t = handle(tenantId, quotaBytes)
            // ordem: número no início do nome do arquivo (001_init.sql -> 1)
            val items = names.indices.map { i -> Triple(Regex("^(\\d+)").find(names[i].substringAfterLast('/'))?.groupValues?.get(1)?.toLongOrNull(), names[i], sqls[i]) }
            items.firstOrNull { it.first == null }?.let { return "${it.second}: nome precisa começar com número (ex.: 001_init.sql)" }
            val sorted = items.sortedBy { it.first }
            for (i in 1 until sorted.size) if (sorted[i].first == sorted[i - 1].first) return "${sorted[i].second}: versão ${sorted[i].first} duplicada"
            for ((v, name, sql) in sorted) {
                val r = synchronized(t.lock) { NativeDb.migrate(t.ptr, sql, v!!) }
                if (r != "" && r != "skip") return "$name: $r"
            }
            return ""
        }
        override fun sizeBytes(tenantId: String, quotaBytes: Long): Long { val t = handle(tenantId, quotaBytes); return synchronized(t.lock) { NativeDb.stats(t.ptr)[2] } }
    }

    override fun onBind(intent: Intent?): IBinder = binder
    override fun onCreate() { super.onCreate(); com.vagalun.functionslab.lab.Telemetry.fileEvent(this, "db_process_start") }
    override fun onDestroy() {
        com.vagalun.functionslab.lab.Telemetry.fileEvent(this, "db_service_destroy")
        synchronized(this) { tenants.values.forEach { synchronized(it.lock) { NativeDb.checkpoint(it.ptr); NativeDb.close(it.ptr) } }; tenants.clear() }
        super.onDestroy()
    }
}
