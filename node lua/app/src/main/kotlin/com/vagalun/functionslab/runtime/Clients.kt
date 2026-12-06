package com.vagalun.functionslab.runtime

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import com.vagalun.functionslab.db.DbService
import com.vagalun.functionslab.ipc.IDbService
import com.vagalun.functionslab.ipc.IRunner
import com.vagalun.functionslab.sandbox.SandboxService
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import java.util.concurrent.locks.ReentrantReadWriteLock
import org.json.JSONObject

/** Conexão com o processo :db (reconecta sozinha: BIND_AUTO_CREATE religa o serviço se o processo for morto). */
class DbClient(private val ctx: Context) {
    @Volatile private var svc: IDbService? = null
    private var bound = false
    private val conn = object : ServiceConnection {
        override fun onServiceConnected(n: ComponentName?, b: IBinder?) { svc = IDbService.Stub.asInterface(b) }
        override fun onServiceDisconnected(n: ComponentName?) { svc = null }
        override fun onBindingDied(n: ComponentName?) { svc = null }
    }
    @Synchronized fun bind() { if (!bound) bound = ctx.bindService(Intent(ctx, DbService::class.java), conn, Context.BIND_AUTO_CREATE) }
    @Synchronized fun unbind() { if (bound) { ctx.unbindService(conn); bound = false; svc = null } }

    /** Medição do processo :db (feita por ele mesmo). Nunca lança: erro vira {"err":...}. Não religa o :db se ele estiver morto. */
    fun procSnapshot(): JSONObject {
        val s = svc ?: return JSONObject().put("role", "db").put("err", "db service not bound/alive")
        return try { JSONObject(s.procInfo()) } catch (t: Throwable) { JSONObject().put("role", "db").put("err", "${t.javaClass.simpleName}: ${t.message}") }
    }

    fun service(timeoutMs: Long = 4000): IDbService {
        bind()
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) { svc?.let { return it }; Thread.sleep(20) }
        throw IllegalStateException("db service unavailable")
    }
}

/**
 * Um processo ISOLADO por cliente (instanceName distinto): o Lua de um cliente nunca compartilha processo com o de outro.
 * Processos ficam quentes por até idleMs; no máximo maxWarm ao mesmo tempo. kill() força um processo novo na próxima vez.
 * Usa Context.bindIsolatedService (API 29).
 */
class SandboxPool(private val ctx: Context, maxWarmInit: Int = 4, idleMsInit: Long = 30_000) {
    /** Ajustáveis em tempo de execução (aba Config): quantos processos ficam quentes e por quanto tempo ociosos. */
    @Volatile var maxWarm: Int = maxWarmInit
    @Volatile var idleMs: Long = idleMsInit
    /** Pedidos simultâneos POR SITE. 1 = serial (um processo Lua por site). N = até N processos Lua isolados do mesmo site ao mesmo tempo (RAM x N). */
    @Volatile var maxPerSite: Int = 1
    private class Entry(val tenant: String, val slot: Int, val gen: Int) {
        @Volatile var runner: IRunner? = null
        @Volatile var lastUse = System.currentTimeMillis()
        val createdAt = System.currentTimeMillis()
        @Volatile var uses = 0L
        @Volatile var bindMs = 0L
        lateinit var conn: ServiceConnection
    }

    /** Contadores acumulados desde que o pool foi criado (para medir o custo de muitos sites alternando em poucos processos quentes). */
    val coldStarts = AtomicLong(); val coldStartMsSum = AtomicLong(); val coldStartMsMax = AtomicLong()
    val evictions = AtomicLong(); val idleKills = AtomicLong(); val forcedKills = AtomicLong(); val bindFailures = AtomicLong(); val unexpectedDeaths = AtomicLong()
    /** Avisos de evento (processo isolado morreu sozinho etc.). Ligado pela telemetria. */
    @Volatile var onEvent: ((String, JSONObject) -> Unit)? = null
    private val snapExec = Executors.newCachedThreadPool { r -> Thread(r, "sandbox-procinfo").also { it.isDaemon = true } }
    private val entries = HashMap<String, Entry>()
    private val gens = HashMap<String, Int>()
    private val locks = ConcurrentHashMap<String, TenantLock>()
    private val busy = HashSet<String>()           // chaves "tenant#slot" em uso por um pedido
    private val busyMon = Object()
    private fun key(t: String, slot: Int) = "$t#$slot"

