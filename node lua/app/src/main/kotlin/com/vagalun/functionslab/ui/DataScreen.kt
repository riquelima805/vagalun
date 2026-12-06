package com.vagalun.functionslab.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.lab.ExportStore
import com.vagalun.functionslab.service.FunctionsService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private fun mb(kb: Long) = if (kb < 0) "-" else String.format(Locale.US, "%.1f MB", kb / 1024.0)
private fun yn(b: Boolean) = if (b) "sim" else "não"

/** Medição ao vivo, já estruturada para a tela: tabela de processos + pares chave/valor. Roda fora da thread da UI. */
private class Live(val procRows: List<List<String>>, val kv: List<Pair<String, String>>)

private val PROC_HEADERS = listOf("processo", "pid", "RSS", "pico", "PSS", "CPU%", "thr")

private fun liveData(app: LabApp): Live {
    val t = app.telemetry
    val procs: JSONArray = t.procs(false, "ui")
    val rows = ArrayList<List<String>>()
    var rss = 0L; var pss = 0L
    for (i in 0 until procs.length()) {
        val p = procs.getJSONObject(i); val role = p.optString("role")
        val name = when (role) { "main" -> "nó principal"; "db" -> ":db (SQLite)"; "sandbox" -> "lua " + p.optString("tenant") + " g" + p.optInt("gen"); else -> role }.take(24)
        if (p.has("err") && !p.has("rssKb")) { rows += listOf(name, "", "erro: " + p.optString("err").take(40), "", "", "", ""); continue }
        rss += p.optLong("rssKb", 0); pss += p.optLong("pssKb", 0)
        rows += listOf(
            name, p.optInt("pid").toString(), mb(p.optLong("rssKb", -1)), mb(p.optLong("rssPeakKb", -1)), mb(p.optLong("pssKb", -1)),
            if (p.has("cpuPct")) String.format(Locale.US, "%.1f", p.optDouble("cpuPct")) else "-", p.optInt("threads", 0).toString(),
        )
    }
    val kv = ArrayList<Pair<String, String>>()
    kv += "SOMA dos processos" to "RSS ${mb(rss)} · PSS ${mb(pss)}"

    val m = t.sys.memory()
    val avail = if (m.has("MemAvailable")) m.optLong("MemAvailable") else m.optLong("amAvailKb", -1)
    val total = if (m.has("MemTotal")) m.optLong("MemTotal") else m.optLong("amTotalKb", -1)
    kv += "RAM livre p/ apps" to "${mb(avail)} de ${mb(total)}"
    kv += "Memória baixa" to "${if (m.optBoolean("lowMemory")) "SIM" else "não"} · limiar do Android ${mb(m.optLong("amThresholdKb", -1))}"
    if (m.has("SwapTotal")) kv += "Swap" to "${mb(m.optLong("SwapTotal") - m.optLong("SwapFree"))} de ${mb(m.optLong("SwapTotal"))}"
    if (m.has("psi_some_avg10")) kv += "Pressão de memória (PSI)" to "some=${m.optDouble("psi_some_avg10")} · full=${m.optDouble("psi_full_avg10", 0.0)}"

    val b = t.sys.battery(); val th = t.sys.thermal(); val nw = t.sys.network(); val pw = t.sys.powerState()
    kv += "Bateria" to "${b.optInt("pct", -1)}%${if (b.optInt("plugged", 0) != 0) " (na tomada)" else ""} · ${String.format(Locale.US, "%.1f", b.optDouble("tempC", 0.0))} °C · térmico ${th.optInt("status", -1)}"
    if (th.has("headroom10s")) kv += "Folga térmica" to "${String.format(Locale.US, "%.2f", th.optDouble("headroom10s"))} (1.0 = limite)"
    if (b.has("currentNowUa")) {
        kv += "Corrente" to "${b.optLong("currentNowUa")} (${b.optString("currentUnitGuess", "?")} estimado)"
        kv += "Potência" to "≈ ${if (b.has("powerMwEst")) String.format(Locale.US, "%.0f mW", b.optDouble("powerMwEst")) else "?"} (sinal/unidade variam por fabricante)"
    }
    kv += "Rede" to "${nw.optString("kind", "?")}${if (nw.has("validated") && !nw.optBoolean("validated")) " (SEM internet validada)" else ""} · ${if (nw.optBoolean("metered")) "medida" else "sem franquia"} · ↓${nw.optLong("downKbps") / 1000} ↑${nw.optLong("upKbps") / 1000} Mbps (estimativa do Android)"
    kv += "Tela / Doze / economia" to "${if (pw.optBoolean("screenOn", true)) "ligada" else "apagada"} · ${yn(pw.optBoolean("dozeIdle"))} · ${yn(pw.optBoolean("powerSave"))}"
    kv += "Isento da otimização" to yn(pw.optBoolean("ignoringBatteryOpt"))
    kv += "Standby bucket" to "${pw.optInt("standbyBucket", -1)} (10 ativo … 40 raro)"
    kv += "Restrito em 2º plano" to yn(pw.optBoolean("backgroundRestricted"))

    val p = app.pool.statsJson()
    kv += "Pool Lua" to "${p.optInt("warm")}/${p.optInt("maxWarm")} quentes · ${p.optLong("coldStarts")} partidas a frio (média ${p.optLong("coldStartAvgMs")} ms, máx ${p.optLong("coldStartMaxMs")} ms)"
    kv += "Expulsos / ociosos / mortes inesperadas" to "${p.optLong("evictions")} / ${p.optLong("idleKills")} / ${p.optLong("unexpectedDeaths")}"
    return Live(rows, kv)
}

