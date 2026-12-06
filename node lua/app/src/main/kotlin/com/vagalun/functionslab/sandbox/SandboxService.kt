package com.vagalun.functionslab.sandbox

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import com.vagalun.functionslab.ipc.IDbSession
import com.vagalun.functionslab.ipc.IRunner

/**
 * Roda no processo ISOLADO (android:isolatedProcess=true): sem permissões, sem rede, sem acesso aos arquivos do app.
 * Só fala com o resto por Binder. SUPOSIÇÕES a validar em aparelho (M3): o processo isolado consegue carregar libvlua.so
 * e usar o pipe e o IDbSession recebidos por Binder.
 */
class SandboxService : Service() {
    private val binder = object : IRunner.Stub() {
        override fun ping(): Int = Process.myPid()
        override fun procInfo(): String = com.vagalun.functionslab.lab.ProcSelf.snapshotString("sandbox")

        override fun run(code: ByteArray, method: String, path: String, query: String, headers: String, body: ByteArray,
                         limits: LongArray, nowMs: Long, session: IDbSession, out: ParcelFileDescriptor): ByteArray {
            // Vigia de última instância (funções C travadas): derruba o PRÓPRIO processo. O principal vê DeadObject => timeout.
            val maxMs = limits[2]
            val watchdog = Thread {
                try { Thread.sleep(maxMs + 250); Process.killProcess(Process.myPid()) } catch (_: InterruptedException) {}
            }.apply { isDaemon = true; start() }
            try {
                // Throwable (não só Exception): UnsatisfiedLinkError (libvlua.so não carregou neste processo) é Error. Devolve o MOTIVO ao principal.
                val res = try {
                    val raw = NativeLua.run(code, method, path, query, headers, body, limits, nowMs, DbHost(session))
                    raw?.let { NativeResult.parse(it) } ?: NativeResult.hostFail("native: run returned null")
                } catch (t: Throwable) { NativeResult.hostFail("native: ${t.javaClass.simpleName}: ${t.message}") }
                ParcelFileDescriptor.AutoCloseOutputStream(out).use { it.write(res.body) }
                return res.encodeMeta()
            } finally {
                watchdog.interrupt()
            }
        }
    }
    override fun onBind(intent: Intent?): IBinder = binder
}
