package com.vagalun.functionslab.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.vagalun.functionslab.R

/** Tokens do handoff de UI (SPEC.md). O modo escuro não estava desenhado: foi derivado dos mesmos tokens. */
@Immutable
class LabColors(
    val bg: Color, val card: Color, val border: Color, val divider: Color,
    val text: Color, val textSecondary: Color,
    /** fundo dos botões primários e do switch ligado */
    val primary: Color, val onPrimary: Color,
    /** vermelho para ícones/texto sobre card (no escuro é mais claro, para manter contraste) */
    val accent: Color,
    val primarySoft: Color, val onSoft: Color,
    val successBg: Color, val success: Color,
    val neutralPill: Color, val onNeutralPill: Color,
    val fieldBorder: Color, val disabledText: Color, val tile: Color,
    val dark: Boolean,
)

private val LightColors = LabColors(
    bg = Color(0xFFF6F6F8), card = Color(0xFFFFFFFF), border = Color(0xFFECECEF), divider = Color(0xFFF0F0F3),
    text = Color(0xFF14141A), textSecondary = Color(0xFF5F6068),
    primary = Color(0xFFE11D1D), onPrimary = Color.White, accent = Color(0xFFE11D1D),
    primarySoft = Color(0xFFFDECEC), onSoft = Color(0xFFC81414),
    successBg = Color(0xFFE7F6EC), success = Color(0xFF15803D),
    neutralPill = Color(0xFFEEEEF1), onNeutralPill = Color(0xFF3A3A42),
    fieldBorder = Color(0xFFD9D9DE), disabledText = Color(0xFF6B6B73), tile = Color(0xFFF6F6F8),
    dark = false,
)

private val DarkColors = LabColors(
    bg = Color(0xFF0F0F13), card = Color(0xFF1A1A20), border = Color(0xFF2A2A31), divider = Color(0xFF26262D),
    text = Color(0xFFF2F2F5), textSecondary = Color(0xFFA6A7B0),
    primary = Color(0xFFE11D1D), onPrimary = Color.White, accent = Color(0xFFF87171),
    primarySoft = Color(0xFF3A1618), onSoft = Color(0xFFFF9B9B),
    successBg = Color(0xFF12301D), success = Color(0xFF4ADE80),
    neutralPill = Color(0xFF2A2A31), onNeutralPill = Color(0xFFD4D4DA),
    fieldBorder = Color(0xFF3A3A43), disabledText = Color(0xFF8A8A94), tile = Color(0xFF111116),
    dark = true,
)

val LocalLabColors = staticCompositionLocalOf { LightColors }

object Lab {
    val colors: LabColors @Composable @ReadOnlyComposable get() = LocalLabColors.current
}

/** Inter variável (res/font/inter.ttf); cada peso é uma instância do eixo wght. */
@OptIn(ExperimentalTextApi::class)
val InterFamily = FontFamily(
    listOf(400, 500, 600, 700).map { w ->
        Font(R.font.inter, weight = FontWeight(w), variationSettings = FontVariation.Settings(FontVariation.weight(w)))
    }
)

private fun labTypography(): Typography {
    fun s(size: Int, w: Int, lh: Int) = TextStyle(fontFamily = InterFamily, fontSize = size.sp, fontWeight = FontWeight(w), lineHeight = lh.sp)
    return Typography(
        headlineMedium = s(26, 700, 32),   // título de tela
        titleLarge = s(20, 700, 26),       // estado do nó
        titleMedium = s(16, 700, 22),      // título de seção
        bodyLarge = s(15, 500, 22),        // texto dentro de campo
        bodyMedium = s(14, 400, 20),       // corpo
        bodySmall = s(13, 400, 19),        // apoio
        labelLarge = s(14, 600, 20),       // botões
        labelMedium = s(12, 600, 16),      // label de campo
        labelSmall = s(10, 600, 14),       // rótulo da barra inferior
    )
}

private fun scheme(c: LabColors): ColorScheme {
    val base = if (c.dark) darkColorScheme() else lightColorScheme()
    return base.copy(
        primary = c.primary, onPrimary = c.onPrimary, primaryContainer = c.primarySoft, onPrimaryContainer = c.onSoft,
        background = c.bg, onBackground = c.text, surface = c.card, onSurface = c.text, onSurfaceVariant = c.textSecondary,
        surfaceVariant = c.tile, outline = c.fieldBorder, outlineVariant = c.border, error = c.accent,
        surfaceContainer = c.card, surfaceContainerHigh = c.card, surfaceContainerHighest = c.card,
        inverseSurface = c.text, inverseOnSurface = c.bg,
    )
}

@Composable
fun LabTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val c = if (dark) DarkColors else LightColors
    androidx.compose.runtime.CompositionLocalProvider(LocalLabColors provides c) {
        MaterialTheme(colorScheme = scheme(c), typography = labTypography(), content = content)
    }
}
