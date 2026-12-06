package com.vagalun.functionslab.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.service.FunctionsService

class MainActivity : ComponentActivity() {
    private val app get() = application as LabApp

    private val notifPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33) notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
        setContent {
            LabTheme { Root(app, ::startNode, ::stopNode, ::askBatteryExemption) }
        }
    }

    private fun startNode() = ContextCompat.startForegroundService(this, Intent(this, FunctionsService::class.java))
    private fun stopNode() { startService(Intent(this, FunctionsService::class.java).setAction(FunctionsService.ACTION_STOP)) }
    /** Fabricantes agressivos (Xiaomi/Huawei/Samsung) matam o serviço; isto pede para ficar fora da otimização de bateria. */
    private fun askBatteryExemption() {
        runCatching { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
            .onFailure { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
    }
}

private class Tab(val label: String, val icon: ImageVector)

private val TABS by lazy {
    listOf(
        Tab("Status", Lucide.Activity), Tab("Config", Lucide.SlidersHorizontal), Tab("Clientes", Lucide.Users),
        Tab("Limits Lab", Lucide.FlaskConical), Tab("Dados", Lucide.Database),
    )
}

@Composable
private fun Root(app: LabApp, start: () -> Unit, stop: () -> Unit, battery: () -> Unit) {
    val c = Lab.colors
    // a aba escolhida sobrevive a rotação; o estado de cada aba (campos digitados, rolagem) é guardado ao trocar de aba
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val holder = rememberSaveableStateHolder()
    val snack = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val notifier = remember { Notifier(snack, scope) }
    val imeOpen = WindowInsets.ime.getBottom(LocalDensity.current) > 0

    CompositionLocalProvider(LocalNotifier provides notifier) {
        Scaffold(
            containerColor = c.bg,
            contentWindowInsets = WindowInsets(0, 0, 0, 0),
            snackbarHost = { SnackbarHost(snack, Modifier.imePadding()) },
            // com o teclado aberto a barra some: sobra espaço para digitar e ela não fica atrás do teclado
            bottomBar = { if (!imeOpen) LabBottomBar(tab) { tab = it } },
        ) { inner ->
            Box(Modifier.padding(inner).fillMaxSize().statusBarsPadding().imePadding()) {
                holder.SaveableStateProvider(tab) {
                    when (tab) {
                        0 -> StatusScreen(app, start, stop)
                        1 -> ConfigScreen(app, battery)
                        2 -> TenantsScreen(app)
                        3 -> LabScreen(app)
                        else -> DataScreen(app)
                    }
                }
            }
        }
    }
}

/** Barra inferior: 5 abas, ícone 22 dp + rótulo; a ativa em vermelho. */
@Composable
private fun LabBottomBar(selected: Int, onSelect: (Int) -> Unit) {
    val c = Lab.colors
    Column(Modifier.fillMaxWidth().background(c.card)) {
        HorizontalDivider(color = c.border)
        Row(Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 4.dp, end = 4.dp, top = 8.dp, bottom = 6.dp).selectableGroup()) {
            TABS.forEachIndexed { i, t ->
                val on = i == selected
                val tint = if (on) c.accent else c.textSecondary
                Column(
                    Modifier.weight(1f).heightIn(min = 52.dp).clip(RoundedCornerShape(12.dp))
                        .selectable(selected = on, role = Role.Tab, onClick = { onSelect(i) }),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
                ) {
                    LIcon(t.icon, 22.dp, tint)
                    Text(t.label, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold, color = tint, maxLines = 1)
                }
            }
        }
    }
}
