package com.vagalun.functionslab.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.lab.ExportStore
import com.vagalun.functionslab.lab.LimitsLab
import com.vagalun.functionslab.lab.LocalClient
import com.vagalun.functionslab.service.FunctionsService
import com.vagalun.functionslab.service.Status
import kotlinx.coroutines.delay
import java.util.Locale

private fun copy(ctx: Context, label: String, text: String) {
    (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text))
}

// ═════════════════════════════ 1. STATUS ═════════════════════════════

@Composable
fun StatusScreen(app: LabApp, start: () -> Unit, stop: () -> Unit) {
    val ctx = LocalContext.current
    val c = Lab.colors
    val notifier = LocalNotifier.current
    val st by Status.flow.collectAsState()
    var tick by remember { mutableIntStateOf(0) }
    LaunchedEffect(Unit) { while (true) { delay(2000); tick++ } }
    val running = remember(tick, st) { FunctionsService.isRunning() }
    val p = app.probe
    val h = app.handler
    val queue = h?.queueDepth() ?: 0
    val refusal = app.admission.check(queue)

    ScreenBody(Lucide.Activity, "Status") {
        // Estado do nó + iniciar/parar
        LabCard {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                LIcon(if (running) Lucide.CirclePlay else Lucide.Square, 22.dp, if (running) c.success else c.disabledText)
                Text(if (running) "Nó ativo" else "Nó parado", style = MaterialTheme.typography.titleLarge, color = c.text, modifier = Modifier.weight(1f))
            }
            StatusPill("Signaling: ${st.link}", kind = if (running && st.link.isNotBlank() && st.link != "parado") PillKind.Success else PillKind.Neutral)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                PrimaryButton("Iniciar nó", Lucide.Play, onClick = start, enabled = !running, modifier = Modifier.weight(1f))
                SecondaryButton("Parar", Lucide.Square, onClick = stop, enabled = running, modifier = Modifier.weight(1f))
            }
        }

        // Métricas
        MetricGrid(listOf(
            Metric(Lucide.CircleCheck, "${st.served}", "Servidas"),
            Metric(Lucide.CircleAlert, "${st.failed}", "Falhas"),
            Metric(Lucide.Upload, "${st.sendFailed}", "Resposta não enviada"),
            Metric(Lucide.Layers, "$queue/${app.config.maxQueue}", "Fila"),
            Metric(Lucide.Cpu, "${app.admission.cpuPct()}%", "CPU (10 s) de 1 núcleo · teto ${app.config.cpuCeilingPct}%"),
            Metric(Lucide.Layers, "${app.pool.warmCount()}", "Sandboxes quentes"),
        ))

        LabCard {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                SectionTitle(Lucide.Users, "Clientes", Modifier.weight(1f))
                Text("${app.tenants.list().size}/${app.config.maxTenants}", fontSize = 22.sp, fontWeight = FontWeight.Bold, color = c.text)
            }
        }

        // Aparelho agora
        LabCard {
            SectionTitle(Lucide.Signal, "Aparelho agora")
            KeyValue("Bateria", "${p.batteryPct()}%${if (p.charging()) " · carregando" else ""}")
            KeyValue("Temperatura", "${"%.1f".format(Locale("pt", "BR"), p.batteryTempC())} °C")
            KeyValue("Térmico", "${p.thermalStatus()}")
            KeyValue("Rede", "${p.network()}")
            if (refusal == null) StatusPill("Admissão: aceitaria pedidos agora", Modifier.align(Alignment.Start), Lucide.ShieldCheck, PillKind.Success)
            else StatusPill("Admissão: recusaria agora (${refusal.wire})", Modifier.align(Alignment.Start), Lucide.ShieldAlert, PillKind.Danger)
        }

        // Identidade do nó
        LabCard {
            SectionTitle(Lucide.Key, "Identidade do nó")
            Hint("Chave de TESTE gerada neste aparelho")
            KeyValue("nodeId", app.keys.nodeId)
            MonoBlock("pubkey: ${app.keys.pubB58}")
            SecondaryButton("Copiar pubkey", Lucide.Copy, onClick = {
                copy(ctx, "pubkey", app.keys.pubB58); notifier?.show("Pubkey copiada")
            }, modifier = Modifier.align(Alignment.Start))
        }

        // Últimos eventos
        LabCard {
            SectionTitle(Lucide.Clock, "Últimos eventos (coleta longa)")
            val recent = app.soak?.recent(12)
            MonoBlock(recent?.takeIf { it.isNotBlank() } ?: "(inicie o nó)", muted = recent.isNullOrBlank(), scrollX = true, size = 11)
        }
    }
}

