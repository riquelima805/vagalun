package com.vagalun.functionslab

import com.vagalun.functionslab.admission.*
import com.vagalun.functionslab.protocol.ErrorCode
import org.junit.Assert.*
import org.junit.Test

class AdmissionTest {
    private class Fake(var batt: Int = 80, var chg: Boolean = false, var therm: Int = 0, var net: NetKind = NetKind.WIFI, var unm: Boolean = true) : DeviceProbe {
        override fun batteryPct() = batt; override fun charging() = chg; override fun thermalStatus() = therm
        override fun batteryTempC() = 30f; override fun network() = net; override fun unmetered() = unm
    }
    private var now = 1_000_000L
    private fun ctl(p: Fake, s: AdmissionSettings = AdmissionSettings(20, true, 2, 60, 8, "any")) = AdmissionController({ s }, { p }, { now })

    @Test fun admits_in_normal_conditions() { assertNull(ctl(Fake()).check(0)) }
    @Test fun refuses_low_battery_unless_charging() {
        assertEquals(ErrorCode.LOW_BATTERY, ctl(Fake(batt = 10)).check(0))
        assertNull(ctl(Fake(batt = 10, chg = true)).check(0))
        assertEquals(ErrorCode.LOW_BATTERY, ctl(Fake(batt = 10, chg = true), AdmissionSettings(20, false, 2, 60, 8, "any")).check(0))
        assertNull(ctl(Fake(batt = 20)).check(0))
    }
    @Test fun refuses_thermal_moderate_or_worse() {
        assertNull(ctl(Fake(therm = 1)).check(0))
        assertEquals(ErrorCode.THERMAL, ctl(Fake(therm = 2)).check(0))
        assertEquals(ErrorCode.THERMAL, ctl(Fake(therm = 4)).check(0))
    }
    @Test fun refuses_when_queue_full() { val c = ctl(Fake()); assertNull(c.check(7)); assertEquals(ErrorCode.BUSY, c.check(8)) }
    @Test fun network_policy() {
        val wifiOnly = AdmissionSettings(20, true, 2, 60, 8, "wifi"); val unmetered = AdmissionSettings(20, true, 2, 60, 8, "unmetered")
        assertNull(ctl(Fake(), wifiOnly).check(0))
        assertEquals(ErrorCode.NETWORK, ctl(Fake(net = NetKind.CELLULAR, unm = false), wifiOnly).check(0))
        assertEquals(ErrorCode.NETWORK, ctl(Fake(net = NetKind.NONE), wifiOnly).check(0))
        assertEquals(ErrorCode.NETWORK, ctl(Fake(unm = false), unmetered).check(0))
        assertNull(ctl(Fake(net = NetKind.CELLULAR, unm = true), unmetered).check(0))
    }
    @Test fun cpu_ceiling_uses_sliding_window() {
        val c = ctl(Fake())                         // teto 60% de 1 núcleo = 6000 ms de CPU em 10 s
        assertEquals(0, c.cpuPct()); c.recordCpu(5000); assertEquals(50, c.cpuPct()); assertNull(c.check(0))
        c.recordCpu(1500); assertEquals(65, c.cpuPct()); assertEquals(ErrorCode.BUSY, c.check(0))
        now += 11_000; assertEquals(0, c.cpuPct()); assertNull(c.check(0))      // janela expirou
    }
    @Test fun order_network_then_battery_then_thermal_then_queue() {
        val s = AdmissionSettings(20, true, 2, 60, 1, "wifi"); val p = Fake(batt = 5, therm = 3, net = NetKind.CELLULAR)
        assertEquals(ErrorCode.NETWORK, ctl(p, s).check(5)); p.net = NetKind.WIFI
        assertEquals(ErrorCode.LOW_BATTERY, ctl(p, s).check(5)); p.batt = 90
        assertEquals(ErrorCode.THERMAL, ctl(p, s).check(5)); p.therm = 0
        assertEquals(ErrorCode.BUSY, ctl(p, s).check(5))
    }

    @Test fun cached_probe_reads_once_within_ttl_then_refreshes() {
        class Counting : DeviceProbe {
            var reads = 0; var batt = 80
            override fun batteryPct(): Int { reads++; return batt }
            override fun charging() = false; override fun thermalStatus() = 0
            override fun batteryTempC() = 30f; override fun network() = NetKind.WIFI; override fun unmetered() = true
        }
        var t = 0L
        val real = Counting(); val c = CachedProbe(real, 2_000L) { t }
        assertEquals(80, c.batteryPct()); assertEquals(80, c.batteryPct()); assertEquals(1, real.reads)
        real.batt = 10; t += 1_000_000_000L          // 1 s: ainda dentro do TTL
        assertEquals(80, c.batteryPct()); assertEquals(1, real.reads)
        t += 1_500_000_000L                          // 2,5 s: expirou
        assertEquals(10, c.batteryPct()); assertEquals(2, real.reads)
        real.batt = 55; c.invalidate(); assertEquals(55, c.batteryPct())
    }
    @Test fun overridable_probe_beats_cache_immediately() {
        val real = Fake(batt = 80); val o = OverridableProbe(CachedProbe(real, 60_000L))
        assertEquals(80, o.batteryPct()); o.battery = 5; assertEquals(5, o.batteryPct()); o.clear(); assertEquals(80, o.batteryPct())
    }
}
