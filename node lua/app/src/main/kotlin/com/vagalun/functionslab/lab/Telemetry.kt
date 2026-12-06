package com.vagalun.functionslab.lab

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.handler.Reply
import com.vagalun.functionslab.handler.RequestRecorder
import com.vagalun.functionslab.service.FunctionsService
import com.vagalun.functionslab.service.Status
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Caixa-preta do nó. Grava, em arquivos do app (files/telemetry/), tudo o que dá para medir:
 *  - samples.jsonl: uma linha JSON por amostra (60 s parado / 15 s com tráfego; configurável): memória de CADA processo (nó, :db, cada Lua isolado),
 *    RAM do sistema, bateria/corrente/potência, calor, CPU, rede, Doze/standby, fila, sandboxes quentes, estatística dos pedidos do intervalo (latências, erros, histograma).
 *  - events.jsonl (+ events-db.jsonl, escrito pelo processo :db): eventos pontuais (rede, calor, tela, Doze, tomada, memória baixa do Android, morte de sandbox, :db reiniciado, lacunas de amostra).
 *  - requests-notable.jsonl: pedidos que falharam, foram lentos (≥ 1 s) ou pagaram partida a frio.
 *  - lab-runs (um .json por rodada): cada execução do Limits Lab, estruturada.
 * Exporta tudo para UM arquivo JSON (pasta Download/VagalunLab do aparelho) e compartilha. Nada daqui sai do aparelho sozinho.
 */
class Telemetry(private val app: LabApp) : RequestRecorder {
    val sys = SysProbe(app)
    val dir = File(app.filesDir, "telemetry").also { it.mkdirs() }
    val labDir = File(dir, "lab-runs").also { it.mkdirs() }
    private val samplesF = File(dir, "samples.jsonl")
    private val eventsF = File(dir, "events.jsonl")
    private val eventsDbF = File(dir, "events-db.jsonl")
    private val notableF = File(dir, "requests-notable.jsonl")
    private val prefs = app.getSharedPreferences("telemetry", Context.MODE_PRIVATE)
    private val ioLock = Any()
    val reqStats = RequestStats()
    /** Preenchido pelo FunctionsService: reconexões do WebSocket do signaling. */
    @Volatile var linkReconnects: (() -> Int)? = null
    @Volatile var lastSaved: String = ""
    @Volatile var lastSavedAt: Long = 0

    @Volatile private var thread: Thread? = null
    private var lastTickElapsed = 0L
    private var lastSampleT = 0L
    private var lastElapsed = 0L; private var lastAwake = 0L
    private var lastDbPid = -1
    private var lastCheckpointAt = System.currentTimeMillis()
    private val lastCpu = HashMap<String, Pair<Long, Long>>()   // "chamador:pid" -> (cpuMs, elapsedRealtime): cada chamador (coletor, tela, lab) tem a sua linha de base
    private val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", Locale.US)

    // ------------------------------------------------------------------------------------------------ arquivos
    private fun append(f: File, line: String, cap: Long): Unit = synchronized(ioLock) {
        try {
            if (f.length() > cap) { val old = File(f.path + ".old"); old.delete(); f.renameTo(old) }   // 2 gerações: nada cresce sem limite
            FileOutputStream(f, true).use { it.write((line + "\n").toByteArray()) }
        } catch (_: Throwable) { }
    }
    private fun lines(f: File): List<String> = try { if (f.exists()) f.readLines().filter { it.startsWith("{") && it.endsWith("}") } else emptyList() } catch (_: Throwable) { emptyList() }
    private fun bothGenerations(f: File): List<File> = listOf(File(f.path + ".old"), f).filter { it.exists() }
    /** Últimas n linhas sem ler o arquivo todo (lê só o final). */
    private fun tail(f: File, n: Int): List<String> = try {
        val out = ArrayList<String>()
        for (g in bothGenerations(f).reversed()) {
            RandomAccessFile(g, "r").use { r ->
                val len = r.length(); val take = minOf(len, 1_500_000L); r.seek(len - take)
                val buf = ByteArray(take.toInt()); r.readFully(buf)
                val ls = String(buf).lines().let { if (take < len) it.drop(1) else it }.filter { it.startsWith("{") && it.endsWith("}") }
                out.addAll(0, ls)
            }
            if (out.size >= n) break
        }
        out.takeLast(n)
    } catch (_: Throwable) { emptyList() }
    private fun streamLines(f: File, each: (String) -> Unit) { for (g in bothGenerations(f)) try { g.bufferedReader().useLines { s -> s.forEach { if (it.startsWith("{") && it.endsWith("}")) each(it) } } } catch (_: Throwable) { } }

    fun sizeBytes(): Long = (dir.listFiles() ?: emptyArray()).sumOf { f -> if (f.isDirectory) (f.listFiles() ?: emptyArray()).sumOf { it.length() } else f.length() }
    fun sampleCount(): Int { var n = 0; for (g in bothGenerations(samplesF)) try { g.bufferedReader().useLines { s -> n += s.count() } } catch (_: Throwable) { }; return n }
    fun clearAll() { synchronized(ioLock) { dir.listFiles()?.forEach { if (it.isDirectory) it.deleteRecursively() else it.delete() }; labDir.mkdirs() }; reqStats.reset() }

    // ------------------------------------------------------------------------------------------------ eventos
    fun event(type: String, data: JSONObject = JSONObject()) {
        try { append(eventsF, data.put("t", System.currentTimeMillis()).put("type", type).toString(), 2_000_000) } catch (_: Throwable) { }
    }

    // ------------------------------------------------------------------------------------------------ processos
    private val SLIM = listOf("role", "pid", "tenant", "gen", "rssKb", "rssPeakKb", "pssKb", "ussKb", "swapKb", "rssAnonKb", "rssFileKb", "threads", "cpuMs", "cpuPct",
        "nativeHeapAllocKb", "jvmHeapUsedKb", "uses", "sbAgeMs", "ageMs", "fds", "err")
    private fun slim(p: JSONObject): JSONObject { val o = JSONObject(); for (k in SLIM) if (p.has(k)) o.put(k, p.get(k)); return o }