    /**
     * Trava EXCLUSIVA do cliente (deploy, apagar, backup, migração). lock() também espera os pedidos em andamento terminarem e bloqueia pedidos novos;
     * pedidos comuns entram só pelo lado "leitura", então N deles rodam juntos.
     */
    class TenantLock : ReentrantLock() {
        val rw = ReentrantReadWriteLock()
        override fun lock() { super.lock(); rw.writeLock().lock() }
        override fun unlock() { rw.writeLock().unlock(); super.unlock() }
        override fun tryLock(): Boolean { if (!super.tryLock()) return false; if (rw.writeLock().tryLock()) return true; super.unlock(); return false }
    }
    private val cbExecutor = Executors.newSingleThreadExecutor()
    private val sweeper = HandlerThread("sandbox-sweeper").also { it.start() }.let { Handler(it.looper) }
    private val sweepTask = object : Runnable { override fun run() { sweep(); sweeper.postDelayed(this, 10_000) } }
    init { sweeper.postDelayed(sweepTask, 10_000) }

    fun lockFor(tenant: String): ReentrantLock = locks.getOrPut(tenant) { TenantLock() }

    fun <T> withRunner(tenant: String, block: (IRunner) -> T): T = withRunnerSlot(tenant) { r, _ -> block(r) }

    /** Até maxPerSite pedidos do mesmo cliente ao mesmo tempo, cada um no seu processo isolado (slot). Com 1, igual ao comportamento antigo (serial). */
    fun <T> withRunnerSlot(tenant: String, block: (IRunner, Int) -> T): T {
        val lock = lockFor(tenant) as TenantLock
        lock.rw.readLock().lock()
        try {
            val slot = claimSlot(tenant)
            try {
                val e = acquire(tenant, slot)
                e.uses++
                try { return block(e.runner!!, slot) } catch (t: Throwable) { killSlot(tenant, slot, forced = true); throw t } finally { e.lastUse = System.currentTimeMillis() }
            } finally { releaseSlot(tenant, slot) }
        } finally { lock.rw.readLock().unlock() }
    }
    private fun claimSlot(tenant: String): Int = synchronized(busyMon) {
        var slot = -1
        while (slot < 0) {
            val n = maxPerSite.coerceIn(1, 16)
            for (i in 0 until n) if (busy.add(key(tenant, i))) { slot = i; break }
            if (slot < 0) busyMon.wait(500)
        }
        slot
    }
    private fun releaseSlot(tenant: String, slot: Int) { synchronized(busyMon) { busy.remove(key(tenant, slot)); busyMon.notifyAll() } }
    private fun isBusy(k: String) = synchronized(busyMon) { busy.contains(k) }

    private fun acquire(tenant: String, slot: Int): Entry {
        val k = key(tenant, slot)
        synchronized(this) { entries[k]?.takeIf { it.runner != null }?.let { return it } }
        val gen = synchronized(this) { val g = (gens[k] ?: 0) + 1; gens[k] = g; g }
        evictIfNeeded(k)
        val e = Entry(tenant, slot, gen)
        val latch = CountDownLatch(1)
        val bindT0 = System.nanoTime()
        e.conn = object : ServiceConnection {
            override fun onServiceConnected(n: ComponentName?, b: IBinder?) { e.runner = IRunner.Stub.asInterface(b); latch.countDown() }
            override fun onServiceDisconnected(n: ComponentName?) { died(e, "disconnected") }
            override fun onBindingDied(n: ComponentName?) { died(e, "binding_died") }
        }
        val name = "t" + hash(tenant) + "s" + slot + "g" + gen                      // só [A-Za-z0-9_.] é aceito como instanceName
        val ok = ctx.bindIsolatedService(Intent(ctx, SandboxService::class.java), Context.BIND_AUTO_CREATE, name, cbExecutor, e.conn)
        if (!ok) { bindFailures.incrementAndGet(); throw IllegalStateException("bindIsolatedService returned false") }
        if (!latch.await(8, TimeUnit.SECONDS)) { bindFailures.incrementAndGet(); runCatching { ctx.unbindService(e.conn) }; throw IllegalStateException("sandbox did not start") }
        e.bindMs = (System.nanoTime() - bindT0) / 1_000_000
        coldStarts.incrementAndGet(); coldStartMsSum.addAndGet(e.bindMs); coldStartMsMax.updateAndGet { maxOf(it, e.bindMs) }
        synchronized(this) { entries[k] = e }
        return e
    }