// ═════════════════════════════ 2. CONFIG ═════════════════════════════

/** Um campo numérico do formulário: rascunho + faixa válida + como ler/gravar na configuração. */
private class NumSpec(
    val label: String, val draft: MutableState<String>, val range: LongRange, val current: () -> Long, val apply: (Long) -> Unit, val note: String? = null,
) {
    val valid get() = draft.value.toLongOrNull()?.let { it in range } == true
    val dirty get() = draft.value != current().toString()
}

@Composable
private fun numDraft(initial: Long): MutableState<String> = rememberSaveable { mutableStateOf(initial.toString()) }

@Composable
fun ConfigScreen(app: LabApp, batteryExemption: () -> Unit) {
    val cfg = app.config
    val c = Lab.colors
    val notifier = LocalNotifier.current

    // rascunhos: só viram configuração ao tocar em Salvar (sobrevivem a trocar de aba)
    var url by rememberSaveable { mutableStateOf(cfg.signalingUrl) }
    var gws by rememberSaveable { mutableStateOf(cfg.gatewayPubkeys.joinToString("\n")) }
    var owners by rememberSaveable { mutableStateOf(cfg.allowedOwners.joinToString("\n")) }
    var net by rememberSaveable { mutableStateOf(cfg.netPolicy) }
    var lowCharge by rememberSaveable { mutableStateOf(cfg.allowLowBatteryIfCharging) }
    var awake by rememberSaveable { mutableStateOf(cfg.keepCpuAwake) }
    var saved by rememberSaveable { mutableStateOf(false) }

    val admission = listOf(
        NumSpec("Bateria mínima (%)", numDraft(cfg.minBatteryPct.toLong()), 0L..100L, { cfg.minBatteryPct.toLong() }, { cfg.minBatteryPct = it.toInt() }),
        NumSpec("Recusar a partir do estado térmico (2 = moderado)", numDraft(cfg.refuseThermalAtLeast.toLong()), 1L..6L, { cfg.refuseThermalAtLeast.toLong() }, { cfg.refuseThermalAtLeast = it.toInt() }),
        NumSpec("Teto de CPU (% de 1 núcleo, janela 10 s)", numDraft(cfg.cpuCeilingPct.toLong()), 1L..800L, { cfg.cpuCeilingPct.toLong() }, { cfg.cpuCeilingPct = it.toInt() }),
        NumSpec("Fila máxima", numDraft(cfg.maxQueue.toLong()), 1L..1000L, { cfg.maxQueue.toLong() }, { cfg.maxQueue = it.toInt() }),
        NumSpec("Execuções simultâneas", numDraft(cfg.maxConcurrent.toLong()), 1L..16L, { cfg.maxConcurrent.toLong() }, { cfg.maxConcurrent = it.toInt() }),
        NumSpec("Máx. de clientes neste nó", numDraft(cfg.maxTenants.toLong()), 1L..100L, { cfg.maxTenants.toLong() }, { cfg.maxTenants = it.toInt() }),
    )
    val sandbox = listOf(
        NumSpec("Instruções", numDraft(cfg.maxInstr), 1L..1_000_000_000_000L, { cfg.maxInstr }, { cfg.maxInstr = it }),
        NumSpec("Memória (MB)", numDraft(cfg.maxMemMb.toLong()), 1L..128L, { cfg.maxMemMb.toLong() }, { cfg.maxMemMb = it.toInt() }),
        NumSpec("Tempo (ms)", numDraft(cfg.maxMs.toLong()), 10L..10_000L, { cfg.maxMs.toLong() }, { cfg.maxMs = it.toInt() }),
        NumSpec("Chamadas de banco por requisição", numDraft(cfg.maxDbCalls.toLong()), 1L..1000L, { cfg.maxDbCalls.toLong() }, { cfg.maxDbCalls = it.toInt() }),
        NumSpec("Cota do banco por cliente (MB)", numDraft(cfg.dbQuotaMb.toLong()), 1L..1024L, { cfg.dbQuotaMb.toLong() }, { cfg.dbQuotaMb = it.toInt() }),
        NumSpec("Sandboxes quentes ao mesmo tempo (RAM; veja a aba Dados)", numDraft(cfg.maxWarm.toLong()), 1L..64L, { cfg.maxWarm.toLong() }, { cfg.maxWarm = it.toInt(); app.pool.maxWarm = cfg.maxWarm }),
        NumSpec("Pedidos simultâneos POR SITE", numDraft(cfg.maxPerSite.toLong()), 1L..16L, { cfg.maxPerSite.toLong() }, { cfg.maxPerSite = it.toInt(); app.pool.maxPerSite = cfg.maxPerSite },
            note = "1 = serial; N = N processos Lua do mesmo site, N× a RAM. Precisa de “Execuções simultâneas” ≥ este valor e de reiniciar o nó."),
        NumSpec("Segundos ociosos até encerrar um processo Lua quente", numDraft(cfg.idleSec.toLong()), 5L..3600L, { cfg.idleSec.toLong() }, { cfg.idleSec = it.toInt(); app.pool.idleMs = cfg.idleSec * 1000L }),
        NumSpec("Orçamento de padrões (passos)", numDraft(cfg.patternBudget), 1L..100_000_000_000L, { cfg.patternBudget }, { cfg.patternBudget = it }),
    )
    val specs = admission + sandbox

    val allValid = specs.all { it.valid }
    val dirty = url.trim() != cfg.signalingUrl || gws.splitKeys() != cfg.gatewayPubkeys || owners.splitKeys() != cfg.allowedOwners ||
        net != cfg.netPolicy || lowCharge != cfg.allowLowBatteryIfCharging || awake != cfg.keepCpuAwake || specs.any { it.dirty }

    fun save() {
        if (!allValid) { notifier?.show("Corrija os campos em vermelho antes de salvar", long = true); return }
        cfg.signalingUrl = url
        cfg.gatewayPubkeys = gws.splitKeys()
        cfg.allowedOwners = owners.splitKeys()
        cfg.netPolicy = net; cfg.allowLowBatteryIfCharging = lowCharge; cfg.keepCpuAwake = awake
        specs.forEach { s -> s.apply(s.draft.value.toLong()); s.draft.value = s.current().toString() }
        saved = true
        notifier?.show("Configuração salva")
    }
    fun discard() {
        url = cfg.signalingUrl; gws = cfg.gatewayPubkeys.joinToString("\n"); owners = cfg.allowedOwners.joinToString("\n")
        net = cfg.netPolicy; lowCharge = cfg.allowLowBatteryIfCharging; awake = cfg.keepCpuAwake
        specs.forEach { it.draft.value = it.current().toString() }
    }

    Box(Modifier.fillMaxSize()) {
        ScreenBody(Lucide.SlidersHorizontal, "Config", bottomExtra = if (dirty) 72.dp else 0.dp) {
            LabCard {
                SectionTitle(Lucide.Globe, "Rede e confiança")
                LabField("URL do signaling (wss://…)", url, { url = it; saved = false }, keyboardType = KeyboardType.Uri, mono = true)
                LabField("Gateways autorizados (pubkey base58, um por linha)", gws, { gws = it; saved = false }, singleLine = false, minLines = 3, mono = true)
                LabField("Donos de site autorizados (pubkey base58)", owners, { owners = it; saved = false }, singleLine = false, minLines = 3, mono = true)
                Text("Rede permitida", style = MaterialTheme.typography.labelMedium, color = c.textSecondary)
                SegmentedPills(listOf("any" to "Qualquer", "wifi" to "Só Wi-Fi", "unmetered" to "Sem franquia"), net) { net = it; saved = false }
            }

            LabCard {
                SectionTitle(Lucide.ShieldCheck, "Tetos de admissão")
                Hint("Recusa o pedido com o código de erro")
                NumberField(admission[0].label, admission[0].draft, admission[0].range)
                SwitchRow("Aceitar bateria baixa se estiver carregando", lowCharge, { lowCharge = it; saved = false })
                admission.drop(1).forEach { NumberField(it.label, it.draft, it.range, it.note) }
            }

            LabCard {
                SectionTitle(Lucide.Layers, "Limites da sandbox Lua")
                sandbox.forEach { NumberField(it.label, it.draft, it.range, it.note) }
            }

            LabCard {
                SwitchRow("Manter a CPU acordada (WakeLock; gasta bateria)", awake, { awake = it; saved = false })
                SecondaryButton("Pedir isenção da otimização de bateria", Lucide.Zap, onClick = batteryExemption, modifier = Modifier.fillMaxWidth())
                PrimaryButton("Salvar", Lucide.Save, onClick = ::save, enabled = dirty, modifier = Modifier.fillMaxWidth())
                if (saved && !dirty) Hint("Salvo. Limites e rede valem na próxima requisição; WakeLock e fila/concorrência, ao reiniciar o nó.")
            }
        }

        // barra fixa: aparece quando há alterações não salvas, para não precisar rolar até o fim
        AnimatedVisibility(dirty, Modifier.align(Alignment.BottomCenter)) {
            Row(
                Modifier.fillMaxWidth().padding(12.dp).clip(RoundedCornerShape(20.dp)).background(c.card)
                    .border(1.dp, c.border, RoundedCornerShape(20.dp)).padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(if (allValid) "Alterações não salvas" else "Há campos inválidos", style = MaterialTheme.typography.labelLarge, color = if (allValid) c.text else c.accent, modifier = Modifier.weight(1f))
                TextButton(onClick = ::discard, modifier = Modifier.heightIn(min = 46.dp)) { Text("Descartar", color = c.textSecondary, fontWeight = FontWeight.SemiBold) }
                PrimaryButton("Salvar", Lucide.Save, onClick = ::save, enabled = allValid)
            }
        }
    }
}