    /** Principal + :db + cada processo isolado quente, cada um medido por ele mesmo. full=false: só os campos principais. */
    fun procs(full: Boolean = false, caller: String = "tel"): JSONArray {
        val list = ArrayList<JSONObject>()
        list.add(try { ProcSelf.snapshot("main") } catch (t: Throwable) { JSONObject().put("role", "main").put("err", t.javaClass.simpleName) })
        list.add(app.db.procSnapshot())
        try { list.addAll(app.pool.procSnapshots()) } catch (t: Throwable) { list.add(JSONObject().put("role", "sandbox").put("err", "pool:" + t.javaClass.simpleName)) }
        val now = SystemClock.elapsedRealtime(); val out = JSONArray()
        synchronized(lastCpu) {
            for (p in list) {
                val pid = p.optInt("pid", -1); val cpu = p.optLong("cpuMs", -1)
                if (pid > 0 && cpu >= 0) { val key = "$caller:$pid"; lastCpu[key]?.let { (c0, t0) -> if (now > t0 && cpu >= c0) p.put("cpuPct", Math.round((cpu - c0) * 1000.0 / (now - t0)) / 10.0) }; lastCpu[key] = cpu to now }
                out.put(if (full) p else slim(p))
            }
            if (lastCpu.size > 200) lastCpu.clear()
        }
        return out
    }

    private fun dbSizes(): JSONObject {
        var tot = 0L; var max = 0L; var n = 0; var wal = 0L
        app.tenants.root.listFiles()?.filter { it.isDirectory }?.forEach { d ->
            val s = File(d, "db.sqlite").length(); val w = File(d, "db.sqlite-wal").length(); tot += s; wal += w; n++; if (s > max) max = s
        }
        return JSONObject().put("n", n).put("dbTotalKb", tot / 1024).put("dbMaxKb", max / 1024).put("walTotalKb", wal / 1024)
    }
    fun tenantsNow(): JSONArray {
        val a = JSONArray()
        app.tenants.root.listFiles()?.filter { it.isDirectory }?.sortedBy { it.name }?.forEach { d ->
            val m = app.tenants.get(d.name)
            a.put(JSONObject().put("tenant", d.name).put("dbKb", File(d, "db.sqlite").length() / 1024).put("walKb", File(d, "db.sqlite-wal").length() / 1024)
                .put("codeBytes", File(d, "code.lua").length()).put("version", m?.version ?: -1).put("leaseEpoch", m?.leaseEpoch ?: -1))
        }
        return a
    }

    private fun nodeJson(): JSONObject {
        val h = app.handler; val st = Status.flow.value
        val j = JSONObject().put("running", FunctionsService.isRunning()).put("link", st.link).put("served", st.served).put("failed", st.failed).put("sendFailed", st.sendFailed)
            .put("queue", h?.queueDepth() ?: 0).put("maxQueue", app.config.maxQueue).put("maxConc", app.config.maxConcurrent).put("admissionCpuPct", app.admission.cpuPct())
        h?.stats()?.let { j.put("handlerServed", it.first).put("handlerRefused", it.second) }
        linkReconnects?.let { j.put("reconnects", it()) }
        return j
    }

    private inline fun JSONObject.part(name: String, f: () -> Any?) { try { f()?.let { put(name, it) } } catch (t: Throwable) { put("err_$name", "${t.javaClass.simpleName}: ${t.message}") } }

    /** Uma amostra completa AGORA. Nunca lança: cada parte falha sozinha. */
    fun sample(intervalMs: Long = 0): JSONObject {
        val now = System.currentTimeMillis(); val el = SystemClock.elapsedRealtime(); val aw = SystemClock.uptimeMillis()
        val j = JSONObject().put("t", now).put("elapsedMs", el).put("awakeMs", aw).put("gapMs", if (lastSampleT > 0) now - lastSampleT else 0).put("intervalMs", intervalMs)
        j.part("bat") { sys.battery() }; j.part("therm") { sys.thermal() }; j.part("mem") { sys.memory() }; j.part("cpu") { sys.cpu() }
        j.part("net") { sys.network() }; j.part("dev") { sys.powerState() }
        j.part("procs") { val p = procs(false)
            var rss = 0L; var pss = 0L; for (i in 0 until p.length()) { rss += p.getJSONObject(i).optLong("rssKb", 0); pss += p.getJSONObject(i).optLong("pssKb", 0) }
            j.put("procsRssKb", rss).put("procsPssKb", pss); p }
        j.part("node") { nodeJson() }; j.part("pool") { app.pool.statsJson() }; j.part("db") { dbSizes() }
        j.part("req") { reqStats.drain() }
        lastSampleT = now; lastElapsed = el; lastAwake = aw
        return j
    }

    /** Grava uma amostra agora (útil com o nó parado, p.ex. durante o Limits Lab). */
    fun recordNow() { append(samplesF, sample(0).put("reason", "manual").toString(), SAMPLES_CAP) }

    // ------------------------------------------------------------------------------------------------ coleta contínua (enquanto o nó roda)
    private var thermalListener: PowerManager.OnThermalStatusChangedListener? = null
    private var netCb: ConnectivityManager.NetworkCallback? = null
    private var rcv: BroadcastReceiver? = null
    private val thermalExec = Executors.newSingleThreadExecutor { r -> Thread(r, "tel-thermal").also { it.isDaemon = true } }

    private fun intervalMs(): Long = (if (reqStats.activeRecently() || (app.handler?.queueDepth() ?: 0) > 0) app.config.telActiveSec else app.config.telIdleSec).coerceIn(2, 3600) * 1000L

