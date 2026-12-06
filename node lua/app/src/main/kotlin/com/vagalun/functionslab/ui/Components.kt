package com.vagalun.functionslab.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

// ───────────── feedback (snackbar) ─────────────

/** Mostra mensagens curtas (snackbar) de qualquer tela. Seguro para chamar de threads de fundo. */
class Notifier(private val host: SnackbarHostState, private val scope: CoroutineScope) {
    fun show(msg: String, long: Boolean = false) {
        scope.launch {
            host.currentSnackbarData?.dismiss()
            host.showSnackbar(msg, withDismissAction = long, duration = if (long) SnackbarDuration.Long else SnackbarDuration.Short)
        }
    }
}
val LocalNotifier = staticCompositionLocalOf<Notifier?> { null }

// ───────────── estrutura ─────────────

/** Corpo padrão de cada aba: rola na vertical, título com chip de ícone (sem cabeçalho de marca). */
@Composable
fun ScreenBody(icon: ImageVector, title: String, bottomExtra: Dp = 0.dp, content: @Composable ColumnScope.() -> Unit) {
    val c = Lab.colors
    Column(
        Modifier.fillMaxSize().background(c.bg).verticalScroll(rememberScrollState())
            .padding(start = 16.dp, end = 16.dp, top = 24.dp, bottom = 16.dp + bottomExtra),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(Modifier.semantics { heading() }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            IconChip(icon, size = 44.dp, iconSize = 24.dp, radius = 14.dp)
            Text(title, style = MaterialTheme.typography.headlineMedium, color = c.text)
        }
        content()
    }
}

@Composable
fun LabCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val c = Lab.colors
    val shape = RoundedCornerShape(20.dp)
    Column(
        modifier.fillMaxWidth().clip(shape).background(c.card).border(1.dp, c.border, shape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp), content = content,
    )
}

@Composable
fun LIcon(icon: ImageVector, size: Dp = 17.dp, tint: Color = LocalContentColor.current, modifier: Modifier = Modifier) {
    Icon(icon, contentDescription = null, modifier = modifier.size(size), tint = tint)
}

@Composable
fun IconChip(icon: ImageVector, size: Dp = 36.dp, iconSize: Dp = 18.dp, radius: Dp = 12.dp) {
    val c = Lab.colors
    Box(Modifier.size(size).clip(RoundedCornerShape(radius)).background(c.primarySoft), contentAlignment = Alignment.Center) {
        LIcon(icon, iconSize, c.accent)
    }
}

/** Título de seção: chip de ícone + texto 16/700. */
@Composable
fun SectionTitle(icon: ImageVector, title: String, modifier: Modifier = Modifier, trailing: (@Composable () -> Unit)? = null) {
    val c = Lab.colors
    Row(modifier.fillMaxWidth().semantics { heading() }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        IconChip(icon)
        Text(title, style = MaterialTheme.typography.titleMedium, color = c.text, modifier = Modifier.weight(1f))
        trailing?.invoke()
    }
}

@Composable
fun Hint(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = Lab.colors.textSecondary, modifier = modifier)
}

// ───────────── botões ─────────────

@Composable
fun PrimaryButton(text: String, icon: ImageVector?, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, compact: Boolean = false) {
    val c = Lab.colors
    Button(
        onClick = onClick, enabled = enabled, shape = CircleShape,
        modifier = modifier.heightIn(min = 46.dp),
        colors = ButtonDefaults.buttonColors(containerColor = c.primary, contentColor = c.onPrimary, disabledContainerColor = c.neutralPill, disabledContentColor = c.disabledText),
        contentPadding = PaddingValues(horizontal = if (compact) 14.dp else 18.dp),
    ) { ButtonContent(text, icon, compact) }
}

@Composable
fun SecondaryButton(text: String, icon: ImageVector?, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, compact: Boolean = false) {
    val c = Lab.colors
    OutlinedButton(
        onClick = onClick, enabled = enabled, shape = CircleShape,
        modifier = modifier.heightIn(min = 46.dp),
        border = BorderStroke(1.5.dp, if (enabled) c.primary else c.fieldBorder),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = c.card, contentColor = c.onSoft, disabledContainerColor = c.card, disabledContentColor = c.disabledText),
        contentPadding = PaddingValues(horizontal = if (compact) 14.dp else 18.dp),
    ) { ButtonContent(text, icon, compact) }
}

@Composable
private fun RowScope.ButtonContent(text: String, icon: ImageVector?, compact: Boolean) {
    if (icon != null) { LIcon(icon, 17.dp); Spacer(Modifier.width(8.dp)) }
    Text(text, style = MaterialTheme.typography.labelLarge, fontSize = if (compact) 13.sp else 14.sp, maxLines = 2, textAlign = TextAlign.Center)
}

// ───────────── campos ─────────────

