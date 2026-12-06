package com.vagalun.functionslab.lab

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import java.io.File
import java.io.OutputStream

/**
 * Grava arquivos em Download/VagalunLab/ pelo MediaStore (Android 10+; não pede permissão). Esses arquivos aparecem no app Arquivos/Downloads,
 * ficam acessíveis por USB e normalmente sobrevivem a desinstalar o app. Se o MediaStore falhar (alguns fabricantes), cai para a pasta
 * externa do app (Android/data/<pacote>/files/export/) e devolve o caminho.
 */
object ExportStore {
    const val REL = "Download/VagalunLab"

    class Saved(val uri: Uri?, val name: String, val path: String, val error: String? = null, val bytes: Long = -1) {
        val ok: Boolean get() = error == null
        fun describe(): String = if (ok) path else "FALHOU: $error"
    }

    private fun find(ctx: Context, name: String): Uri? {
        val coll = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        ctx.contentResolver.query(coll, arrayOf(MediaStore.MediaColumns._ID), "${MediaStore.MediaColumns.DISPLAY_NAME}=? AND ${MediaStore.MediaColumns.RELATIVE_PATH}=?",
            arrayOf(name, "$REL/"), null)?.use { c -> if (c.moveToFirst()) return ContentUris.withAppendedId(coll, c.getLong(0)) }
        return null
    }

    /** overwrite=true: reaproveita o arquivo de mesmo nome criado antes por este app (resumo automático); senão cria um novo. */
    fun save(ctx: Context, displayName: String, mime: String, overwrite: Boolean = false, write: (OutputStream) -> Unit): Saved {
        val r = ctx.contentResolver
        try {
            if (overwrite) {
                val existing = runCatching { find(ctx, displayName) }.getOrNull()
                if (existing != null) {
                    val ok = runCatching { r.openOutputStream(existing, "wt")!!.use(write) }.isSuccess
                    if (ok) return Saved(existing, displayName, "$REL/$displayName")
                }
            }
            val cv = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, displayName); put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, REL); put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val u = r.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv) ?: throw IllegalStateException("MediaStore.insert devolveu null")
            try {
                r.openOutputStream(u, "w")!!.use(write)
                cv.clear(); cv.put(MediaStore.MediaColumns.IS_PENDING, 0); r.update(u, cv, null, null)
            } catch (e: Throwable) { runCatching { r.delete(u, null, null) }; throw e }
            // o nome pode ter ganho " (1)" se já existia: lê o nome final
            val finalName = runCatching { r.query(u, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else null } }.getOrNull() ?: displayName
            return Saved(u, finalName, "$REL/$finalName")
        } catch (e: Throwable) {
            // plano B: pasta externa do app (sem MediaStore)
            return try {
                val d = File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "export").also { it.mkdirs() }; val f = File(d, displayName)
                f.outputStream().use(write)
                Saved(null, displayName, f.absolutePath)
            } catch (e2: Throwable) { Saved(null, displayName, "", "${e.javaClass.simpleName}: ${e.message}; plano B: ${e2.javaClass.simpleName}: ${e2.message}") }
        }
    }

    /** Folha de compartilhamento do Android (WhatsApp, e-mail, Drive...) para um arquivo salvo pelo MediaStore. */
    fun shareIntent(s: Saved, mime: String = "application/json"): Intent? {
        val u = s.uri ?: return null
        return Intent.createChooser(Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, u).putExtra(Intent.EXTRA_SUBJECT, s.name)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "Compartilhar ${s.name}")
    }
}