    @Synchronized fun start() {
        if (thread != null) return
        event("telemetry_start", JSONObject().put("pid", Process.myPid()).put("procAgeMs", SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()))
        app.pool.onEvent = { type, d -> event(type, d) }
        val pm = app.getSystemService(Context.POWER_SERVICE) as PowerManager
        runCatching { thermalListener = PowerManager.OnThermalStatusChangedListener { s -> event("thermal_status", JSONObject().put("status", s)) }.also { pm.addThermalStatusListener(thermalExec, it) } }
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        runCatching {
            netCb = object : ConnectivityManager.NetworkCallback() {
                private fun kind(n: Network): String { val c = cm.getNetworkCapabilities(n) ?: return "?"
                    return when { c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"; c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"; else -> "other" } }
                override fun onAvailable(n: Network) { event("net_available", JSONObject().put("kind", kind(n))) }
                override fun onLost(n: Network) { event("net_lost", JSONObject().put("kind", kind(n))) }
            }.also { cm.registerDefaultNetworkCallback(it) }
        }
        runCatching {
            rcv = object : BroadcastReceiver() {
                override fun onReceive(c: Context, i: Intent) {
                    val d = JSONObject().put("action", i.action?.substringAfterLast('.') ?: "?")
                    runCatching { if (i.action == PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED) d.put("dozeIdle", pm.isDeviceIdleMode) }
                    runCatching { if (i.action == PowerManager.ACTION_POWER_SAVE_MODE_CHANGED) d.put("powerSave", pm.isPowerSaveMode) }
                    event("device_state", d)
                }
            }.also {
                app.registerReceiver(it, IntentFilter().apply {
                    addAction(Intent.ACTION_SCREEN_ON); addAction(Intent.ACTION_SCREEN_OFF); addAction(Intent.ACTION_POWER_CONNECTED); addAction(Intent.ACTION_POWER_DISCONNECTED)
                    addAction(Intent.ACTION_BATTERY_LOW); addAction(Intent.ACTION_BATTERY_OKAY); addAction(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED); addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
                })
            }
        }
        thread = Thread({ loop() }, "telemetry").apply { isDaemon = true; start() }
    }

    @Synchronized fun stop() {
        val t = thread ?: return
        thread = null; t.interrupt()
        runCatching { thermalListener?.let { (app.getSystemService(Context.POWER_SERVICE) as PowerManager).removeThermalStatusListener(it) } }; thermalListener = null
        runCatching { netCb?.let { (app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) } }; netCb = null
        runCatching { rcv?.let { app.unregisterReceiver(it) } }; rcv = null
        app.pool.onEvent = null
        runCatching { append(samplesF, sample(0).put("reason", "stop").toString(), SAMPLES_CAP) }
        event("telemetry_stop"); flushNotable()
        Thread { checkpoint() }.apply { isDaemon = true; start() }   // grava o resumo em Download/ antes de o processo poder ser encerrado
    }

    private fun loop() {
        tick(0)
        lastTickElapsed = SystemClock.elapsedRealtime()
        while (!Thread.currentThread().isInterrupted) {
            try { Thread.sleep(1000) } catch (_: InterruptedException) { break }
            val now = SystemClock.elapsedRealtime(); val iv = intervalMs()
            if (now - lastTickElapsed >= iv) { lastTickElapsed = now; try { tick(iv) } catch (_: Throwable) { } }
            if (reqStats.notablePending() >= 50) flushNotable()
        }
    }

    private fun tick(iv: Long) {
        val prevElapsed = lastElapsed; val prevAwake = lastAwake; val prevT = lastSampleT
        val s = sample(iv)
        append(samplesF, s.toString(), SAMPLES_CAP)
        flushNotable()
        // lacuna: o coletor ficou bem mais tempo parado do que o intervalo => CPU suspensa (Doze) ou processo congelado
        if (prevT > 0 && iv > 0) {
            val gap = s.optLong("t") - prevT
            if (gap > iv * 5 / 2 + 5000) event("sample_gap", JSONObject().put("gapMs", gap).put("expectedMs", iv)
                .put("deepSleepMs", (s.optLong("elapsedMs") - prevElapsed) - (s.optLong("awakeMs") - prevAwake)))
        }
        // :db reiniciou? (pid mudou)
        runCatching {
            val p = s.optJSONArray("procs")
            if (p != null) for (i in 0 until p.length()) { val o = p.getJSONObject(i); if (o.optString("role") == "db" && o.optInt("pid", -1) > 0) {
                val pid = o.optInt("pid"); if (lastDbPid > 0 && pid != lastDbPid) event("db_pid_changed", JSONObject().put("old", lastDbPid).put("new", pid)); lastDbPid = pid } }
        }
        checkExitReasons()   // limita-se sozinho a 1 consulta por minuto
        val every = app.config.checkpointMin * 60_000L
        if (every > 0 && System.currentTimeMillis() - lastCheckpointAt >= every) { lastCheckpointAt = System.currentTimeMillis(); Thread { checkpoint() }.apply { isDaemon = true; start() } }
    }

    private var lastExitCheck = 0L
    private fun checkExitReasons() {
        val now = SystemClock.elapsedRealtime(); if (now - lastExitCheck < 60_000) return; lastExitCheck = now
        val seen = prefs.getLong("exitSeen", 0L); var maxT = seen
        val a = sys.exitReasons(40)
        for (i in 0 until a.length()) { val e = a.getJSONObject(i); val t = e.optLong("t", 0)
            if (t > seen) { event("process_exit", e); if (t > maxT) maxT = t } }
        if (maxT > seen) prefs.edit().putLong("exitSeen", maxT).apply()
    }

