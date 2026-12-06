package com.vagalun.functionslab.lab

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import com.vagalun.functionslab.LabApp
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Coleta longa para o que não dá para automatizar em minutos: tela apagada por horas (Doze), troca Wi-Fi -> 4G,
 * app morto pelo fabricante. A cada 60 s grava uma amostra; eventos de rede entram na hora.
 * "Morto pelo fabricante" é detectado assim: se ao iniciar existir um heartbeat sem marca de parada limpa, o processo foi morto.
 * Amostras com intervalo bem maior que 60 s indicam CPU suspensa (Doze) com o nó ainda vivo.
 */
class SoakMonitor(private val app: LabApp) {
    private val dir = File(app.filesDir, "soak").also { it.mkdirs() }
    private val log = File(dir, "events.log")
    private val hb = File(dir, "heartbeat")
    private val fmt = SimpleDateFormat("MM-dd HH:mm:ss", Locale.US)
    @Volatile private var thread: Thread? = null
    private var cb: ConnectivityManager.NetworkCallback? = null
    private val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private fun line(s: String) { synchronized(this) { log.appendText("${fmt.format(Date())} $s\n"); if (log.length() > 512 * 1024) log.writeText(log.readLines().takeLast(2000).joinToString("\n") + "\n") } }

    fun start() {
        if (thread != null) return
        if (hb.exists()) {
            val txt = hb.readText().trim().split(' ')
            if (txt.size >= 2 && txt[1] != "clean") line("PROCESSO_MORTO_ANTES: último heartbeat há ${(System.currentTimeMillis() - txt[0].toLong()) / 1000}s sem parada limpa (fabricante/sistema matou o app?)")
        }
        line("INICIO nó")
        cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) { line("REDE disponível ${kind(n)}") }
            override fun onLost(n: Network) { line("REDE perdida ${kind(n)}") }
        }.also { cm.registerDefaultNetworkCallback(it) }
        thread = Thread {
            var lastTick = System.currentTimeMillis()
            while (!Thread.currentThread().isInterrupted) {
                try { Thread.sleep(60_000) } catch (_: InterruptedException) { break }
                val now = System.currentTimeMillis(); val gap = (now - lastTick) / 1000; lastTick = now
                val p = app.probe
                line("AMOSTRA gap=${gap}s bat=${p.batteryPct()}% carregando=${p.charging()} temp=${String.format(Locale.US, "%.1f", p.batteryTempC())}C thermal=${p.thermalStatus()} " +
                    "rede=${p.network()} fila=${app.handler?.queueDepth() ?: 0} servidas=${app.handler?.stats()?.first ?: 0} recusadas=${app.handler?.stats()?.second ?: 0} sandboxes=${app.pool.warmCount()}")
                hb.writeText("$now run")
            }
        }.also { it.isDaemon = true; it.start() }
        hb.writeText("${System.currentTimeMillis()} run")
    }

    fun stop() {
        thread?.interrupt(); thread = null
        cb?.let { runCatching { cm.unregisterNetworkCallback(it) } }; cb = null
        hb.writeText("${System.currentTimeMillis()} clean"); line("PARADA limpa")
    }

    private fun kind(n: Network): String {
        val c = cm.getNetworkCapabilities(n) ?: return "?"
        return when { c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"; c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "celular"; else -> "outra" }
    }

    /** Resumo textual para o relatório. */
    fun summary(): String {
        if (!log.exists()) return "Sem dados ainda. Inicie o nó, deixe a tela apagada por horas, troque de Wi-Fi para 4G e volte aqui."
        val lines = log.readLines()
        val samples = lines.filter { "AMOSTRA" in it }
        val gaps = samples.mapNotNull { Regex("gap=(\\d+)s").find(it)?.groupValues?.get(1)?.toLong() }
        val bats = samples.mapNotNull { Regex("bat=(\\d+)%").find(it)?.groupValues?.get(1)?.toInt() }
        val temps = samples.mapNotNull { Regex("temp=([\\d.]+)C").find(it)?.groupValues?.get(1)?.toFloat() }
        val net = lines.filter { "REDE" in it }; val dead = lines.filter { "PROCESSO_MORTO" in it }
        val sb = StringBuilder()
        sb.appendLine("[MANUAL] amostras: ${samples.size}; bateria ${bats.firstOrNull() ?: "?"}% -> ${bats.lastOrNull() ?: "?"}%; temp máx ${temps.maxOrNull() ?: "?"}C")
        sb.appendLine("[MANUAL] Doze: amostras com gap > 120s = ${gaps.count { it > 120 }} (maior gap ${gaps.maxOrNull() ?: 0}s). Gaps grandes = CPU suspensa; o nó só responde quando acorda.")
        sb.appendLine("[MANUAL] Troca de rede: ${net.size} eventos. ${net.takeLast(6).joinToString(" | ")}")
        sb.appendLine("[MANUAL] App morto pelo fabricante: ${dead.size} ocorrência(s). ${dead.takeLast(3).joinToString(" | ")}")
        return sb.toString()
    }
    fun recent(n: Int = 40): String = if (log.exists()) log.readLines().takeLast(n).joinToString("\n") else "(vazio)"
}