private class Stats(val samples: String, val space: String, val running: Boolean, val lastAt: String?, val lastPath: String)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DataScreen(app: LabApp) {
    val ctx = LocalContext.current
    val c = Lab.colors
    val notifier = LocalNotifier.current
    var live by remember { mutableStateOf<Live?>(null) }
    var busy by remember { mutableStateOf(false) }
    var saved by remember { mutableStateOf<ExportStore.Saved?>(null) }
    var confirmClear by remember { mutableStateOf(false) }
    var stats by remember { mutableStateOf<Stats?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    var liveError by remember { mutableStateOf<String?>(null) }
    val t = app.telemetry

    LaunchedEffect(Unit) {
        while (true) {
            withContext(Dispatchers.IO) {
                try { live = liveData(app); liveError = null } catch (e: Throwable) { liveError = "erro ao medir: ${e.javaClass.simpleName}: ${e.message}" }
            }
            delay(3000)
        }
    }
    LaunchedEffect(refresh) {
        stats = withContext(Dispatchers.IO) {
            val f = SimpleDateFormat("dd/MM HH:mm:ss", Locale.US)
            Stats(
                samples = t.sampleCount().toString(), space = mb(t.sizeBytes() / 1024), running = FunctionsService.isRunning(),
                lastAt = if (t.lastSavedAt > 0) f.format(Date(t.lastSavedAt)) else null, lastPath = "${t.lastSaved}",
            )
        }
    }

    fun bg(label: String, work: () -> ExportStore.Saved?) {
        busy = true
        Thread {
            val r = try { work() } catch (e: Throwable) { ExportStore.Saved(null, "", "", "${e.javaClass.simpleName}: ${e.message}") }
            if (r != null) {
                saved = r.takeIf { it.ok }
                notifier?.show(if (r.ok) "Salvo em: ${r.path}" else "ERRO ao salvar: ${r.error}", long = !r.ok)
            } else notifier?.show("$label: feito")
            busy = false; refresh++
        }.start()
    }

    if (confirmClear) {
        ConfirmDialog(
            title = "Apagar dados coletados?", icon = Lucide.Trash2, confirmText = "Apagar",
            text = "Remove as amostras guardadas no app. Os arquivos já salvos em Download/VagalunLab ficam.",
            onDismiss = { confirmClear = false },
            onConfirm = { confirmClear = false; t.clearAll(); notifier?.show("Dados coletados apagados"); refresh++ },
        )
    }

    ScreenBody(Lucide.Database, "Dados") {
        // Ações de exportação
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            PrimaryButton("Exportar TUDO (.json)", Lucide.Download, enabled = !busy, onClick = { bg("Exportando tudo") { t.exportToDownloads(true) } })
            SecondaryButton("Resumo (leve)", Lucide.FileText, enabled = !busy, onClick = { bg("Exportando resumo") { t.exportToDownloads(false) } })
            SecondaryButton("Compartilhar último", Lucide.Upload, enabled = saved?.uri != null, onClick = { saved?.let { s -> ExportStore.shareIntent(s)?.let { ctx.startActivity(it) } } })
            SecondaryButton("Gravar amostra agora", Lucide.Plus, enabled = !busy, onClick = { bg("Gravando amostra") { t.recordNow(); null } })
        }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth(), color = c.primary, trackColor = c.primarySoft)