    // ------------------------------------------------------------------------------------------------ pedidos
    override fun onRequest(op: String, h: JSONObject, bodyIn: Int, r: Reply, queueWaitMs: Long, depthAtArrival: Int, handleMs: Long) {
        if (op == "invoke") reqStats.record(h, bodyIn, r.header, queueWaitMs, depthAtArrival, handleMs)
        else event("op_$op", JSONObject().put("tenant", h.optString("tenantId")).put("ok", r.header.optBoolean("ok")).put("code", r.header.optString("code", "")).put("ms", handleMs).put("bytesIn", bodyIn))
    }
    private fun flushNotable() { val rows = reqStats.takeNotable(); if (rows.isNotEmpty()) synchronized(ioLock) { rows.forEach { append(notableF, it, 4_000_000) } } }

    // ------------------------------------------------------------------------------------------------ Limits Lab
    fun saveLabRun(json: JSONObject, text: String): ExportStore.Saved {
        val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        runCatching { File(labDir, "labrun-$stamp.json").writeText(json.toString()) }
        val name = "vagalun-lab-${deviceTag()}-labrun-$stamp"
        val saved = ExportStore.save(app, "$name.json", "application/json") { it.write(json.toString().toByteArray()) }
        runCatching { ExportStore.save(app, "$name.txt", "text/plain") { it.write(text.toByteArray()) } }
        lastSaved = saved.describe(); lastSavedAt = System.currentTimeMillis()
        event("lab_run_saved", JSONObject().put("file", saved.describe()))
        return saved
    }

    // ------------------------------------------------------------------------------------------------ exportação
    fun deviceTag(): String = (android.os.Build.MANUFACTURER + "-" + android.os.Build.MODEL).replace(Regex("[^A-Za-z0-9]+"), "_").trim('_').take(40)

    fun configJson(): JSONObject {
        val c = app.config
        return JSONObject().put("maxInstr", c.maxInstr).put("maxMemMb", c.maxMemMb).put("maxMs", c.maxMs).put("maxDbCalls", c.maxDbCalls).put("dbQuotaMb", c.dbQuotaMb)
            .put("patternBudget", c.patternBudget).put("maxTenants", c.maxTenants).put("maxWarm", c.maxWarm).put("maxPerSite", c.maxPerSite).put("idleSec", c.idleSec).put("minBatteryPct", c.minBatteryPct)
            .put("allowLowBatteryIfCharging", c.allowLowBatteryIfCharging).put("refuseThermalAtLeast", c.refuseThermalAtLeast).put("cpuCeilingPct", c.cpuCeilingPct)
            .put("maxQueue", c.maxQueue).put("maxConcurrent", c.maxConcurrent).put("netPolicy", c.netPolicy).put("keepCpuAwake", c.keepCpuAwake)
            .put("telIdleSec", c.telIdleSec).put("telActiveSec", c.telActiveSec)
            .put("signalingHost", runCatching { java.net.URI(c.signalingUrl).host ?: "" }.getOrDefault(""))   // só o host; chaves e URL completa ficam de fora
    }

    /** Estado completo de agora (para o export e para a tela "Dados"). */
    fun nowJson(): JSONObject {
        val j = JSONObject()
        j.part("device") { sys.device() }; j.part("memory") { sys.memory() }; j.part("battery") { sys.battery() }; j.part("thermal") { sys.thermal() }; j.part("cpu") { sys.cpu() }
        j.part("network") { sys.network() }; j.part("power") { sys.powerState() }; j.part("procs") { procs(true) }; j.part("pool") { app.pool.statsJson() }
        j.part("node") { nodeJson() }; j.part("tenants") { tenantsNow() }; j.part("exitReasons") { sys.exitReasons(60) }
        return j
    }

    /**
     * Escreve o JSON de exportação em `out`. full=true: TODAS as amostras e eventos (pode ter dezenas de MB após dias).
     * full=false: resumo calculado + últimas 300 amostras + últimos eventos (leve, para mandar por mensagem).
     */
    fun writeExport(out: OutputStream, full: Boolean) {
        flushNotable()
        val w = out.bufferedWriter(Charsets.UTF_8)
        val now = System.currentTimeMillis()
        w.write("{\"schema\":\"vagalun-lab-export-v1\",\"kind\":\"${if (full) "full" else "summary"}\",\"exportedAt\":$now,\"exportedAtIso\":${JSONObject.quote(iso.format(Date(now)))}")
        w.write(",\"note\":${JSONObject.quote("Memória por processo: samples[].procs[] (role main/db/sandbox; rssKb = RAM residente, rssPeakKb = pico desde o início do processo, pssKb = proporcional, ussKb = privada). Isolados medem a si mesmos por Binder.")}")
        val nowJ = nowJson()
        w.write(",\"config\":"); w.write(configJson().toString())
        w.write(",\"now\":"); w.write(nowJ.toString())
        w.write(",\"summary\":"); w.write(summary().toString())
        // eventos (principal + :db), em ordem de tempo
        val ev = ArrayList<JSONObject>()
        val evLines = ArrayList<String>(); streamLines(eventsF) { evLines.add(it) }; streamLines(eventsDbF) { evLines.add(it) }
        (if (full) evLines else evLines.takeLast(2000)).forEach { try { ev.add(JSONObject(it)) } catch (_: Throwable) { } }
        ev.sortBy { it.optLong("t") }
        w.write(",\"events\":["); (if (full) ev else ev.takeLast(300)).forEachIndexed { i, e -> if (i > 0) w.write(","); w.write(e.toString()) }; w.write("]")
        // pedidos notáveis
        w.write(",\"requestsNotable\":["); val nl = if (full) bothGenerations(notableF).flatMap { lines(it) } else tail(notableF, 100)
        nl.forEachIndexed { i, l -> if (i > 0) w.write(","); w.write(l) }; w.write("]")
        w.write(",\"requestsRecent\":"); w.write(reqStats.recentJson().toString())
        // Limits Lab
        val runs = (labDir.listFiles() ?: emptyArray()).filter { it.name.endsWith(".json") }.sortedBy { it.name }.let { if (full) it else it.takeLast(3) }
        w.write(",\"labRuns\":["); runs.forEachIndexed { i, f -> if (i > 0) w.write(","); w.write(runCatching { f.readText() }.getOrDefault("null")) }; w.write("]")
        // monitor Soak (texto)
        val soakLog = File(File(app.filesDir, "soak"), "events.log")
        val soakTxt = runCatching { if (soakLog.exists()) soakLog.readLines().let { if (full) it else it.takeLast(100) }.joinToString("\n") else "" }.getOrDefault("")
        w.write(",\"soakLog\":${JSONObject.quote(soakTxt)}")
        // amostras
        w.write(",\"samples\":[")
        var first = true
        val src: (String) -> Unit = { l -> if (!first) w.write(","); first = false; w.write(l) }
        if (full) { for (g in bothGenerations(samplesF)) try { g.bufferedReader().useLines { s -> s.forEach { if (it.startsWith("{") && it.endsWith("}")) src(it) } } } catch (_: Throwable) { } }
        else tail(samplesF, 300).forEach(src)
        w.write("]}")
        w.flush()
    }