/** Campo com label ACIMA (12/600), borda 1,5 dp, raio 14, altura mínima 46. Toda a caixa é tocável. */
@Composable
fun LabField(
    label: String, value: String, onValueChange: (String) -> Unit, modifier: Modifier = Modifier,
    mono: Boolean = false, singleLine: Boolean = true, minLines: Int = 1,
    keyboardType: KeyboardType = KeyboardType.Text, error: String? = null, supporting: String? = null,
    visualTransformation: VisualTransformation = VisualTransformation.None, trailing: (@Composable () -> Unit)? = null,
) {
    val c = Lab.colors
    val focus = LocalFocusManager.current
    val fr = remember { FocusRequester() }
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(14.dp)
    val borderColor = when { error != null -> c.accent; focused -> c.primary; else -> c.fieldBorder }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = MaterialTheme.typography.labelMedium, color = c.textSecondary)
        Row(
            Modifier.fillMaxWidth().heightIn(min = 46.dp).clip(shape).background(c.card).border(1.5.dp, borderColor, shape)
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { fr.requestFocus() }
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BasicTextField(
                value = value, onValueChange = onValueChange,
                modifier = Modifier.weight(1f).focusRequester(fr).onFocusChanged { focused = it.isFocused }.semantics { contentDescription = label },
                textStyle = MaterialTheme.typography.bodyLarge.copy(
                    color = c.text,
                    fontFamily = if (mono) FontFamily.Monospace else MaterialTheme.typography.bodyLarge.fontFamily,
                    fontSize = if (mono) 13.sp else 15.sp,
                    fontWeight = FontWeight.Medium,
                ),
                cursorBrush = SolidColor(c.primary),
                singleLine = singleLine, minLines = if (singleLine) 1 else minLines, maxLines = if (singleLine) 1 else 8,
                visualTransformation = visualTransformation,
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.None, autoCorrect = false, keyboardType = keyboardType,
                    imeAction = if (singleLine) ImeAction.Done else ImeAction.Default,
                ),
                keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }),
            )
            trailing?.invoke()
        }
        if (error != null) Text(error, style = MaterialTheme.typography.bodySmall, color = c.accent)
        else if (supporting != null) Text(supporting, style = MaterialTheme.typography.bodySmall, color = c.textSecondary)
    }
}

/** Campo numérico que aplica na hora (usado onde não há botão Salvar, como a coleta). Valores fora da faixa são ajustados ao aplicar. */
@Composable
internal fun NumField(label: String, value: Long, range: LongRange = 0L..Long.MAX_VALUE, supporting: String? = null, onChange: (Long) -> Unit) {
    // sem chave em `value`: recomposições (ex.: a coleta ao vivo) não podem sobrescrever o que a pessoa está digitando
    var t by remember { mutableStateOf(value.toString()) }
    val n = t.toLongOrNull()
    LabField(
        label, t, { s -> t = s.filter { it.isDigit() }.take(15); t.toLongOrNull()?.let { v -> if (v in range) onChange(v) } },
        keyboardType = KeyboardType.Number,
        error = if (n == null || n !in range) "Use um valor entre ${range.first} e ${range.last}" else null,
        supporting = supporting,
    )
}

/** Campo numérico de formulário com rascunho (só vai para a configuração ao Salvar). */
@Composable
fun NumberField(label: String, draft: MutableState<String>, range: LongRange, supporting: String? = null) {
    val n = draft.value.toLongOrNull()
    LabField(
        label, draft.value, { s -> draft.value = s.filter { it.isDigit() }.take(15) },
        keyboardType = KeyboardType.Number,
        error = if (n == null || n !in range) "Use um valor entre ${range.first} e ${range.last}" else null,
        supporting = supporting,
    )
}

// ───────────── controles ─────────────

@Composable
fun SwitchRow(text: String, checked: Boolean, onChange: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    val c = Lab.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 46.dp).toggleable(value = checked, role = Role.Switch, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(text, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium), color = c.text, modifier = Modifier.weight(1f))
        Switch(
            checked = checked, onCheckedChange = null,
            colors = SwitchDefaults.colors(
                checkedThumbColor = Color.White, checkedTrackColor = c.primary, checkedBorderColor = c.primary,
                uncheckedThumbColor = Color.White, uncheckedTrackColor = c.fieldBorder, uncheckedBorderColor = c.fieldBorder,
            ),
        )
    }
}

/** Segmentado em pílulas (uma escolha). */
@Composable
fun SegmentedPills(options: List<Pair<String, String>>, selected: String, onSelect: (String) -> Unit) {
    val c = Lab.colors
    Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        options.forEach { (key, label) ->
            val on = key == selected
            Box(
                Modifier.weight(1f).heightIn(min = 46.dp).clip(CircleShape)
                    .background(if (on) c.primarySoft else c.card)
                    .border(1.5.dp, if (on) c.primary else c.fieldBorder, CircleShape)
                    .selectable(selected = on, role = Role.RadioButton, onClick = { onSelect(key) })
                    .padding(horizontal = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = if (on) c.onSoft else c.text, textAlign = TextAlign.Center, maxLines = 1)
            }
        }
    }
}

// ───────────── exibição ─────────────

enum class PillKind { Neutral, Success, Danger }