        MetricGrid(listOf(
            Metric(Lucide.Database, stats?.samples ?: "…", "amostras gravadas"),
            Metric(Lucide.Archive, stats?.space ?: "…", "espaço usado no app"),
        ))

        // Coleta
        LabCard {
            SectionTitle(Lucide.Save, "Coleta")
            val s = stats
            KeyValue("Coleta contínua", if (s?.running == true) "ligada (o nó está ativo)" else "desligada")
            if (s?.running != true) Hint("Inicie o nó, ou use “Gravar amostra agora”.")
            KeyValue("Último salvamento", s?.lastAt ?: "nada salvo ainda nesta sessão")
            if (s?.lastAt != null) MonoBlock(s.lastPath, scrollX = true)
            Hint("Resumo automático: a cada ${app.config.checkpointMin} min e ao parar o nó, sobrescrevendo o arquivo …-checkpoint.json em Download/VagalunLab. Cada rodada do Limits Lab também é salva sozinha (JSON + texto).")
        }

        // Intervalo da coleta
        LabCard {
            SectionTitle(Lucide.Timer, "Intervalo da coleta")
            NumField("Segundos entre amostras (sem tráfego)", app.config.telIdleSec.toLong(), 2L..3600L) { app.config.telIdleSec = it.toInt() }
            NumField("Segundos entre amostras (com tráfego nos últimos 60 s)", app.config.telActiveSec.toLong(), 2L..3600L) { app.config.telActiveSec = it.toInt() }
            NumField("Resumo automático a cada (minutos, 0 = nunca)", app.config.checkpointMin.toLong(), 0L..10_000L) { app.config.checkpointMin = it.toInt() }
            Hint("Vale na próxima amostra. Intervalos curtos dão mais detalhe e enchem o arquivo mais rápido (o app guarda ~32 MB e descarta o mais antigo).")
            SecondaryButton("Apagar dados coletados", Lucide.Trash2, enabled = !busy, onClick = { confirmClear = true }, modifier = Modifier.fillMaxWidth())
        }

        // Dados do aparelho e dos processos
        LabCard {
            SectionTitle(Lucide.Cpu, "Dados do aparelho e dos processos")
            val l = live
            if (l == null) Hint(liveError ?: "medindo…")
            else {
                DataTable(PROC_HEADERS, l.procRows, listOf(150.dp, 56.dp, 86.dp, 86.dp, 86.dp, 56.dp, 44.dp))
                Hint("RSS conta páginas compartilhadas em cada processo; PSS divide o compartilhado e é a melhor soma.")
                l.kv.forEach { (k, v) -> KeyValue(k, v) }
                liveError?.let { Hint(it) }
            }
        }

        // Salvar / enviar
        LabCard {
            SectionTitle(Lucide.Download, "Salvar / enviar")
            Hint("Tudo é gravado em Download/VagalunLab (aparece no app Arquivos e por USB). Um único .json por exportação, com memória de cada processo a cada amostra, RAM do sistema, bateria/corrente, calor, CPU, rede, Doze, eventos (Android avisando falta de memória, processo morto, queda de rede) e latência dos pedidos.")
        }
    }
}