    /** Salva em Download/VagalunLab/ e devolve onde ficou. */
    fun exportToDownloads(full: Boolean): ExportStore.Saved {
        val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        val saved = ExportStore.save(app, "vagalun-lab-${deviceTag()}-${if (full) "completo" else "resumo"}-$stamp.json", "application/json") { writeExport(it, full) }
        lastSaved = saved.describe(); lastSavedAt = System.currentTimeMillis()
        event("export", JSONObject().put("full", full).put("file", saved.describe()))
        return saved
    }

    /** Resumo automático (sobrescreve o mesmo arquivo): sobrevive a um app morto/desinstalado porque fica em Download/. */
    fun checkpoint() {
        try {
            val saved = ExportStore.save(app, "vagalun-lab-${deviceTag()}-checkpoint.json", "application/json", overwrite = true) { writeExport(it, false) }
            lastSaved = saved.describe(); lastSavedAt = System.currentTimeMillis()
        } catch (t: Throwable) { event("checkpoint_failed", JSONObject().put("err", "${t.javaClass.simpleName}: ${t.message}")) }
    }

    // ------------------------------------------------------------------------------------------------ resumo calculado
    private class RS { var rssMax = 0L; var rssPeak = 0L; var pssMax = 0L; var ussMax = 0L; var cpuMax = 0.0; var cpuSum = 0.0; var cpuN = 0; var rssSum = 0L; var rssN = 0
        var countMax = 0; var sumMax = 0L; var threadsMax = 0L; var fdsMax = 0L }

