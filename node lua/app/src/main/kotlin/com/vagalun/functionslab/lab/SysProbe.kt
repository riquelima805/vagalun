package com.vagalun.functionslab.lab

import android.app.ActivityManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale

/**
 * Leituras do APARELHO (não do app): RAM do sistema, bateria/corrente, calor, CPU, rede, estado de energia (Doze, economia de bateria,
 * bucket de standby), motivos pelos quais o Android matou processos do app. Cada leitura é independente e nunca lança exceção:
 * o que o fabricante bloquear aparece como campo ausente ou "err", e as outras leituras seguem.
 */
class SysProbe(private val ctx: Context) {
    private val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    private val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
    private val bm = ctx.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
    private val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    /** Lê até `max` bytes (arquivos de /proc têm length 0, então lê em laço). Sem readNBytes: ele só existe a partir do Android 13. */
    private fun readText(path: String, max: Int = 64 * 1024): String? = try {
        File(path).inputStream().use { ins -> val buf = ByteArray(max); var n = 0
            while (n < max) { val r = ins.read(buf, n, max - n); if (r < 0) break; n += r }
            String(buf, 0, n) }
    } catch (_: Throwable) { null }
    private fun readLong(path: String): Long? = readText(path, 64)?.trim()?.toLongOrNull()
    private fun kv(path: String): Map<String, String>? = readText(path)?.lines()?.mapNotNull { l -> val i = l.indexOf(':'); if (i > 0) l.substring(0, i).trim() to l.substring(i + 1).trim() else null }?.toMap()
    private fun num(s: String?): Long? = s?.let { Regex("(\\d+)").find(it)?.value?.toLongOrNull() }
    private inline fun guard(j: JSONObject, name: String, f: () -> Unit) { try { f() } catch (t: Throwable) { j.put("err_$name", t.javaClass.simpleName) } }

    // ------------------------------------------------------------------------------------------------ dados fixos do aparelho
    fun device(): JSONObject {
        val j = JSONObject()
        j.put("manufacturer", Build.MANUFACTURER).put("brand", Build.BRAND).put("model", Build.MODEL).put("device", Build.DEVICE).put("product", Build.PRODUCT)
            .put("hardware", Build.HARDWARE).put("board", Build.BOARD).put("buildType", Build.TYPE).put("fingerprint", Build.FINGERPRINT)
            .put("android", Build.VERSION.RELEASE).put("sdk", Build.VERSION.SDK_INT).put("securityPatch", Build.VERSION.SECURITY_PATCH)
            .put("abis", JSONArray(Build.SUPPORTED_ABIS.toList())).put("kernel", System.getProperty("os.version") ?: "")
        if (Build.VERSION.SDK_INT >= 31) guard(j, "soc") { j.put("socManufacturer", Build.SOC_MANUFACTURER).put("socModel", Build.SOC_MODEL) }
        j.put("cores", Runtime.getRuntime().availableProcessors())
        guard(j, "coreFreq") {
            val a = JSONArray(); var i = 0
            while (true) { val f = File("/sys/devices/system/cpu/cpu$i"); if (!f.exists()) break
                a.put(JSONObject().put("cpu", i).put("maxKhz", readLong("$f/cpufreq/cpuinfo_max_freq") ?: -1).put("minKhz", readLong("$f/cpufreq/cpuinfo_min_freq") ?: -1)
                    .put("governor", readText("$f/cpufreq/scaling_governor", 64)?.trim() ?: "?")); i++ }
            j.put("coreFreqs", a)
        }
        guard(j, "cpuinfo") {
            val t = readText("/proc/cpuinfo", 32 * 1024) ?: ""
            val hw = Regex("Hardware\\s*:\\s*(.+)").find(t)?.groupValues?.get(1)
            val parts = Regex("CPU part\\s*:\\s*(\\S+)").findAll(t).map { it.groupValues[1] }.groupingBy { it }.eachCount()
            val feat = Regex("Features\\s*:\\s*(.+)").find(t)?.groupValues?.get(1)
            j.put("cpuinfoHardware", hw ?: "").put("cpuParts", JSONObject(parts as Map<*, *>)).put("cpuFeatures", feat ?: "")
        }
        guard(j, "ram") {
            val mi = ActivityManager.MemoryInfo(); am.getMemoryInfo(mi)
            j.put("ramTotalKb", mi.totalMem / 1024).put("memoryClassMb", am.memoryClass).put("largeMemoryClassMb", am.largeMemoryClass).put("lowRamDevice", am.isLowRamDevice)
            kv("/proc/meminfo")?.let { m -> m["SwapTotal"]?.let { j.put("swapTotalKb", num(it)) } }
        }
        guard(j, "app") {
            val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
            j.put("appVersion", pi.versionName).put("appVersionCode", pi.longVersionCode).put("appFirstInstall", pi.firstInstallTime).put("appLastUpdate", pi.lastUpdateTime)
            j.put("appDebuggable", (ctx.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0).put("targetSdk", ctx.applicationInfo.targetSdkVersion)
        }
        guard(j, "storage") { val s = StatFs(ctx.filesDir.absolutePath); j.put("storageTotalMb", s.totalBytes / 1048576).put("storageFreeMb", s.availableBytes / 1048576) }
        guard(j, "battCap") {
            // capacidade estimada = carga atual (µAh) / nível. Aproximada; só vale sem ser lida com a bateria quase cheia/vazia.
            val cc = bm.getLongProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER); val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            if (cc > 0 && pct in 5..95) j.put("batteryCapacityEstMah", cc / 10.0 / pct)
        }
        guard(j, "powerProfile") {   // API interna: pode ser bloqueada em algumas versões
            val pp = Class.forName("com.android.internal.os.PowerProfile").getConstructor(Context::class.java).newInstance(ctx)
            j.put("batteryCapacityDesignMah", (pp.javaClass.getMethod("getBatteryCapacity").invoke(pp) as Number).toDouble())
        }
        guard(j, "getprop") {   // propriedades do sistema relevantes (SoC, heap da VM, RAM baixa); 1 processo curto
            val keys = listOf("ro.board.platform", "ro.hardware", "ro.soc.model", "ro.soc.manufacturer", "ro.product.board", "ro.config.low_ram", "dalvik.vm.heapsize",
                "dalvik.vm.heapgrowthlimit", "ro.product.cpu.abilist", "ro.build.version.incremental", "ro.build.version.sdk", "ro.mediatek.platform", "ro.vendor.build.version.release")
            val p = ProcessBuilder("getprop").redirectErrorStream(true).start()
            val out = p.inputStream.bufferedReader().readText(); p.waitFor()
            val props = JSONObject()
            Regex("\\[([^\\]]+)\\]: \\[([^\\]]*)\\]").findAll(out).forEach { m -> if (m.groupValues[1] in keys) props.put(m.groupValues[1], m.groupValues[2]) }
            j.put("props", props)
        }
        j.put("locale", Locale.getDefault().toString()).put("timezone", java.util.TimeZone.getDefault().id)
        return j
    }

