package com.vagalun.functionslab.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.dp

/**
 * Ícones Lucide (https://lucide.dev, licença ISC) como ImageVector: viewBox 24, traço 2, pontas e cantos redondos.
 * Gerados a partir dos SVGs das telas de referência (+ alguns extras do lucide-static). Pinte com Icon(tint = ...).
 */
object Lucide {
    private fun icon(name: String, vararg d: String): ImageVector =
        ImageVector.Builder(name = "Lucide.$name", defaultWidth = 24.dp, defaultHeight = 24.dp, viewportWidth = 24f, viewportHeight = 24f).apply {
            d.forEach { p ->
                addPath(
                    pathData = PathParser().parsePathString(p).toNodes(),
                    fill = null,
                    stroke = SolidColor(Color.Black),
                    strokeLineWidth = 2f,
                    strokeLineCap = StrokeCap.Round,
                    strokeLineJoin = StrokeJoin.Round,
                )
            }
        }.build()

    val Activity: ImageVector by lazy {
        icon("activity",
            "M22 12h-4l-3 9L9 3l-3 9H2")
    }

    val Archive: ImageVector by lazy {
        icon("archive",
            "M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1 -1 1h-18a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1Z",
            "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8",
            "M10 12h4")
    }

    val Check: ImageVector by lazy {
        icon("check",
            "M20 6 9 17l-5-5")
    }

    val CircleAlert: ImageVector by lazy {
        icon("circle-alert",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0",
            "M12 8v4",
            "M12 16h.01")
    }

    val CircleCheck: ImageVector by lazy {
        icon("circle-check",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0",
            "m9 12 2 2 4-4")
    }

    val CirclePlay: ImageVector by lazy {
        icon("circle-play",
            "M9 9.003a1 1 0 0 1 1.517-.859l4.997 2.997a1 1 0 0 1 0 1.718l-4.997 2.997A1 1 0 0 1 9 14.996z",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0")
    }

    val Clock: ImageVector by lazy {
        icon("clock",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0",
            "M12 6v6l4 2")
    }

    val Copy: ImageVector by lazy {
        icon("copy",
            "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2Z",
            "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2")
    }

    val Cpu: ImageVector by lazy {
        icon("cpu",
            "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2Z",
            "M9 9h6v6h-6Z",
            "M15 2v2",
            "M15 20v2",
            "M2 15h2",
            "M2 9h2",
            "M20 15h2",
            "M20 9h2",
            "M9 2v2",
            "M9 20v2")
    }

    val Database: ImageVector by lazy {
        icon("database",
            "M3 5a9 3 0 1 0 18 0a9 3 0 1 0 -18 0",
            "M3 5v14a9 3 0 0 0 18 0V5",
            "M3 12a9 3 0 0 0 18 0")
    }

    val Download: ImageVector by lazy {
        icon("download",
            "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
            "m7 10 5 5 5-5",
            "M12 15V3")
    }

    val Eye: ImageVector by lazy {
        icon("eye",
            "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
            "M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0")
    }

    val EyeOff: ImageVector by lazy {
        icon("eye-off",
            "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49",
            "M14.084 14.158a3 3 0 0 1-4.242-4.242",
            "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143",
            "m2 2 20 20")
    }

    val FileText: ImageVector by lazy {
        icon("file-text",
            "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
            "M14 2v4a2 2 0 0 0 2 2h4",
            "M10 9H8",
            "M16 13H8",
            "M16 17H8")
    }

    val FlaskConical: ImageVector by lazy {
        icon("flask-conical",
            "M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2",
            "M8.5 2h7",
            "M7 16h10")
    }

    val Globe: ImageVector by lazy {
        icon("globe",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0",
            "M2 12h20",
            "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z")
    }

    val Inbox: ImageVector by lazy {
        icon("inbox",
            "M22 12L16 12L14 15L10 15L8 12L2 12",
            "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z")
    }

    val Key: ImageVector by lazy {
        icon("key",
            "m21 2-9.6 9.6",
            "m15.5 7.5 3 3L22 7l-3-3",
            "M2 15.5a5.5 5.5 0 1 0 11 0a5.5 5.5 0 1 0 -11 0")
    }

    val Layers: ImageVector by lazy {
        icon("layers",
            "m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z",
            "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65",
            "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65")
    }

    val Play: ImageVector by lazy {
        icon("play",
            "M6 3L20 12L6 21L6 3Z")
    }

    val Plus: ImageVector by lazy {
        icon("plus",
            "M5 12h14",
            "M12 5v14")
    }

    val RefreshCw: ImageVector by lazy {
        icon("refresh-cw",
            "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
            "M21 3v5h-5",
            "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
            "M8 16H3v5")
    }

    val RotateCcw: ImageVector by lazy {
        icon("rotate-ccw",
            "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8",
            "M3 3v5h5")
    }

    val Save: ImageVector by lazy {
        icon("save",
            "M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z",
            "M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7",
            "M7 3v4a1 1 0 0 0 1 1h7")
    }

    val ShieldAlert: ImageVector by lazy {
        icon("shield-alert",
            "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
            "M12 8v4",
            "M12 16h.01")
    }

    val ShieldCheck: ImageVector by lazy {
        icon("shield-check",
            "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
            "m9 12 2 2 4-4")
    }

    val Signal: ImageVector by lazy {
        icon("signal",
            "M2 20h.01",
            "M7 20v-4",
            "M12 20v-8",
            "M17 20V8",
            "M22 4v16")
    }

    val SlidersHorizontal: ImageVector by lazy {
        icon("sliders-horizontal",
            "M21 4h-7",
            "M10 4H3",
            "M21 12h-9",
            "M8 12H3",
            "M21 20h-5",
            "M12 20H3",
            "M14 2v4",
            "M8 10v4",
            "M16 18v4")
    }

    val Square: ImageVector by lazy {
        icon("square",
            "M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2Z")
    }

    val Timer: ImageVector by lazy {
        icon("timer",
            "M10 2h4",
            "M12 14l3-3",
            "M4 14a8 8 0 1 0 16 0a8 8 0 1 0 -16 0")
    }

    val Trash2: ImageVector by lazy {
        icon("trash-2",
            "M3 6h18",
            "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",
            "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
            "M10 11v6",
            "M14 11v6")
    }

    val TriangleAlert: ImageVector by lazy {
        icon("triangle-alert",
            "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
            "M12 9v4",
            "M12 17h.01")
    }

    val Upload: ImageVector by lazy {
        icon("upload",
            "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
            "m17 8-5-5-5 5",
            "M12 3v12")
    }

    val Users: ImageVector by lazy {
        icon("users",
            "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
            "M22 21v-2a4 4 0 0 0-3-3.87",
            "M16 3.13a4 4 0 0 1 0 7.75",
            "M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0")
    }

    val X: ImageVector by lazy {
        icon("x",
            "M18 6 6 18",
            "m6 6 12 12")
    }

    val Zap: ImageVector by lazy {
        icon("zap",
            "M13 2L3 14L12 14L11 22L21 10L12 10L13 2Z")
    }

}