    fun summary(): JSONObject {
        val roles = HashMap<String, RS>()
        var n = 0; var firstT = 0L; var lastT = 0L
        var allRssMax = 0L; var allPssMax = 0L
        var availMin = Long.MAX_VALUE; var availSum = 0L; var availN = 0; var lowMemN = 0; var swapUsedMax = 0L; var totalKb = 0L
        var thMax = 0; var th2 = 0; var tempMax = -1.0; var tempSum = 0.0; var tempN = 0; var headMax = 0.0
        var pctFirst = -1; var pctLast = -1
        var unHours = 0.0; var unDrop = 0.0; var chHours = 0.0; var chGain = 0.0
        var pwrMax = 0.0; var pwrSum = 0.0; var pwrN = 0; var pwrScreenOffSum = 0.0; var pwrScreenOffN = 0
        var gaps = 0; var maxGap = 0L; var deepSleep = 0L
        val netKinds = HashMap<String, Int>(); var notValidated = 0; var rssiMin = 0
        var nodeRun = 0; var served = 0L; var refused = 0L; var reconnects = 0
        var rTot = 0L; var rOk = 0L; var rCold = 0L; var rBytesIn = 0L; var rBytesOut = 0L; var queueMax = 0; var rpsMax = 0.0; var rWinMs = 0L
        val byCode = HashMap<String, Long>(); val hist = LongArray(HIST_BOUNDS.size + 1); var handleP95Max = 0L; var startMaxMs = 0L; var waitMaxMs = 0L
        var dbTotMax = 0L; var poolLast: JSONObject? = null
        var prev: JSONObject? = null
        var sysCpuMax = 0.0
        val vmFirst = HashMap<String, Long>(); val vmLast = HashMap<String, Long>()

        for (g in bothGenerations(samplesF)) try { g.bufferedReader().useLines { seq -> for (line in seq) {
            if (!line.startsWith("{") || !line.endsWith("}")) continue
            val s = try { JSONObject(line) } catch (_: Throwable) { continue }
            n++; val t = s.optLong("t"); if (firstT == 0L) firstT = t; lastT = t
            // processos
            val procs = s.optJSONArray("procs"); val sbCount = HashMap<String, Int>(); val sbSum = HashMap<String, Long>()
            var rssAll = 0L; var pssAll = 0L
            if (procs != null) for (i in 0 until procs.length()) {
                val p = procs.getJSONObject(i); val role = p.optString("role", "?"); val r = roles.getOrPut(role) { RS() }
                val rss = p.optLong("rssKb", 0); val pss = p.optLong("pssKb", 0)
                rssAll += rss; pssAll += pss
                if (rss > r.rssMax) r.rssMax = rss; if (p.optLong("rssPeakKb", 0) > r.rssPeak) r.rssPeak = p.optLong("rssPeakKb"); if (pss > r.pssMax) r.pssMax = pss
                if (p.optLong("ussKb", 0) > r.ussMax) r.ussMax = p.optLong("ussKb"); if (p.optLong("threads", 0) > r.threadsMax) r.threadsMax = p.optLong("threads"); if (p.optLong("fds", 0) > r.fdsMax) r.fdsMax = p.optLong("fds")
                if (rss > 0) { r.rssSum += rss; r.rssN++ }
                if (p.has("cpuPct")) { val c = p.optDouble("cpuPct"); if (c > r.cpuMax) r.cpuMax = c; r.cpuSum += c; r.cpuN++ }
                sbCount[role] = (sbCount[role] ?: 0) + 1; sbSum[role] = (sbSum[role] ?: 0L) + rss
            }
            for ((role, c) in sbCount) { val r = roles.getOrPut(role) { RS() }; if (c > r.countMax) r.countMax = c; val sm = sbSum[role] ?: 0L; if (sm > r.sumMax) r.sumMax = sm }
            if (rssAll > allRssMax) allRssMax = rssAll; if (pssAll > allPssMax) allPssMax = pssAll
            // memória do sistema
            s.optJSONObject("mem")?.let { m ->
                val av = if (m.has("MemAvailable")) m.optLong("MemAvailable") else m.optLong("amAvailKb", -1)
                if (av >= 0) { if (av < availMin) availMin = av; availSum += av; availN++ }
                if (m.optBoolean("lowMemory")) lowMemN++
                totalKb = maxOf(totalKb, m.optLong("MemTotal", m.optLong("amTotalKb", 0)))
                val su = m.optLong("SwapTotal", 0) - m.optLong("SwapFree", 0); if (su > swapUsedMax) swapUsedMax = su
                for (k in m.keys()) if (k.startsWith("vm_")) { val v = m.optLong(k); vmFirst.putIfAbsent(k, v); vmLast[k] = v }
            }
            // calor
            s.optJSONObject("therm")?.let { th -> val st = th.optInt("status", 0); if (st > thMax) thMax = st; if (st >= 2) th2++; if (th.has("headroom10s")) headMax = maxOf(headMax, th.optDouble("headroom10s")) }
            val bat = s.optJSONObject("bat")
            if (bat != null) {
                val tc = bat.optDouble("tempC", -1.0); if (tc > tempMax) tempMax = tc; if (tc > 0) { tempSum += tc; tempN++ }
                val pct = bat.optInt("pct", -1); if (pct >= 0) { if (pctFirst < 0) pctFirst = pct; pctLast = pct }
                val plugged = bat.optInt("plugged", 0) != 0
                val pb = prev?.optJSONObject("bat")
                if (pb != null && pct >= 0 && pb.optInt("pct", -1) >= 0 && (pb.optInt("plugged", 0) != 0) == plugged) {
                    val dt = (t - prev!!.optLong("t")) / 3_600_000.0; val d = (pb.optInt("pct") - pct).toDouble()
                    if (dt > 0 && dt < 3) { if (plugged) { chHours += dt; if (d < 0) chGain += -d } else { unHours += dt; if (d > 0) unDrop += d } }
                }
                if (bat.has("powerMwEst") && !plugged) { val p = bat.optDouble("powerMwEst"); if (p > pwrMax) pwrMax = p; pwrSum += p; pwrN++
                    if (s.optJSONObject("dev")?.optBoolean("screenOn", true) == false) { pwrScreenOffSum += p; pwrScreenOffN++ } }
            }
            s.optJSONObject("cpu")?.let { c -> if (c.has("systemBusyPct")) sysCpuMax = maxOf(sysCpuMax, c.optDouble("systemBusyPct")) }
            // suspensão (Doze): lacunas e tempo em sono profundo
            val iv = s.optLong("intervalMs", 0); val gap = s.optLong("gapMs", 0)
            if (iv > 0 && gap > iv * 5 / 2 + 5000) gaps++; if (gap > maxGap) maxGap = gap
            prev?.let { p -> val de = (s.optLong("elapsedMs") - p.optLong("elapsedMs")) - (s.optLong("awakeMs") - p.optLong("awakeMs")); if (de > 0 && s.optLong("elapsedMs") > p.optLong("elapsedMs")) deepSleep += de }
            // rede
            s.optJSONObject("net")?.let { nw -> val k = nw.optString("kind", "?"); netKinds[k] = (netKinds[k] ?: 0) + 1; if (nw.has("validated") && !nw.optBoolean("validated")) notValidated++
                if (nw.has("wifiRssiDbm")) { val r = nw.optInt("wifiRssiDbm"); if (rssiMin == 0 || r < rssiMin) rssiMin = r } }
            // nó e pedidos
            s.optJSONObject("node")?.let { nd -> if (nd.optBoolean("running")) nodeRun++; served = nd.optLong("handlerServed", served); refused = nd.optLong("handlerRefused", refused); reconnects = nd.optInt("reconnects", reconnects) }
            s.optJSONObject("db")?.let { d -> dbTotMax = maxOf(dbTotMax, d.optLong("dbTotalKb")) }
            s.optJSONObject("pool")?.let { poolLast = it }
            s.optJSONObject("req")?.let { q ->
                val c = q.optLong("n"); rTot += c; rOk += q.optLong("ok"); rCold += q.optLong("slowStart"); rBytesIn += q.optLong("bytesIn"); rBytesOut += q.optLong("bytesOut")
                queueMax = maxOf(queueMax, q.optInt("queueMax")); rpsMax = maxOf(rpsMax, q.optDouble("rps", 0.0)); rWinMs += q.optLong("windowMs")
                q.optJSONObject("byCode")?.let { bc -> for (k in bc.keys()) byCode[k] = (byCode[k] ?: 0L) + bc.optLong(k) }
                q.optJSONArray("hist")?.let { h -> for (i in 0 until minOf(h.length(), hist.size)) hist[i] += h.optLong(i) }
                handleP95Max = maxOf(handleP95Max, q.optJSONObject("handle")?.optLong("p95") ?: 0L)
                startMaxMs = maxOf(startMaxMs, q.optJSONObject("start")?.optLong("max") ?: 0L); waitMaxMs = maxOf(waitMaxMs, q.optJSONObject("wait")?.optLong("max") ?: 0L)
            }
            prev = s
        } } } catch (_: Throwable) { }

        val j = JSONObject().put("samples", n).put("firstT", firstT).put("lastT", lastT).put("spanHours", if (n > 1) (lastT - firstT) / 3_600_000.0 else 0.0).put("nodeRunningSamples", nodeRun)
        val mem = JSONObject()
        val per = JSONObject()
        for ((role, r) in roles) per.put(role, JSONObject().put("rssMaxKb", r.rssMax).put("rssPeakKbMax", r.rssPeak).put("pssMaxKb", r.pssMax).put("ussMaxKb", r.ussMax)
            .put("rssAvgKb", if (r.rssN > 0) r.rssSum / r.rssN else 0).put("cpuPctMax", r.cpuMax).put("cpuPctAvg", if (r.cpuN > 0) r.cpuSum / r.cpuN else 0.0)
            .put("threadsMax", r.threadsMax).put("fdsMax", r.fdsMax).put("processCountMax", r.countMax).put("rssSumAllProcessesOfRoleMaxKb", r.sumMax))
        mem.put("perRole", per).put("allProcessesRssMaxKb", allRssMax).put("allProcessesPssMaxKb", allPssMax)
            .put("systemAvailMinKb", if (availMin == Long.MAX_VALUE) -1 else availMin).put("systemAvailAvgKb", if (availN > 0) availSum / availN else -1).put("systemTotalKb", totalKb)
            .put("lowMemoryFlagSamples", lowMemN).put("swapUsedMaxKb", swapUsedMax)
        if (vmFirst.isNotEmpty()) { val d = JSONObject(); for ((k, v) in vmLast) d.put(k.removePrefix("vm_") + "_delta", v - (vmFirst[k] ?: v)); mem.put("kernelCountersDelta", d) }
        j.put("memory", mem)
        j.put("thermal", JSONObject().put("maxStatus", thMax).put("samplesAtOrAboveModerate", th2).put("batteryTempMaxC", tempMax).put("batteryTempAvgC", if (tempN > 0) tempSum / tempN else -1.0).put("headroomMax", headMax))
        j.put("battery", JSONObject().put("pctFirst", pctFirst).put("pctLast", pctLast)
            .put("unplugged", JSONObject().put("hours", unHours).put("dropPct", unDrop).put("pctPerHour", if (unHours > 0.5) unDrop / unHours else -1.0))
            .put("charging", JSONObject().put("hours", chHours).put("gainPct", chGain))
            .put("powerMwEstAvg", if (pwrN > 0) pwrSum / pwrN else -1.0).put("powerMwEstMax", pwrMax).put("powerMwEstAvgScreenOff", if (pwrScreenOffN > 0) pwrScreenOffSum / pwrScreenOffN else -1.0))
        j.put("cpu", JSONObject().put("systemBusyPctMax", sysCpuMax))
        j.put("suspend", JSONObject().put("gapsOver2_5x", gaps).put("maxGapSec", maxGap / 1000).put("deepSleepMinutes", deepSleep / 60_000.0))
        j.put("network", JSONObject().put("samplesByKind", JSONObject(netKinds as Map<*, *>)).put("notValidatedSamples", notValidated).put("wifiRssiMinDbm", rssiMin).put("signalingReconnects", reconnects))
        val rq = JSONObject().put("total", rTot).put("ok", rOk).put("byCode", JSONObject(byCode as Map<*, *>)).put("slowStartCount", rCold).put("queueMax", queueMax)
            .put("rpsMax", rpsMax).put("rpsAvg", if (rWinMs > 0) rTot * 1000.0 / rWinMs else 0.0).put("bytesIn", rBytesIn).put("bytesOut", rBytesOut)
            .put("handleP95MaxOfIntervalsMs", handleP95Max).put("startMsMax", startMaxMs).put("queueWaitMsMax", waitMaxMs).put("handlerServed", served).put("handlerRefused", refused)
        val tot = hist.sum()
        if (tot > 0) { fun pct(p: Double): String { var acc = 0L; for (i in hist.indices) { acc += hist[i]; if (acc >= Math.ceil(p * tot)) return if (i < HIST_BOUNDS.size) "<=${HIST_BOUNDS[i]}ms" else ">${HIST_BOUNDS.last()}ms" }; return "?" }
            rq.put("latencyHistBoundsMs", JSONArray(HIST_BOUNDS.toList())).put("latencyHist", JSONArray(hist.toList())).put("latencyP50", pct(0.5)).put("latencyP95", pct(0.95)).put("latencyP99", pct(0.99)) }
        j.put("requests", rq)
        j.put("dbTotalMaxKb", dbTotMax); poolLast?.let { j.put("poolLast", it) }
        // contagem de eventos por tipo
        val ec = HashMap<String, Int>(); streamLines(eventsF) { l -> Regex("\"type\":\"([^\"]+)\"").find(l)?.groupValues?.get(1)?.let { ec[it] = (ec[it] ?: 0) + 1 } }
        streamLines(eventsDbF) { l -> Regex("\"type\":\"([^\"]+)\"").find(l)?.groupValues?.get(1)?.let { ec["db:$it"] = (ec["db:$it"] ?: 0) + 1 } }
        j.put("eventCounts", JSONObject(ec as Map<*, *>))
        return j
    }