    // ------------------------------------------------------------------------------------------------ memória do sistema
    private val vmKeys = setOf("pgmajfault", "pswpin", "pswpout", "workingset_refault", "workingset_refault_anon", "workingset_refault_file", "allocstall_normal", "allocstall_movable", "pgscan_kswapd", "pgscan_direct", "oom_kill", "pgsteal_kswapd", "pgsteal_direct")
    fun memory(): JSONObject {
        val j = JSONObject()
        guard(j, "am") {
            val mi = ActivityManager.MemoryInfo(); am.getMemoryInfo(mi)
            j.put("amAvailKb", mi.availMem / 1024).put("amTotalKb", mi.totalMem / 1024).put("amThresholdKb", mi.threshold / 1024).put("lowMemory", mi.lowMemory)
        }
        guard(j, "meminfo") {
            val m = kv("/proc/meminfo") ?: throw IllegalStateException("denied")
            for (k in listOf("MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapCached", "Active", "Inactive", "Active(anon)", "Inactive(anon)", "Active(file)", "Inactive(file)",
                "SwapTotal", "SwapFree", "Dirty", "AnonPages", "Mapped", "Shmem", "Slab", "KernelStack", "PageTables"))
                m[k]?.let { j.put(k.replace("(", "_").replace(")", ""), num(it)) }
        }
        guard(j, "psi") {   // Pressure Stall Information: quase sempre bloqueado para apps; se vier, é o melhor indicador de pressão de memória
            readText("/proc/pressure/memory", 512)?.lines()?.filter { it.isNotBlank() }?.forEach { l ->
                val kind = l.substringBefore(' '); val a10 = Regex("avg10=([\\d.]+)").find(l)?.groupValues?.get(1)?.toDoubleOrNull(); val a60 = Regex("avg60=([\\d.]+)").find(l)?.groupValues?.get(1)?.toDoubleOrNull()
                if (a10 != null) j.put("psi_${kind}_avg10", a10); if (a60 != null) j.put("psi_${kind}_avg60", a60)
            }
        }
        guard(j, "vmstat") {   // contadores acumulados (o que importa é a diferença entre amostras): paginação, swap, kills por OOM
            readText("/proc/vmstat", 16 * 1024)?.lines()?.forEach { l -> val p = l.split(' '); if (p.size == 2 && p[0] in vmKeys) j.put("vm_" + p[0], p[1].toLongOrNull() ?: -1) }
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ bateria
    fun battery(): JSONObject {
        val j = JSONObject()
        guard(j, "intent") {
            val i: Intent? = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (i != null) {
                val lvl = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1); val sc = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
                j.put("pct", if (lvl < 0) -1 else lvl * 100 / sc).put("plugged", i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)).put("status", i.getIntExtra(BatteryManager.EXTRA_STATUS, 0))
                    .put("health", i.getIntExtra(BatteryManager.EXTRA_HEALTH, 0)).put("tempC", i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) / 10.0)
                    .put("voltageMv", i.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0))
            }
        }
        guard(j, "props") {
            val cur = bm.getLongProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)
            j.put("currentNowUa", cur).put("currentAvgUa", bm.getLongProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_AVERAGE))
                .put("chargeCounterUah", bm.getLongProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER)).put("energyNwh", bm.getLongProperty(BatteryManager.BATTERY_PROPERTY_ENERGY_COUNTER))
            // Potência estimada: tensão × corrente. Há aparelhos que reportam mA em vez de µA; a regra abaixo é um palpite (|valor| < 20000 => mA).
            val v = j.optInt("voltageMv", 0)
            if (v > 0 && cur != Long.MIN_VALUE && cur != 0L) {
                val ma = if (kotlin.math.abs(cur) < 20_000) kotlin.math.abs(cur).toDouble() else kotlin.math.abs(cur) / 1000.0
                j.put("powerMwEst", v * ma / 1000.0).put("currentUnitGuess", if (kotlin.math.abs(cur) < 20_000) "mA" else "uA")
            }
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ calor
    fun thermal(): JSONObject {
        val j = JSONObject()
        guard(j, "status") { j.put("status", pm.currentThermalStatus) }
        if (Build.VERSION.SDK_INT >= 30) guard(j, "headroom") {   // 1.0 = limite de aceleração (throttling); NaN = sem suporte neste aparelho
            val h10 = pm.getThermalHeadroom(10); if (!h10.isNaN()) j.put("headroom10s", h10.toDouble())
            val h30 = pm.getThermalHeadroom(30); if (!h30.isNaN()) j.put("headroom30s", h30.toDouble())
        }
        guard(j, "zones") {   // sensores do kernel: geralmente bloqueados para apps; se abrir, vem de graça
            val z = JSONObject(); var n = 0
            File("/sys/class/thermal").listFiles { f -> f.name.startsWith("thermal_zone") }?.sortedBy { it.name }?.forEach { f ->
                val t = readLong("$f/temp"); val type = readText("$f/type", 64)?.trim()
                if (t != null && type != null && n < 24) { z.put(type + "#" + f.name.removePrefix("thermal_zone"), if (t > 1000) t / 1000.0 else t.toDouble()); n++ }
            }
            if (z.length() > 0) j.put("zones", z)
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ CPU
    private var lastStat: LongArray? = null
    fun cpu(): JSONObject {
        val j = JSONObject()
        guard(j, "load") { readText("/proc/loadavg", 128)?.trim()?.split(' ')?.take(3)?.mapNotNull { it.toDoubleOrNull() }?.let { j.put("load", JSONArray(it)) } }
        guard(j, "freq") {
            val a = JSONArray(); var i = 0
            while (true) { val f = File("/sys/devices/system/cpu/cpu$i"); if (!f.exists()) break; a.put(readLong("$f/cpufreq/scaling_cur_freq") ?: -1); i++ }
            if (a.length() > 0) j.put("freqKhz", a)
        }
        guard(j, "stat") {   // /proc/stat é bloqueado em Android 8+ para a maioria dos apps; se vier, dá a CPU total do aparelho
            val line = readText("/proc/stat", 512)?.lines()?.firstOrNull { it.startsWith("cpu ") } ?: throw IllegalStateException("denied")
            val v = line.trim().split(Regex("\\s+")).drop(1).mapNotNull { it.toLongOrNull() }.toLongArray()
            val prev = lastStat; lastStat = v
            if (prev != null && v.size >= 5 && prev.size >= 5) {
                val tot = v.sum() - prev.sum(); val idle = (v[3] + v[4]) - (prev[3] + prev[4])
                if (tot > 0) j.put("systemBusyPct", (tot - idle) * 100.0 / tot)
            }
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ rede
    fun network(): JSONObject {
        val j = JSONObject()
        guard(j, "caps") {
            val n = cm.activeNetwork
            if (n == null) j.put("kind", "none") else {
                val c = cm.getNetworkCapabilities(n)
                if (c != null) {
                    j.put("kind", when { c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"; c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                        c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"; else -> "other" })
                    j.put("vpn", c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)).put("metered", !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                        .put("validated", c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
                        .put("downKbps", c.linkDownstreamBandwidthKbps).put("upKbps", c.linkUpstreamBandwidthKbps)
                    val ss = c.signalStrength; if (ss != Int.MIN_VALUE) j.put("signal", ss)
                }
            }
        }
        guard(j, "wifi") {   // RSSI e velocidade do enlace Wi-Fi (SSID/BSSID não são lidos de propósito)
            if (j.optString("kind") == "wifi") {
                @Suppress("DEPRECATION") val w = (ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager).connectionInfo
                if (w != null) j.put("wifiRssiDbm", w.rssi).put("wifiLinkMbps", w.linkSpeed).put("wifiFreqMhz", w.frequency)
            }
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ estado de energia do sistema
    fun powerState(): JSONObject {
        val j = JSONObject()
        guard(j, "interactive") { j.put("screenOn", pm.isInteractive) }
        guard(j, "doze") { j.put("dozeIdle", pm.isDeviceIdleMode) }
        guard(j, "saver") { j.put("powerSave", pm.isPowerSaveMode) }
        guard(j, "optim") { j.put("ignoringBatteryOpt", pm.isIgnoringBatteryOptimizations(ctx.packageName)) }
        guard(j, "bucket") {   // 10 ativo, 20 working set, 30 frequente, 40 raro, 45 restrito, 50 nunca: quanto mais alto, mais o Android limita o app em segundo plano
            j.put("standbyBucket", (ctx.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager).appStandbyBucket)
        }
        guard(j, "bgRestricted") { j.put("backgroundRestricted", am.isBackgroundRestricted) }
        guard(j, "ams") {   // visão do Android sobre os processos do app: importância 100 = primeiro plano, 125 = serviço em primeiro plano, 400 = em cache
            val a = JSONArray()
            am.runningAppProcesses?.forEach { p -> a.put(JSONObject().put("name", p.processName).put("pid", p.pid).put("importance", p.importance).put("lru", p.lru)) }
            j.put("amsProcs", a)
        }
        return j
    }

    // ------------------------------------------------------------------------------------------------ por que o Android matou processos do app
    private val exitNames = mapOf(0 to "UNKNOWN", 1 to "EXIT_SELF", 2 to "SIGNALED", 3 to "LOW_MEMORY", 4 to "CRASH", 5 to "CRASH_NATIVE", 6 to "ANR", 7 to "INITIALIZATION_FAILURE",
        8 to "PERMISSION_CHANGE", 9 to "EXCESSIVE_RESOURCE_USAGE", 10 to "USER_REQUESTED", 11 to "USER_STOPPED", 12 to "DEPENDENCY_DIED", 13 to "OTHER", 14 to "FREEZER",
        15 to "PACKAGE_STATE_CHANGE", 16 to "PACKAGE_UPDATED")
    /** Histórico oficial do Android (API 30+): LOW_MEMORY = o sistema matou por falta de RAM; SIGNALED = kill externo; EXCESSIVE_RESOURCE_USAGE etc. */
    fun exitReasons(max: Int = 60): JSONArray {
        val a = JSONArray()
        if (Build.VERSION.SDK_INT < 30) return a
        try {
            am.getHistoricalProcessExitReasons(null, 0, max).forEach { e ->
                a.put(JSONObject().put("t", e.timestamp).put("process", e.processName).put("pid", e.pid).put("reason", exitNames[e.reason] ?: e.reason.toString())
                    .put("status", e.status).put("importance", e.importance).put("pssKb", e.pss).put("rssKb", e.rss).put("desc", e.description ?: ""))
            }
        } catch (t: Throwable) { a.put(JSONObject().put("err", t.javaClass.simpleName)) }
        return a
    }
}