    /** Derruba TODOS os processos do cliente. */
    fun kill(tenant: String) = killWhy(tenant, forced = true)
    private fun killWhy(tenant: String, forced: Boolean) { for (k in synchronized(this) { entries.values.filter { it.tenant == tenant }.map { key(it.tenant, it.slot) } }) killKey(k, forced) }
    /** Derruba só o processo daquele slot (um timeout não mata os pedidos irmãos do mesmo site). */
    fun killSlot(tenant: String, slot: Int, forced: Boolean = true) = killKey(key(tenant, slot), forced)
    private fun killKey(k: String, forced: Boolean) {
        val e = synchronized(this) { entries.remove(k) } ?: return
        if (forced) forcedKills.incrementAndGet()
        e.runner = null
        runCatching { ctx.unbindService(e.conn) }
    }
    /** Chamado quando o SISTEMA (ou o próprio vigia) derrubou o processo isolado: ele não saiu por unbind nosso. */
    private fun died(e: Entry, how: String) {
        val wasLive = synchronized(this) { entries[key(e.tenant, e.slot)] === e }
        e.runner = null
        if (wasLive) {
            unexpectedDeaths.incrementAndGet()
            runCatching { onEvent?.invoke("sandbox_died", JSONObject().put("tenant", e.tenant).put("slot", e.slot).put("gen", e.gen).put("how", how)
                .put("ageMs", System.currentTimeMillis() - e.createdAt).put("uses", e.uses).put("idleMs", System.currentTimeMillis() - e.lastUse)) }
        }
    }

    /** Expulsa o processo ocioso mais antigo se estourou maxWarm. Nunca expulsa um em uso: se todos estão ocupados, passa do limite (RAM) em vez de matar pedido. */
    private fun evictIfNeeded(exceptKey: String) {
        val victim = synchronized(this) { if (entries.size < maxWarm) null else entries.entries.filter { it.key != exceptKey && !isBusy(it.key) }.minByOrNull { it.value.lastUse }?.key }
        victim?.let { evictions.incrementAndGet(); killKey(it, forced = false) }
    }
    private fun sweep() {
        val now = System.currentTimeMillis()
        val idle = synchronized(this) { entries.entries.filter { now - it.value.lastUse > idleMs && !isBusy(it.key) }.map { it.key } }
        idle.forEach { k -> idleKills.incrementAndGet(); killKey(k, forced = false) }
    }
    /** Sobe o processo isolado do cliente em segundo plano (após deploy): a 1ª requisição real não paga a partida a frio. */
    fun prewarm(tenant: String) { Thread { runCatching { withRunner(tenant) { it.ping() } } }.apply { isDaemon = true; start() } }
    fun warmCount(): Int = synchronized(this) { entries.size }

    /** Cada processo isolado quente se mede por Binder (com prazo de 1,5 s para não travar o coletor). NÃO atualiza lastUse: medir não mantém ninguém quente. */
    fun procSnapshots(): List<JSONObject> {
        val now = System.currentTimeMillis()
        val list = synchronized(this) { entries.values.toList() }
        val futures = list.map { e -> e to snapExec.submit<JSONObject> {
            val r = e.runner ?: return@submit JSONObject().put("role", "sandbox").put("err", "runner null")
            JSONObject(r.procInfo())
        } }
        return futures.map { (e, f) ->
            val j = try { f.get(1500, TimeUnit.MILLISECONDS) } catch (t: Throwable) { f.cancel(true); JSONObject().put("role", "sandbox").put("err", "${t.javaClass.simpleName}: ${t.message}") }
            j.put("tenant", e.tenant).put("slot", e.slot).put("gen", e.gen).put("sbAgeMs", now - e.createdAt).put("sbIdleMs", now - e.lastUse).put("uses", e.uses).put("startupMs", e.bindMs)
        }
    }
    fun statsJson(): JSONObject {
        val n = coldStarts.get()
        return JSONObject().put("warm", warmCount()).put("maxWarm", maxWarm).put("maxPerSite", maxPerSite).put("idleMsCfg", idleMs).put("coldStarts", n)
            .put("coldStartAvgMs", if (n > 0) coldStartMsSum.get() / n else 0).put("coldStartMaxMs", coldStartMsMax.get())
            .put("evictions", evictions.get()).put("idleKills", idleKills.get()).put("forcedKills", forcedKills.get())
            .put("unexpectedDeaths", unexpectedDeaths.get()).put("bindFailures", bindFailures.get())
    }
    fun shutdown() { sweeper.removeCallbacksAndMessages(null); synchronized(this) { entries.keys.toList() }.forEach { killKey(it, true) } }
    private fun hash(s: String) = MessageDigest.getInstance("SHA-1").digest(s.toByteArray()).take(6).joinToString("") { "%02x".format(it) }
}
