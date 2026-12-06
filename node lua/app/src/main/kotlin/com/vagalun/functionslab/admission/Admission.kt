package com.vagalun.functionslab.admission

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.PowerManager
import com.vagalun.functionslab.protocol.ErrorCode

enum class NetKind { WIFI, CELLULAR, OTHER, NONE }

/** Leituras do aparelho. Interface para poder simular bateria baixa/calor nos testes e no Limits Lab. */
interface DeviceProbe {
    fun batteryPct(): Int
    fun charging(): Boolean
    /** PowerManager.THERMAL_STATUS_*: 0 none, 1 light, 2 moderate, 3 severe, 4 critical, 5 emergency, 6 shutdown. */
    fun thermalStatus(): Int
    fun batteryTempC(): Float
    fun network(): NetKind
    fun unmetered(): Boolean
}

data class AdmissionSettings(
    val minBatteryPct: Int, val allowLowIfCharging: Boolean, val refuseThermalAtLeast: Int,
    val cpuCeilingPct: Int, val maxQueue: Int, val netPolicy: String
)

class AdmissionController(
    private val settings: () -> AdmissionSettings,
    private val probe: () -> DeviceProbe,
    private val clock: () -> Long = { System.currentTimeMillis() }
) {
    private val window = ArrayDeque<Pair<Long, Long>>()   // (instante, cpuMs)
    private val WINDOW_MS = 10_000L

    /** Ordem: rede, bateria, calor, fila, CPU. null = admitido. */
    fun check(queueDepth: Int): ErrorCode? {
        val s = settings(); val p = probe()
        val net = p.network()
        when (s.netPolicy) {
            "wifi" -> if (net != NetKind.WIFI) return ErrorCode.NETWORK
            "unmetered" -> if (!p.unmetered()) return ErrorCode.NETWORK
        }
        if (p.batteryPct() < s.minBatteryPct && !(s.allowLowIfCharging && p.charging())) return ErrorCode.LOW_BATTERY
        if (p.thermalStatus() >= s.refuseThermalAtLeast) return ErrorCode.THERMAL
        if (queueDepth >= s.maxQueue) return ErrorCode.BUSY
        if (cpuPct() >= s.cpuCeilingPct) return ErrorCode.BUSY
        return null
    }

    /** CPU média das invocações na janela de 10 s, em % de UM núcleo (cpuMs vem da sandbox). */
    @Synchronized fun cpuPct(): Int {
        val now = clock(); trim(now)
        return (window.sumOf { it.second } * 100 / WINDOW_MS).toInt()
    }
    @Synchronized fun recordCpu(cpuMs: Long) { val now = clock(); window.addLast(now to cpuMs); trim(now) }
    private fun trim(now: Long) { while (window.isNotEmpty() && now - window.first().first > WINDOW_MS) window.removeFirst() }
}

class AndroidProbe(private val ctx: Context) : DeviceProbe {
    private fun batt(): Intent? = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    override fun batteryPct(): Int {
        val i = batt() ?: return 100
        val lvl = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1); val sc = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        return if (lvl < 0) 100 else lvl * 100 / sc
    }
    override fun charging(): Boolean = (batt()?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
    override fun batteryTempC(): Float = (batt()?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0) / 10f
    override fun thermalStatus(): Int = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus
    private fun caps(): NetworkCapabilities? {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        return cm.getNetworkCapabilities(cm.activeNetwork ?: return null)
    }
    override fun network(): NetKind {
        val c = caps() ?: return NetKind.NONE
        return when {
            c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> NetKind.WIFI
            c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> NetKind.CELLULAR
            else -> NetKind.OTHER
        }
    }
    override fun unmetered(): Boolean = caps()?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ?: false
}

/**
 * PERF (0.6): cada pedido lia bateria (registerReceiver), PowerManager e ConnectivityManager. Aqui as leituras ficam em cache por [ttlMs]
 * (bateria/calor/rede mudam em segundos ou minutos). O Limits Lab não é afetado: OverridableProbe fica POR CIMA deste cache.
 * Custo: uma mudança real (ex.: desplugar o carregador) pode demorar até [ttlMs] para valer na admissão.
 */
class CachedProbe(private val real: DeviceProbe, private val ttlMs: Long = 2_000L,
                  private val nowNs: () -> Long = { System.nanoTime() }) : DeviceProbe {
    private class Snap(val at: Long, val pct: Int, val charging: Boolean, val thermal: Int, val temp: Float, val net: NetKind, val unmetered: Boolean)
    @Volatile private var snap: Snap? = null
    private fun cur(): Snap {
        val now = nowNs(); val s = snap
        if (s != null && (now - s.at) / 1_000_000 < ttlMs) return s
        val n = Snap(now, real.batteryPct(), real.charging(), real.thermalStatus(), real.batteryTempC(), real.network(), real.unmetered())
        snap = n; return n
    }
    fun invalidate() { snap = null }
    override fun batteryPct() = cur().pct
    override fun charging() = cur().charging
    override fun thermalStatus() = cur().thermal
    override fun batteryTempC() = cur().temp
    override fun network() = cur().net
    override fun unmetered() = cur().unmetered
}

/** Sobrepõe leituras reais (usado pelo Limits Lab para simular bateria baixa / calor). null = usa o valor real. */
class OverridableProbe(private val real: DeviceProbe) : DeviceProbe {
    @Volatile var battery: Int? = null
    @Volatile var charging: Boolean? = null
    @Volatile var thermal: Int? = null
    @Volatile var net: NetKind? = null
    fun clear() { battery = null; charging = null; thermal = null; net = null }
    override fun batteryPct() = battery ?: real.batteryPct()
    override fun charging() = charging ?: real.charging()
    override fun thermalStatus() = thermal ?: real.thermalStatus()
    override fun batteryTempC() = real.batteryTempC()
    override fun network() = net ?: real.network()
    override fun unmetered() = if (net != null) net == NetKind.WIFI else real.unmetered()
}