private fun String.splitKeys() = split('\n', ',', ' ').map { it.trim() }.filter { it.isNotEmpty() }

// ═════════════════════════════ 3. CLIENTES ═════════════════════════════

@Composable
fun TenantsScreen(app: LabApp) {
    val ctx = LocalContext.current
    val c = Lab.colors
    val notifier = LocalNotifier.current
    var refresh by remember { mutableIntStateOf(0) }
    var msg by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var pendingExport by remember { mutableStateOf<String?>(null) }
    var pendingRestore by remember { mutableStateOf<String?>(null) }
    var askPass by remember { mutableStateOf<(CharArray?) -> Unit>({}) }
    var showPass by remember { mutableStateOf(false) }
    var passTitle by remember { mutableStateOf("") }
    var passHint by remember { mutableStateOf("") }
    var toDelete by remember { mutableStateOf<String?>(null) }

    fun bg(label: String, work: () -> String) {
        busy = true; msg = "$label…"
        Thread {
            val r = try { work() } catch (e: Throwable) { "ERRO: ${e.message}" }
            msg = r; busy = false; refresh++
            notifier?.show(r.lineSequence().firstOrNull().orEmpty().take(90), long = r.startsWith("ERRO"))
        }.start()
    }
    fun pass(title: String, hint: String, then: (CharArray?) -> Unit) { passTitle = title; passHint = hint; askPass = then; showPass = true }

    val createDoc = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val t = pendingExport; val p = passHolder; pendingExport = null
        if (uri != null && t != null) bg("Exportando $t") {
            ctx.contentResolver.openOutputStream(uri)!!.use { app.backups.export(t, it, p) }; "Backup de $t salvo (${if (p == null) "SEM cifra" else "cifrado"})."
        }
    }
    val openDoc = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val t = pendingRestore; val p = passHolder; pendingRestore = null
        if (uri != null && t != null) bg("Restaurando $t") {
            val err = ctx.contentResolver.openInputStream(uri)!!.use { app.backups.import(t, it, p) }
            if (err.isEmpty()) "Restaurado: $t" else "Restauração recusada (banco atual mantido): $err"
        }
    }

    if (showPass) PassDialog(passTitle, passHint, onDismiss = { showPass = false }) { pw -> showPass = false; askPass(pw) }
    toDelete?.let { id ->
        ConfirmDialog(
            title = "Apagar cliente?", icon = Lucide.Trash2, confirmText = "Apagar",
            text = "Apaga o banco e o código de “$id” deste nó. Isso não pode ser desfeito (faça um backup antes, se precisar).",
            onDismiss = { toDelete = null },
            onConfirm = {
                toDelete = null
                bg("Apagando $id") {
                    val l = app.pool.lockFor(id); l.lock(); try { app.db.service().closeTenant(id); app.pool.kill(id); app.tenants.delete(id) } finally { l.unlock() }; "Apagado: $id"
                }
            },
        )
    }

    val list = remember(refresh) { app.tenants.list() }
    ScreenBody(Lucide.Users, "Clientes") {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            PrimaryButton("Criar exemplo local", Lucide.Plus, enabled = !busy, modifier = Modifier.weight(1f), onClick = {
                bg("Criando exemplo") {
                    val cl = LocalClient(app); val d = cl.deploy("exemplo", LocalClient.SAMPLE)
                    if (!d.header.optBoolean("ok")) "Deploy recusado: ${d.header.optString("code")} ${d.header.optString("err")}"
                    else { val r = cl.invoke("exemplo", path = "/ola"); "Exemplo criado. Resposta: ${String(r.body)}  (cpu ${r.header.optLong("cpuMs")}ms, instr ${r.header.optLong("instr")}, db R/W ${r.header.optLong("dbReads")}/${r.header.optLong("dbWrites")})" }
                }
            })
            SecondaryButton("Atualizar", Lucide.RefreshCw, enabled = !busy, modifier = Modifier.weight(1f), onClick = { refresh++ })
        }

        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth().clip(CircleShape), color = c.primary, trackColor = c.primarySoft)
        if (msg.isNotEmpty() && !busy) {
            LabCard {
                Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Resultado", style = MaterialTheme.typography.labelMedium, color = c.textSecondary)
                        MonoBlock(msg, size = 12)
                    }
                    IconButton(onClick = { msg = "" }) { LIcon(Lucide.X, 18.dp, c.textSecondary) }
                }
            }
        }

        Text("Clientes neste nó · ${list.size}/${app.config.maxTenants}", style = MaterialTheme.typography.bodySmall, color = c.textSecondary)

        if (list.isEmpty()) {
            LabCard {
                EmptyState(Lucide.Inbox, "Nenhum cliente ainda", "Use o exemplo local ou publique um pacote assinado pelo gateway/CLI (tools/invoke-cli.js).")
            }
        }
        list.forEach { m ->
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(c.tile).border(1.dp, if (c.dark) c.border else Color.Transparent, RoundedCornerShape(16.dp)).padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SelectionContainer {
                    Text(m.tenantId, fontSize = 16.sp, fontWeight = FontWeight.Bold, color = c.text)
                }
                Hint("versão ${m.version} · época ${m.leaseEpoch} · dono ${m.owner.take(8)}…")
                val size = remember(refresh, msg) { runCatching { app.db.service(1500).sizeBytes(m.tenantId, app.config.dbQuotaMb * 1024L * 1024L) }.getOrDefault(-1) }
                Hint("banco: ${if (size < 0) "?" else "${size / 1024} KB"} / ${app.config.dbQuotaMb} MB")
                // 2×2: sem rolagem horizontal escondendo botões
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SecondaryButton("Backup", Lucide.Archive, compact = true, enabled = !busy, modifier = Modifier.weight(1f), onClick = {
                        pass("Senha do backup", "Deixe vazio para NÃO cifrar: o arquivo conterá os dados do cliente em claro.") { pw ->
                            passHolder = pw?.takeIf { it.isNotEmpty() }; pendingExport = m.tenantId; createDoc.launch("${m.tenantId}-${System.currentTimeMillis() / 1000}.vlbak") }
                    })
                    SecondaryButton("Restaurar", Lucide.RotateCcw, compact = true, enabled = !busy, modifier = Modifier.weight(1f), onClick = {
                        pass("Senha do backup", "Deixe vazio se o backup não foi cifrado.") { pw ->
                            passHolder = pw?.takeIf { it.isNotEmpty() }; pendingRestore = m.tenantId; openDoc.launch(arrayOf("*/*")) }
                    })
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SecondaryButton("Testar", Lucide.Play, compact = true, enabled = !busy, modifier = Modifier.weight(1f), onClick = {
                        bg("Invocando ${m.tenantId}") {
                            val r = LocalClient(app).invoke(m.tenantId, path = "/teste")
                            "ok=${r.header.optBoolean("ok")} status=${r.header.optInt("status")} code=${r.header.optString("code")} err=${r.header.optString("err")} corpo=${String(r.body).take(200)}"
                        }
                    })
                    SecondaryButton("Apagar", Lucide.Trash2, compact = true, enabled = !busy, modifier = Modifier.weight(1f), onClick = { toDelete = m.tenantId })
                }
            }
        }
        Hint("O backup usa a API de backup online do SQLite (consistente mesmo com o banco em uso). Sem senha, o arquivo contém os dados do cliente em claro.")
    }
}
private var passHolder: CharArray? = null