    companion object {
        const val SAMPLES_CAP = 16L * 1024 * 1024
        val HIST_BOUNDS = intArrayOf(10, 20, 50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000)

        /** Evento escrito por QUALQUER processo com acesso aos arquivos (o :db): arquivo próprio, sem concorrer com o do principal. */
        fun fileEvent(ctx: Context, type: String, data: JSONObject = JSONObject()) {
            try {
                val d = File(ctx.filesDir, "telemetry").also { it.mkdirs() }; val f = File(d, "events-db.jsonl")
                if (f.length() > 512 * 1024) { val old = File(f.path + ".old"); old.delete(); f.renameTo(old) }
                FileOutputStream(f, true).use { it.write((data.put("t", System.currentTimeMillis()).put("type", type).put("pid", Process.myPid()).put("proc", "db").toString() + "\n").toByteArray()) }
            } catch (_: Throwable) { }
        }
    }
}

/**
 * Estatística dos pedidos do INTERVALO entre duas amostras (drain() zera). Guarda também os últimos pedidos e os "notáveis"
 * (falha, lento, partida lenta) para gravar em arquivo. Tamanho limitado: milhões de pedidos não viram milhões de linhas.
 */
class RequestStats {
    private val lock = Any()
    private class Agg {
        var n = 0; var ok = 0; var slowStart = 0; var bytesIn = 0L; var bytesOut = 0L; var instr = 0L; var dbR = 0L; var dbW = 0L; var luaPeakKb = 0L; var queueMax = 0
        val byCode = HashMap<String, Int>(); val perTenant = HashMap<String, Int>()
        val handle = ArrayList<Int>(); val wall = ArrayList<Int>(); val cpu = ArrayList<Int>(); val start = ArrayList<Int>(); val wait = ArrayList<Int>()
        val hist = IntArray(Telemetry.HIST_BOUNDS.size + 1)
        val t0 = System.currentTimeMillis()
    }
    private var agg = Agg()
    @Volatile private var lastRequestAt = 0L
    private val notable = ArrayList<String>()
    private val recent = ArrayDeque<String>()

