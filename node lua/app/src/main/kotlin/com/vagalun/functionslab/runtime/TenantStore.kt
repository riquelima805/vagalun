package com.vagalun.functionslab.runtime

import android.content.Context
import org.json.JSONObject
import java.io.File

data class TenantMeta(
    val tenantId: String, val siteId: String, val version: Long, val owner: String,
    val packageSha256: String, val leaseEpoch: Long, val deployedAt: Long,
    /** hash do pacote enviado pelo gateway ("" nos pacotes assinados pelo dono) */
    val bundleHash: String = ""
)

/** files/fn/<tenantId>/{code.lua, meta.json, db.sqlite}. Escrita atômica (tmp + rename). */
class TenantStore(ctx: Context) {
    val root = File(ctx.filesDir, "fn").also { it.mkdirs() }
    private val cache = HashMap<String, TenantMeta>()

    fun dir(t: String) = File(root, t)
    fun dbFile(t: String) = File(dir(t), "db.sqlite")

    @Synchronized fun get(t: String): TenantMeta? = cache[t] ?: read(t)?.also { cache[t] = it }
    @Synchronized fun code(t: String): ByteArray? = File(dir(t), "code.lua").takeIf { it.exists() }?.readBytes()
    @Synchronized fun list(): List<TenantMeta> = (root.listFiles() ?: emptyArray()).filter { it.isDirectory }.mapNotNull { get(it.name) }.sortedBy { it.tenantId }

    @Synchronized fun put(m: TenantMeta, code: ByteArray) {
        val d = dir(m.tenantId); d.mkdirs()
        atomic(File(d, "code.lua"), code)
        writeMeta(m)
    }
    @Synchronized fun bumpEpoch(t: String, epoch: Long) { get(t)?.let { if (epoch > it.leaseEpoch) writeMeta(it.copy(leaseEpoch = epoch)) } }
    @Synchronized fun delete(t: String) { cache.remove(t); dir(t).deleteRecursively() }

    private fun writeMeta(m: TenantMeta) {
        val j = JSONObject().put("tenantId", m.tenantId).put("siteId", m.siteId).put("version", m.version).put("owner", m.owner)
            .put("packageSha256", m.packageSha256).put("leaseEpoch", m.leaseEpoch).put("deployedAt", m.deployedAt).put("bundleHash", m.bundleHash)
        atomic(File(dir(m.tenantId), "meta.json"), j.toString().toByteArray())
        cache[m.tenantId] = m
    }
    private fun read(t: String): TenantMeta? = try {
        val f = File(dir(t), "meta.json")
        if (!f.exists()) null else JSONObject(f.readText()).let {
            TenantMeta(it.getString("tenantId"), it.getString("siteId"), it.getLong("version"), it.getString("owner"),
                it.getString("packageSha256"), it.getLong("leaseEpoch"), it.getLong("deployedAt"), it.optString("bundleHash", ""))
        }
    } catch (_: Exception) { null }
    private fun atomic(dest: File, data: ByteArray) {
        val tmp = File(dest.parentFile, dest.name + ".tmp"); tmp.writeBytes(data)
        if (!tmp.renameTo(dest)) { dest.delete(); tmp.renameTo(dest) }
    }
}
