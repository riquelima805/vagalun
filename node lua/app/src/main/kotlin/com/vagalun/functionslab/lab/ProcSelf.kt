package com.vagalun.functionslab.lab

import android.app.Application
import android.os.Build
import android.os.Debug
import android.os.Process
import android.os.SystemClock
import org.json.JSONObject
import java.io.File

/**
 * Mede O PRÓPRIO processo onde roda (principal, :db ou isolado) e devolve JSON.
 * Existe porque o processo principal NÃO consegue ler /proc nem getMemoryInfo de um processo isolado (UID diferente);
 * então cada processo se mede e responde por Binder (IRunner.procInfo / IDbService.procInfo).
 * Nada aqui pode lançar exceção: o que falhar vira o campo "err" e a medição segue.
 */
object ProcSelf {
    private fun kb(v: String): Long = Regex("(\\d+)").find(v)?.value?.toLongOrNull() ?: -1

    private fun readKv(path: String): Map<String, String> {
        val m = HashMap<String, String>()
        File(path).forEachLine { l -> val i = l.indexOf(':'); if (i > 0) m[l.substring(0, i).trim()] = l.substring(i + 1).trim() }
        return m
    }

    fun snapshot(role: String): JSONObject {
        val j = JSONObject()
        val errs = ArrayList<String>()
        j.put("role", role).put("pid", Process.myPid()).put("uid", Process.myUid())
        runCatching { j.put("name", Application.getProcessName()) }.onFailure { errs.add("name:${it.javaClass.simpleName}") }
        j.put("isolated", runCatching { Process.isIsolated() }.getOrDefault(false))

        // /proc/self/status: RSS atual, PICO de RSS (VmHWM), memória virtual, swap, threads
        runCatching {
            val s = readKv("/proc/self/status")
            s["VmRSS"]?.let { j.put("rssKb", kb(it)) }
            s["VmHWM"]?.let { j.put("rssPeakKb", kb(it)) }
            s["VmSize"]?.let { j.put("vmSizeKb", kb(it)) }
            s["VmSwap"]?.let { j.put("swapKb", kb(it)) }
            s["RssAnon"]?.let { j.put("rssAnonKb", kb(it)) }
            s["RssFile"]?.let { j.put("rssFileKb", kb(it)) }
            s["RssShmem"]?.let { j.put("rssShmemKb", kb(it)) }
            s["Threads"]?.let { j.put("threads", kb(it)) }
        }.onFailure { errs.add("status:${it.javaClass.simpleName}") }

        // smaps_rollup: PSS real e memória privada (USS = Private_Clean + Private_Dirty). Pode ser negado no processo isolado.
        runCatching {
            val s = readKv("/proc/self/smaps_rollup")
            s["Pss"]?.let { j.put("pssKb", kb(it)) }
            s["Pss_Anon"]?.let { j.put("pssAnonKb", kb(it)) }
            s["Pss_File"]?.let { j.put("pssFileKb", kb(it)) }
            val pc = s["Private_Clean"]?.let { kb(it) } ?: 0; val pd = s["Private_Dirty"]?.let { kb(it) } ?: 0
            if (s.containsKey("Private_Clean") || s.containsKey("Private_Dirty")) j.put("ussKb", pc + pd)
            s["Swap"]?.let { j.put("smapsSwapKb", kb(it)) }
        }.onFailure { errs.add("smaps_rollup:${it.javaClass.simpleName}") }

        // Debug.MemoryInfo (resumo do ART/Android: heap Java, heap nativo, código, pilha...)
        runCatching {
            val mi = Debug.MemoryInfo(); Debug.getMemoryInfo(mi)
            j.put("dbgTotalPssKb", mi.totalPss).put("dbgDalvikPssKb", mi.dalvikPss).put("dbgNativePssKb", mi.nativePss).put("dbgOtherPssKb", mi.otherPss)
            j.put("dbgPrivateDirtyKb", mi.totalPrivateDirty).put("dbgSharedDirtyKb", mi.totalSharedDirty).put("dbgSwapPssKb", mi.totalSwappablePss)
            val st = JSONObject()
            mi.memoryStats.forEach { (k, v) -> st.put(k.removePrefix("summary."), v.toLongOrNull() ?: v) }
            j.put("dbgSummaryKb", st)
        }.onFailure { errs.add("meminfo:${it.javaClass.simpleName}") }

        runCatching {
            j.put("nativeHeapKb", Debug.getNativeHeapSize() / 1024).put("nativeHeapAllocKb", Debug.getNativeHeapAllocatedSize() / 1024)
            val rt = Runtime.getRuntime()
            j.put("jvmHeapUsedKb", (rt.totalMemory() - rt.freeMemory()) / 1024).put("jvmHeapMaxKb", rt.maxMemory() / 1024)
        }

        // CPU gasta desde o início do processo (ms) e idade do processo
        runCatching { j.put("cpuMs", Process.getElapsedCpuTime()) }
        runCatching { j.put("ageMs", SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()) }
        runCatching { j.put("fds", File("/proc/self/fd").list()?.size ?: -1) }
        // prioridade do processo para o escalonador (nice) - quem roda em segundo plano costuma ter valor mais alto
        runCatching { j.put("threadPriority", Process.getThreadPriority(Process.myTid())) }
        if (errs.isNotEmpty()) j.put("err", errs.joinToString(","))
        j.put("sdk", Build.VERSION.SDK_INT)
        return j
    }

    fun snapshotString(role: String): String = try { snapshot(role).toString() } catch (t: Throwable) { JSONObject().put("role", role).put("pid", Process.myPid()).put("err", "${t.javaClass.simpleName}: ${t.message}").toString() }
}
