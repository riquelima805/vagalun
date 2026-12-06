package com.vagalun.functionslab.config

import android.content.Context

/** Configuração do dono do aparelho (tetos, rede permitida, chaves confiáveis). Guardada em SharedPreferences privado. */
class LabConfig(ctx: Context) {
    private val sp = ctx.applicationContext.getSharedPreferences("lab_config", Context.MODE_PRIVATE)

    private fun s(k: String, d: String) = sp.getString(k, d) ?: d
    private fun l(k: String, d: Long) = sp.getLong(k, d)
    private fun i(k: String, d: Int) = sp.getInt(k, d)
    private fun b(k: String, d: Boolean) = sp.getBoolean(k, d)
    private fun list(k: String) = s(k, "").split(',', '\n', ' ').map { it.trim() }.filter { it.isNotEmpty() }

    var signalingUrl: String get() = s("signalingUrl", ""); set(v) = sp.edit().putString("signalingUrl", v.trim()).apply()
    /** pubkeys Ed25519 (base58) dos gateways autorizados a mandar invoke. */
    var gatewayPubkeys: List<String> get() = list("gateways"); set(v) = sp.edit().putString("gateways", v.joinToString(",")).apply()
    /** pubkeys (base58) dos donos de site autorizados a publicar código neste nó (gente de confiança). */
    var allowedOwners: List<String> get() = list("owners"); set(v) = sp.edit().putString("owners", v.joinToString(",")).apply()

    // --- limites da sandbox (configuráveis) ---
    var maxInstr: Long get() = l("maxInstr", 5_000_000); set(v) = sp.edit().putLong("maxInstr", v).apply()
    var maxMemMb: Int get() = i("maxMemMb", 16); set(v) = sp.edit().putInt("maxMemMb", v).apply()
    var maxMs: Int get() = i("maxMs", 500); set(v) = sp.edit().putInt("maxMs", v).apply()
    var maxDbCalls: Int get() = i("maxDbCalls", 100); set(v) = sp.edit().putInt("maxDbCalls", v).apply()
    var dbQuotaMb: Int get() = i("dbQuotaMb", 32); set(v) = sp.edit().putInt("dbQuotaMb", v).apply()
    var patternBudget: Long get() = l("patternBudget", 3_000_000); set(v) = sp.edit().putLong("patternBudget", v).apply()
    val maxReqBytes: Int = 256 * 1024
    val maxRespBytes: Int = 1024 * 1024
    var maxTenants: Int get() = i("maxTenants", 8); set(v) = sp.edit().putInt("maxTenants", v).apply()
    /** processos isolados (Lua) mantidos quentes ao mesmo tempo, e segundos ociosos até serem encerrados */
    var maxWarm: Int get() = i("maxWarm", 4); set(v) = sp.edit().putInt("maxWarm", v).apply()
    /** pedidos simultâneos por site (1 = serial). Cada um usa um processo Lua isolado próprio. */
    var maxPerSite: Int get() = i("maxPerSite", 1); set(v) = sp.edit().putInt("maxPerSite", v).apply()
    var idleSec: Int get() = i("idleSec", 120); set(v) = sp.edit().putInt("idleSec", v).apply()

    // --- admissão de carga ---
    var minBatteryPct: Int get() = i("minBattery", 20); set(v) = sp.edit().putInt("minBattery", v).apply()
    var allowLowBatteryIfCharging: Boolean get() = b("lowIfCharging", true); set(v) = sp.edit().putBoolean("lowIfCharging", v).apply()
    /** recusa quando o estado térmico (PowerManager) for >= este valor. 2 = MODERATE. */
    var refuseThermalAtLeast: Int get() = i("thermal", 2); set(v) = sp.edit().putInt("thermal", v).apply()
    var cpuCeilingPct: Int get() = i("cpuCeil", 60); set(v) = sp.edit().putInt("cpuCeil", v).apply()
    var maxQueue: Int get() = i("maxQueue", 32); set(v) = sp.edit().putInt("maxQueue", v).apply()
    var maxConcurrent: Int get() = i("maxConc", 3); set(v) = sp.edit().putInt("maxConc", v).apply()
    /** "any" | "wifi" | "unmetered" */
    var netPolicy: String get() = s("netPolicy", "any"); set(v) = sp.edit().putString("netPolicy", v).apply()
    var keepCpuAwake: Boolean get() = b("keepAwake", false); set(v) = sp.edit().putBoolean("keepAwake", v).apply()
    var tsSkewSec: Int get() = i("skew", 120); set(v) = sp.edit().putInt("skew", v).apply()

    // --- telemetria (caixa-preta) ---
    /** segundos entre amostras com o nó parado de pedidos / com tráfego nos últimos 60 s */
    var telIdleSec: Int get() = i("telIdle", 60); set(v) = sp.edit().putInt("telIdle", v).apply()
    var telActiveSec: Int get() = i("telActive", 15); set(v) = sp.edit().putInt("telActive", v).apply()
    /** a cada quantos minutos grava o resumo automático em Download/VagalunLab (0 = nunca) */
    var checkpointMin: Int get() = i("checkpointMin", 180); set(v) = sp.edit().putInt("checkpointMin", v).apply()
}