@Composable
private fun PassDialog(title: String, hint: String, onDismiss: () -> Unit, onOk: (CharArray?) -> Unit) {
    val c = Lab.colors
    var t by remember { mutableStateOf("") }
    var show by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss, containerColor = c.card, shape = RoundedCornerShape(20.dp),
        title = { Text(title, style = MaterialTheme.typography.titleMedium, color = c.text) },
        text = {
            LabField("Senha", t, { t = it }, supporting = hint,
                visualTransformation = if (show) VisualTransformation.None else PasswordVisualTransformation(), keyboardType = KeyboardType.Password,
                trailing = { IconButton(onClick = { show = !show }) { LIcon(if (show) Lucide.EyeOff else Lucide.Eye, 18.dp, c.textSecondary) } })
        },
        confirmButton = { TextButton(onClick = { onOk(t.toCharArray()) }, modifier = Modifier.heightIn(min = 46.dp)) { Text("OK", color = c.onSoft, fontWeight = FontWeight.Bold) } },
        dismissButton = { TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 46.dp)) { Text("Cancelar", color = c.textSecondary, fontWeight = FontWeight.SemiBold) } },
    )
}

// ═════════════════════════════ 4. LIMITS LAB ═════════════════════════════

@Composable
fun LabScreen(app: LabApp) {
    val ctx = LocalContext.current
    val c = Lab.colors
    val notifier = LocalNotifier.current
    var running by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf("") }
    var report by remember { mutableStateOf(labLastReport) }
    var savedInfo by remember { mutableStateOf(labLastSaved) }

    ScreenBody(Lucide.FlaskConical, "Limits Lab") {
        LabCard {
            Hint("Roda ~35 testes pelo caminho real (assinatura → admissão → Binder → Lua isolado → SQLite). Pode consumir CPU e esquentar o aparelho; apaga os clientes ’lab-*’ ao final.")
            PrimaryButton(if (running) "Rodando…" else "Rodar testes", Lucide.FlaskConical, enabled = !running, modifier = Modifier.fillMaxWidth(), onClick = {
                running = true; progress = "iniciando…"
                Thread {
                    val r = try {
                        val rep = LimitsLab(app, app.soak) { progress = it }.runAll(); val txt = rep.text()
                        // salva SEMPRE o JSON completo (memória de cada processo em cada teste) em Download/VagalunLab, sem depender de você tocar em Exportar
                        val sv = try { app.telemetry.saveLabRun(rep.toJson(), txt) } catch (e: Throwable) { ExportStore.Saved(null, "", "", "${e.javaClass.simpleName}: ${e.message}") }
                        labLastSaved = sv; savedInfo = sv
                        "$txt\n--- DADOS SALVOS ---\nJSON completo desta rodada: ${sv.describe()}\n"
                    } catch (e: Throwable) { "FALHA GERAL: ${e.javaClass.simpleName}: ${e.message}\n${e.stackTraceToString().take(1500)}" }
                    labLastReport = r; report = r; running = false; progress = "concluído"
                    notifier?.show(if (r.startsWith("FALHA GERAL")) "O Limits Lab falhou — veja o relatório" else "Testes concluídos", long = r.startsWith("FALHA GERAL"))
                }.start()
            })
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                SecondaryButton("Copiar", Lucide.Copy, enabled = report.isNotEmpty(), modifier = Modifier.weight(1f), compact = true, onClick = {
                    copy(ctx, "relatório", report); notifier?.show("Relatório copiado")
                })
                SecondaryButton("Exportar", Lucide.Upload, enabled = report.isNotEmpty(), modifier = Modifier.weight(1f), compact = true, onClick = {
                    ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, report).putExtra(Intent.EXTRA_SUBJECT, "Vagalun Functions Lab — relatório"), "Exportar relatório"))
                })
                SecondaryButton("JSON", Lucide.Download, enabled = savedInfo?.uri != null, modifier = Modifier.weight(1f), compact = true, onClick = {
                    savedInfo?.let { s -> ExportStore.shareIntent(s)?.let { ctx.startActivity(it) } }
                })
            }
            if (running || progress.isNotEmpty()) {
                Hint(progress)
                if (running) LinearProgressIndicator(Modifier.fillMaxWidth().clip(CircleShape), color = c.primary, trackColor = c.primarySoft)
            }
            savedInfo?.let { Hint("Salvo em: ${it.describe()}") }
        }

        LabCard {
            SectionTitle(Lucide.FileText, "Relatório")
            MonoBlock(report.ifEmpty { "(sem relatório ainda)" }, muted = report.isEmpty(), scrollX = true, minHeight = 300.dp, size = 11)
        }
    }
}
private var labLastReport: String = ""
private var labLastSaved: ExportStore.Saved? = null
