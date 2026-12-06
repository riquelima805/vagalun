package com.vagalun.functionslab.lab

import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

enum class Verdict { PASS, FAIL, MANUAL, SKIP }

class TestResult(
    val group: String, val name: String, val verdict: Verdict, val detail: String,
    val wallMs: Long, val cpuMs: Long, val luaPeakKb: Long, val pssKb: Long,
    val battStart: Int, val battEnd: Int, val tempC: Float, val thermal: Int,
    /** memória de cada processo (nó, :db, cada Lua isolado) medida logo após o teste */
    val procs: JSONArray? = null
)

class LabReport(val device: String, val startedAt: Long, val config: String, val results: List<TestResult>, val soak: String, val suiteMs: Long,
                /** dados extras estruturados (aparelho, config, processos no início/fim, RAM do sistema) — só vão para o JSON */
                val extra: JSONObject? = null) {
    /** Maior RSS (KB) visto por papel de processo em todos os testes: main / db / sandbox (o maior processo isolado) e a soma de todos num instante. */
    private fun procPeaks(): Map<String, Long> {
        val m = HashMap<String, Long>(); var sumMax = 0L
        for (r in results) { val a = r.procs ?: continue; var sum = 0L
            for (i in 0 until a.length()) { val p = a.getJSONObject(i); val role = p.optString("role", "?"); val rss = p.optLong("rssKb", 0); sum += rss
                m[role] = maxOf(m[role] ?: 0L, rss); m["$role-pico"] = maxOf(m["$role-pico"] ?: 0L, p.optLong("rssPeakKb", 0)) }
            sumMax = maxOf(sumMax, sum) }
        m["soma"] = sumMax; return m
    }

    fun toJson(): JSONObject {
        val tests = JSONArray()
        for (r in results) tests.put(JSONObject().put("group", r.group).put("name", r.name).put("verdict", r.verdict.name).put("detail", r.detail)
            .put("wallMs", r.wallMs).put("cpuMs", r.cpuMs).put("luaPeakKb", r.luaPeakKb).put("pssAppKb", r.pssKb).put("battStart", r.battStart).put("battEnd", r.battEnd)
            .put("tempC", r.tempC.toDouble()).put("thermal", r.thermal).also { o -> r.procs?.let { o.put("procs", it) } })
        val auto = results.filter { it.verdict == Verdict.PASS || it.verdict == Verdict.FAIL }
        val j = JSONObject().put("schema", "vagalun-lab-run-v1").put("startedAt", startedAt).put("suiteMs", suiteMs).put("deviceText", device).put("configText", config)
            .put("autoPass", auto.count { it.verdict == Verdict.PASS }).put("autoTotal", auto.size).put("manualPending", results.count { it.verdict == Verdict.MANUAL })
            .put("procPeaksRssKb", JSONObject(procPeaks() as Map<*, *>)).put("tests", tests).put("soakSummary", soak)
        extra?.let { e -> for (k in e.keys()) j.put(k, e.get(k)) }
        return j
    }

    fun text(): String {
        val f = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
        val sb = StringBuilder()
        sb.appendLine("=== VAGALUN FUNCTIONS LAB — RELATÓRIO ===")
        sb.appendLine("data: ${f.format(Date(startedAt))}   duração da suíte: ${suiteMs / 1000.0}s")
        sb.appendLine("aparelho: $device")
        sb.appendLine("config: $config")
        val auto = results.filter { it.verdict == Verdict.PASS || it.verdict == Verdict.FAIL }
        sb.appendLine("automáticos: ${auto.count { it.verdict == Verdict.PASS }}/${auto.size} passaram;  manuais pendentes: ${results.count { it.verdict == Verdict.MANUAL }}")
        sb.appendLine()
        val timed = results.filter { it.verdict != Verdict.MANUAL }
        val first = timed.firstOrNull(); val last = timed.lastOrNull()
        if (first != null && last != null && first.battStart >= 0 && last.battEnd >= 0) {
            val perHour = (first.battStart - last.battEnd) * 3_600_000.0 / suiteMs
            sb.appendLine("bateria na suíte: ${first.battStart}% -> ${last.battEnd}% em ${suiteMs / 1000}s  (resolução de 1%: só vale ≈ ${String.format(Locale.US, "%.1f", perHour)} %/h com ≥ 30 min; carregar distorce)")
        } else sb.appendLine("bateria/hora: sem leitura. Use a coleta longa (Soak) para medir de verdade.")
        sb.appendLine()
        var g = ""
        for (r in results) {
            if (r.group != g) { g = r.group; sb.appendLine("--- $g ---") }
            sb.appendLine("[${r.verdict}] ${r.name}")
            sb.appendLine("      ${r.detail}")
            if (r.verdict != Verdict.MANUAL)
                sb.appendLine("      tempo=${r.wallMs}ms cpu=${r.cpuMs}ms luaPico=${r.luaPeakKb}KB pssApp=${r.pssKb}KB bat=${r.battStart}->${r.battEnd}% temp=${String.format(Locale.US, "%.1f", r.tempC)}C thermal=${r.thermal}")
        }
        sb.appendLine()
        val peaks = procPeaks()
        if (peaks.size > 1) {
            sb.appendLine("--- Memória (RSS) por processo durante a suíte ---")
            fun mb(k: String) = String.format(Locale.US, "%.1f MB", (peaks[k] ?: 0L) / 1024.0)
            sb.appendLine("nó principal: ${mb("main")} (pico do processo ${mb("main-pico")});  :db: ${mb("db")} (pico ${mb("db-pico")})")
            sb.appendLine("maior processo Lua isolado: ${mb("sandbox")} (pico do processo ${mb("sandbox-pico")});  soma de TODOS os processos num instante: ${mb("soma")}")
            extra?.optJSONArray("procsEnd")?.let { a -> for (i in 0 until a.length()) { val p = a.getJSONObject(i)
                sb.appendLine("  fim: ${p.optString("role")} ${p.optString("tenant")} pid=${p.optInt("pid")} rss=${p.optLong("rssKb")}KB pico=${p.optLong("rssPeakKb")}KB pss=${p.optLong("pssKb", -1)}KB uss=${p.optLong("ussKb", -1)}KB threads=${p.optLong("threads", -1)}") } }
            sb.appendLine()
        }
        sb.appendLine("--- Coleta longa (Soak): Doze, troca de rede, app morto pelo fabricante ---")
        sb.appendLine(soak)
        return sb.toString()
    }
}