    fun activeRecently() = System.currentTimeMillis() - lastRequestAt < 60_000
    fun notablePending(): Int = synchronized(lock) { notable.size }
    fun takeNotable(): List<String> = synchronized(lock) { val c = ArrayList(notable); notable.clear(); c }
    fun recentJson(): JSONArray = JSONArray().also { a -> synchronized(lock) { recent.forEach { a.put(JSONObject(it)) } } }
    fun reset() { synchronized(lock) { agg = Agg(); notable.clear(); recent.clear() } }

    fun record(h: JSONObject, bodyIn: Int, r: JSONObject, queueWaitMs: Long, depth: Int, handleMs: Long) {
        val now = System.currentTimeMillis(); lastRequestAt = now
        val ok = r.optBoolean("ok"); val code = if (ok) "ok" else r.optString("code", "error").ifEmpty { "error" }
        val wallMs = r.optLong("wallMs"); val startMs = r.optLong("startMs"); val cpuMs = r.optLong("cpuMs")
        val tenant = h.optString("tenantId")
        val row = JSONObject().put("t", now).put("tenant", tenant).put("m", h.optString("method")).put("p", h.optString("path").substringBefore('?').take(80)).put("st", r.optInt("status"))
            .put("code", code).put("hMs", handleMs).put("wMs", wallMs).put("cpuMs", cpuMs).put("startMs", startMs).put("qMs", queueWaitMs).put("depth", depth)
            .put("instr", r.optLong("instr")).put("luaKb", r.optLong("peakMemKb")).put("dbR", r.optLong("dbReads")).put("dbW", r.optLong("dbWrites")).put("in", bodyIn).put("out", r.optLong("bytesOut"))
            .put("detail", r.optString("detail", "").take(120)).toString()
        synchronized(lock) {
            val a = agg
            a.n++; if (ok) a.ok++; a.byCode[code] = (a.byCode[code] ?: 0) + 1; if (a.perTenant.size < 40 || a.perTenant.containsKey(tenant)) a.perTenant[tenant] = (a.perTenant[tenant] ?: 0) + 1
            a.bytesIn += bodyIn; a.bytesOut += r.optLong("bytesOut"); a.instr += r.optLong("instr"); a.dbR += r.optLong("dbReads"); a.dbW += r.optLong("dbWrites")
            a.luaPeakKb = maxOf(a.luaPeakKb, r.optLong("peakMemKb")); a.queueMax = maxOf(a.queueMax, depth)
            if (startMs >= 100) a.slowStart++
            if (a.handle.size < 50_000) { a.handle.add(handleMs.toInt()); a.wait.add(queueWaitMs.toInt()); if (wallMs > 0) { a.wall.add(wallMs.toInt()); a.cpu.add(cpuMs.toInt()); a.start.add(startMs.toInt()) } }
            if (wallMs > 0) { var i = 0; while (i < Telemetry.HIST_BOUNDS.size && handleMs > Telemetry.HIST_BOUNDS[i]) i++; a.hist[i]++ }
            recent.addLast(row); while (recent.size > 300) recent.removeFirst()
            if (!ok || handleMs >= 1000 || startMs >= 500) { if (notable.size < 2000) notable.add(row) }
        }
    }

    private fun dist(v: List<Int>): JSONObject {
        if (v.isEmpty()) return JSONObject().put("n", 0)
        val s = v.sorted(); fun q(p: Double) = s[(Math.ceil(p * s.size).toInt() - 1).coerceIn(0, s.size - 1)].toLong()
        return JSONObject().put("n", s.size).put("avg", Math.round(s.sum() * 10.0 / s.size) / 10.0).put("p50", q(0.5)).put("p95", q(0.95)).put("p99", q(0.99)).put("max", s.last().toLong())
    }

    /** null se não houve pedido no intervalo. */
    fun drain(): JSONObject? {
        val a = synchronized(lock) { val c = agg; agg = Agg(); c }
        if (a.n == 0) return null
        val win = System.currentTimeMillis() - a.t0
        return JSONObject().put("n", a.n).put("ok", a.ok).put("windowMs", win).put("rps", a.n * 1000.0 / maxOf(win, 1)).put("byCode", JSONObject(a.byCode as Map<*, *>))
            .put("handle", dist(a.handle)).put("wall", dist(a.wall)).put("cpu", dist(a.cpu)).put("start", dist(a.start)).put("wait", dist(a.wait))
            .put("hist", JSONArray(a.hist.toList())).put("slowStart", a.slowStart).put("queueMax", a.queueMax).put("bytesIn", a.bytesIn).put("bytesOut", a.bytesOut)
            .put("instr", a.instr).put("dbR", a.dbR).put("dbW", a.dbW).put("luaPeakKbMax", a.luaPeakKb).put("tenants", JSONObject(a.perTenant as Map<*, *>))
    }
}