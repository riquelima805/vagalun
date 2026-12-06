package com.vagalun.functionslab

import android.app.Application
import com.vagalun.functionslab.admission.AdmissionController
import com.vagalun.functionslab.admission.AdmissionSettings
import com.vagalun.functionslab.admission.AndroidProbe
import com.vagalun.functionslab.admission.CachedProbe
import com.vagalun.functionslab.admission.OverridableProbe
import com.vagalun.functionslab.backup.BackupManager
import com.vagalun.functionslab.config.LabConfig
import com.vagalun.functionslab.crypto.NodeKeys
import com.vagalun.functionslab.handler.FunctionsRequestHandler
import com.vagalun.functionslab.handler.TrustStore
import com.vagalun.functionslab.runtime.DbClient
import com.vagalun.functionslab.runtime.FunctionsEngine
import com.vagalun.functionslab.runtime.SandboxPool
import com.vagalun.functionslab.runtime.TenantStore

/** Contêiner de dependências (sem framework de DI: é um app de teste). Roda só no processo principal. */
class LabApp : Application() {
    lateinit var config: LabConfig
    lateinit var keys: NodeKeys
    lateinit var tenants: TenantStore
    lateinit var db: DbClient
    lateinit var pool: SandboxPool
    lateinit var engine: FunctionsEngine
    lateinit var probe: OverridableProbe
    lateinit var admission: AdmissionController
    lateinit var trust: TrustStore
    lateinit var backups: BackupManager
    lateinit var telemetry: com.vagalun.functionslab.lab.Telemetry
    @Volatile var handler: FunctionsRequestHandler? = null
    @Volatile var soak: com.vagalun.functionslab.lab.SoakMonitor? = null
    private val lock = Any()

    override fun onCreate() {
        super.onCreate()
        // O processo :db e o isolado também instanciam a Application: não montar nada neles.
        if (!isMainProcess()) return
        config = LabConfig(this); keys = NodeKeys(this); tenants = TenantStore(this); db = DbClient(this); pool = SandboxPool(this, config.maxWarm, config.idleSec * 1000L).also { it.maxPerSite = config.maxPerSite }
        engine = FunctionsEngine(config, tenants, db, pool)
        probe = OverridableProbe(CachedProbe(AndroidProbe(this)))
        admission = AdmissionController({ settingsNow() }, { probe })
        trust = TrustStore(config)
        backups = BackupManager(config, tenants, db, pool)
        telemetry = com.vagalun.functionslab.lab.Telemetry(this)
    }

    private val trimNames = mapOf(5 to "RUNNING_MODERATE", 10 to "RUNNING_LOW", 15 to "RUNNING_CRITICAL", 20 to "UI_HIDDEN", 40 to "BACKGROUND", 60 to "MODERATE", 80 to "COMPLETE")
    /** O Android avisa cada processo quando o SISTEMA está com pouca memória. Principal grava no eventos.jsonl; :db no events-db.jsonl; o isolado não pode gravar. */
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        val d = org.json.JSONObject().put("level", level).put("name", trimNames[level] ?: level.toString())
        if (isMainProcess()) telemetry.event("trim_memory", d) else if (Application.getProcessName() == "$packageName:db") com.vagalun.functionslab.lab.Telemetry.fileEvent(this, "trim_memory", d)
    }
    override fun onLowMemory() {
        super.onLowMemory()
        if (isMainProcess()) telemetry.event("low_memory") else if (Application.getProcessName() == "$packageName:db") com.vagalun.functionslab.lab.Telemetry.fileEvent(this, "low_memory")
    }

    fun settingsNow() = AdmissionSettings(config.minBatteryPct, config.allowLowBatteryIfCharging, config.refuseThermalAtLeast,
        config.cpuCeilingPct, config.maxQueue, config.netPolicy)

    /** Cria o handler (e seu pool de threads) de acordo com a config atual; recriado ao iniciar o serviço. */
    fun newHandler(): FunctionsRequestHandler = synchronized(lock) {
        handler?.shutdown()
        FunctionsRequestHandler(config, trust, engine, admission, tenants, db, keys, backups, recorder = telemetry).also { handler = it }
    }

    private fun isMainProcess(): Boolean = Application.getProcessName() == packageName
}