@Composable
fun StatusPill(text: String, modifier: Modifier = Modifier, icon: ImageVector? = null, kind: PillKind = PillKind.Neutral) {
    val c = Lab.colors
    val (bg, fg) = when (kind) {
        PillKind.Neutral -> c.neutralPill to c.onNeutralPill
        PillKind.Success -> c.successBg to c.success
        PillKind.Danger -> c.primarySoft to c.onSoft
    }
    Row(
        modifier.clip(CircleShape).background(bg).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (icon != null) LIcon(icon, 16.dp, fg)
        Text(text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = fg)
    }
}

@Composable
fun KeyValue(label: String, value: String, modifier: Modifier = Modifier) {
    val c = Lab.colors
    Column(modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().padding(vertical = 9.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(label, style = MaterialTheme.typography.bodyMedium, color = c.textSecondary)
            Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold), color = c.text, textAlign = TextAlign.End, modifier = Modifier.weight(1f))
        }
        HorizontalDivider(color = c.divider)
    }
}

/** Bloco monoespaçado. scrollX = true para texto largo (relatórios) em vez de quebrar linha. */
@Composable
fun MonoBlock(text: String, modifier: Modifier = Modifier, muted: Boolean = false, scrollX: Boolean = false, minHeight: Dp = 0.dp, size: Int = 12) {
    val c = Lab.colors
    SelectionContainer {
        Box(modifier.fillMaxWidth().heightIn(min = minHeight).clip(RoundedCornerShape(12.dp)).background(c.tile).padding(horizontal = 12.dp, vertical = 10.dp)) {
            Text(
                text, fontFamily = FontFamily.Monospace, fontSize = size.sp, fontWeight = FontWeight.Medium, lineHeight = (size + 5).sp,
                color = if (muted) c.textSecondary else c.text,
                modifier = if (scrollX) Modifier.horizontalScroll(rememberScrollState()) else Modifier,
            )
        }
    }
}

@Composable
private fun MetricTile(icon: ImageVector, value: String, label: String, modifier: Modifier = Modifier) {
    val c = Lab.colors
    Column(
        modifier.clip(RoundedCornerShape(16.dp)).background(c.tile).border(1.dp, if (c.dark) c.border else Color.Transparent, RoundedCornerShape(16.dp)).padding(12.dp)
            .semantics(mergeDescendants = true) { },
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        LIcon(icon, 20.dp, c.accent)
        Text(value, fontSize = 22.sp, fontWeight = FontWeight.Bold, color = c.text)
        Text(label, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = c.textSecondary)
    }
}

class Metric(val icon: ImageVector, val value: String, val label: String)

/** Grade de 2 colunas com tiles de mesma altura por linha. */
@Composable
fun MetricGrid(items: List<Metric>) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        items.chunked(2).forEach { row ->
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                row.forEach { m -> MetricTile(m.icon, m.value, m.label, Modifier.weight(1f).fillMaxHeight()) }
                if (row.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

/** Tabela com rolagem horizontal. A primeira coluna é texto; as demais alinham à esquerda como no handoff. */
@Composable
fun DataTable(headers: List<String>, rows: List<List<String>>, widths: List<Dp>) {
    val c = Lab.colors
    Column(Modifier.horizontalScroll(rememberScrollState())) {
        Row {
            headers.forEachIndexed { i, h -> Text(h, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = c.textSecondary, modifier = Modifier.width(widths[i]).padding(vertical = 6.dp), maxLines = 1) }
        }
        rows.forEach { r ->
            HorizontalDivider(color = c.divider)
            Row {
                r.forEachIndexed { i, cell -> Text(cell, fontSize = 12.sp, color = c.text, modifier = Modifier.width(widths[i]).padding(vertical = 9.dp), maxLines = 1) }
            }
        }
    }
}

@Composable
fun EmptyState(icon: ImageVector, title: String, text: String) {
    val c = Lab.colors
    Column(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        IconChip(icon, size = 44.dp, iconSize = 22.dp, radius = 14.dp)
        Text(title, style = MaterialTheme.typography.titleMedium, color = c.text)
        Text(text, style = MaterialTheme.typography.bodySmall, color = c.textSecondary, textAlign = TextAlign.Center)
    }
}

// ───────────── diálogos ─────────────

@Composable
fun ConfirmDialog(title: String, text: String, confirmText: String, icon: ImageVector? = null, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    val c = Lab.colors
    val iconSlot: (@Composable () -> Unit)? = if (icon != null) { { LIcon(icon, 24.dp, c.accent) } } else null
    AlertDialog(
        onDismissRequest = onDismiss, containerColor = c.card, shape = RoundedCornerShape(20.dp),
        icon = iconSlot,
        title = { Text(title, style = MaterialTheme.typography.titleMedium, color = c.text) },
        text = { Text(text, style = MaterialTheme.typography.bodyMedium, color = c.textSecondary) },
        confirmButton = { TextButton(onClick = onConfirm, modifier = Modifier.heightIn(min = 46.dp)) { Text(confirmText, color = c.onSoft, fontWeight = FontWeight.Bold) } },
        dismissButton = { TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 46.dp)) { Text("Cancelar", color = c.textSecondary, fontWeight = FontWeight.SemiBold) } },
    )
}
