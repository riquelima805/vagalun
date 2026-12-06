package com.vagalun.functionslab.backup

import com.vagalun.functionslab.config.LabConfig
import com.vagalun.functionslab.crypto.Hex
import com.vagalun.functionslab.runtime.DbClient
import com.vagalun.functionslab.runtime.SandboxPool
import com.vagalun.functionslab.runtime.TenantStore
import org.json.JSONObject
import java.io.*
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.CipherInputStream
import javax.crypto.CipherOutputStream
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Backup e restauração do banco de um cliente (o "dono do site" precisa disso).
 * - snapshot(): API de backup ONLINE do SQLite (consistente mesmo com o banco em uso), arquivo único sem -wal.
 * - export/import (.vlbak): cabeçalho JSON + payload; opcionalmente cifrado com AES-256-GCM (chave via PBKDF2-HMAC-SHA256).
 * - restoreFromFile(): valida com integrity_check ANTES de tocar no banco atual.
 * Limitação conhecida: a decifragem GCM por stream pode bufferizar o arquivo inteiro na memória (limite = cota do banco, 32 MB padrão).
 */
class BackupManager(private val cfg: LabConfig, private val tenants: TenantStore, private val db: DbClient, private val pool: SandboxPool) {
    private val MAGIC = "VLBK1\n".toByteArray()
    private val ITER = 200_000
    private fun quota() = cfg.dbQuotaMb * 1024L * 1024L

    class Snapshot(val file: File, val size: Long, val sha256: String, val createdAt: Long)

    fun snapshot(tenant: String): Snapshot {
        val f = File(tenants.dir(tenant), "snapshot.sqlite")
        f.delete()
        val err = db.service().backup(tenant, f.path, quota())
        if (err.isNotEmpty()) throw IOException("backup: $err")
        return Snapshot(f, f.length(), sha256(f), System.currentTimeMillis())
    }

    fun sha256(f: File): String {
        val md = MessageDigest.getInstance("SHA-256"); f.inputStream().use { i -> val b = ByteArray(64 * 1024); while (true) { val n = i.read(b); if (n < 0) break; md.update(b, 0, n) } }
        return Hex.encode(md.digest())
    }

    /** Exporta o snapshot para 'out'. passphrase=null => sem cifra (o arquivo contém os dados do cliente em claro!). */
    fun export(tenant: String, out: OutputStream, passphrase: CharArray?) {
        val snap = snapshot(tenant)
        val hdr = JSONObject().put("v", 1).put("tenantId", tenant).put("createdAt", snap.createdAt).put("size", snap.size).put("sha256", snap.sha256)
        var cipher: Cipher? = null
        if (passphrase != null) {
            val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }; val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
            cipher = Cipher.getInstance("AES/GCM/NoPadding").also {
                it.init(Cipher.ENCRYPT_MODE, key(passphrase, salt, ITER), GCMParameterSpec(128, iv)); it.updateAAD("vlbak1:$tenant".toByteArray())
            }
            hdr.put("enc", "aes-gcm").put("kdf", "pbkdf2-sha256").put("iter", ITER)
                .put("salt", Base64.getEncoder().encodeToString(salt)).put("iv", Base64.getEncoder().encodeToString(iv))
        } else hdr.put("enc", "none")
        val h = hdr.toString().toByteArray()
        val dos = DataOutputStream(out); dos.write(MAGIC); dos.writeInt(h.size); dos.write(h); dos.flush()
        val sink: OutputStream = if (cipher != null) CipherOutputStream(out, cipher) else out
        snap.file.inputStream().use { it.copyTo(sink) }
        sink.close()
        snap.file.delete()
    }

    /** Lê um .vlbak, decifra, confere sha256 e restaura em 'tenant'. Devolve "" se ok, senão a mensagem de erro. */
    fun import(tenant: String, input: InputStream, passphrase: CharArray?): String {
        val staged = File(tenants.dir(tenant), "restore.stage"); tenants.dir(tenant).mkdirs(); staged.delete()
        try {
            val dis = DataInputStream(BufferedInputStream(input))
            val magic = ByteArray(MAGIC.size); dis.readFully(magic)
            if (!magic.contentEquals(MAGIC)) return "arquivo não é um backup .vlbak"
            val hl = dis.readInt(); if (hl <= 0 || hl > 8192) return "cabeçalho inválido"
            val hb = ByteArray(hl); dis.readFully(hb); val h = JSONObject(String(hb))
            val src = h.optString("tenantId")
            val stream: InputStream = if (h.optString("enc") == "aes-gcm") {
                if (passphrase == null) return "backup cifrado: informe a senha"
                val c = Cipher.getInstance("AES/GCM/NoPadding")
                c.init(Cipher.DECRYPT_MODE, key(passphrase, Base64.getDecoder().decode(h.getString("salt")), h.getInt("iter")),
                    GCMParameterSpec(128, Base64.getDecoder().decode(h.getString("iv"))))
                c.updateAAD("vlbak1:$src".toByteArray())
                CipherInputStream(dis, c)
            } else dis
            staged.outputStream().use { o -> stream.copyTo(o) }
            if (sha256(staged) != h.optString("sha256")) return "sha256 não confere (arquivo corrompido ou senha errada)"
            return restoreFromFile(tenant, staged)
        } catch (e: javax.crypto.AEADBadTagException) { return "senha errada ou arquivo adulterado"
        } catch (e: Exception) { return "falha: ${e.message}"
        } finally { staged.delete() }
    }

    /** Valida (integrity_check) e substitui o banco do cliente. Segura o lock do cliente: nenhuma invocação roda durante a troca. */
    fun restoreFromFile(tenant: String, file: File): String {
        val svc = db.service()
        val v = svc.verifyFile(file.path)
        if (v != "ok") return "banco do backup inválido: $v"
        if (file.length() > quota()) return "backup maior que a cota do cliente (${cfg.dbQuotaMb} MB)"
        val lock = pool.lockFor(tenant); lock.lock()
        try {
            svc.closeTenant(tenant)
            val dir = tenants.dir(tenant)
            val dest = File(dir, "db.sqlite")
            // guarda o anterior até o novo estar no lugar
            val prev = File(dir, "db.sqlite.prev"); prev.delete()
            if (dest.exists()) dest.renameTo(prev)
            File(dir, "db.sqlite-wal").delete(); File(dir, "db.sqlite-shm").delete()
            val moved = file.renameTo(dest) || run { file.copyTo(dest, overwrite = true); true }
            if (!moved) { prev.renameTo(dest); return "não consegui gravar o banco restaurado" }
            val chk = svc.integrity(tenant, quota())
            if (chk != "ok") { svc.closeTenant(tenant); dest.delete(); prev.renameTo(dest); return "pós-restauração falhou ($chk); banco anterior mantido" }
            prev.delete()
            return ""
        } finally { lock.unlock() }
    }

    private fun key(pass: CharArray, salt: ByteArray, iter: Int): SecretKeySpec {
        val k = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(PBEKeySpec(pass, salt, iter, 256)).encoded
        return SecretKeySpec(k, "AES")
    }
}
