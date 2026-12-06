package com.vagalun.functionslab.lab

import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.handler.Reply
import com.vagalun.functionslab.protocol.Canon
import com.vagalun.functionslab.protocol.InvokeHeader
import com.vagalun.functionslab.protocol.Sig
import org.json.JSONObject
import java.util.Base64
import java.util.UUID

/**
 * Cliente local para experimentar sem gateway: assina com a chave DO PRÓPRIO NÓ (dono e gateway ao mesmo tempo).
 * Ao usar pela primeira vez, a chave do nó entra nas listas de confiança da config. Só para teste.
 */
class LocalClient(private val app: LabApp) {
    private fun b64(b: ByteArray) = Base64.getEncoder().encodeToString(b)
    private fun trustSelf() {
        val p = app.keys.pubB58
        if (p !in app.config.allowedOwners) app.config.allowedOwners = app.config.allowedOwners + p
        if (p !in app.config.gatewayPubkeys) app.config.gatewayPubkeys = app.config.gatewayPubkeys + p
    }
    private fun handler() = app.handler ?: app.newHandler()

    fun deploy(tenant: String, lua: String): Reply {
        trustSelf()
        val code = lua.toByteArray(); val site = "site-" + tenant.take(30); val v = System.currentTimeMillis(); val sha = Sig.sha(code); val owner = app.keys.pubB58
        val sig = b64(app.keys.sign(Canon.fnManifest(tenant, site, v, sha, owner).toByteArray()))
        return handler().handle(JSONObject().put("op", "fn_deploy").put("tenantId", tenant).put("siteId", site).put("version", v)
            .put("owner", owner).put("packageSha256", sha).put("sig", sig), code)
    }

    fun invoke(tenant: String, method: String = "GET", path: String = "/", query: String = "", body: ByteArray = ByteArray(0)): Reply {
        trustSelf()
        val reqId = UUID.randomUUID().toString().take(24); val ts = System.currentTimeMillis(); val site = "site-" + tenant.take(30)
        val h = InvokeHeader(tenant, site, app.tenants.get(tenant)?.leaseEpoch ?: 0, reqId, method, path, query, emptyMap(), 0, ts, app.keys.pubB58, "")
        val sig = b64(app.keys.sign(Canon.invoke(h, Sig.sha(body)).toByteArray()))
        return handler().handle(JSONObject().put("op", "invoke").put("tenantId", tenant).put("siteId", site).put("epoch", h.epoch).put("reqId", reqId)
            .put("method", method).put("path", path).put("query", query).put("headers", JSONObject()).put("maxMs", 0).put("ts", ts)
            .put("gw", app.keys.pubB58).put("sig", sig), body)
    }

    companion object {
        const val SAMPLE = """-- Contador por cliente: SQLite próprio + JSON.
function handle(req)
  db.exec('CREATE TABLE IF NOT EXISTS hits(id INTEGER PRIMARY KEY, at INTEGER, path TEXT)')
  db.exec('INSERT INTO hits(at, path) VALUES(?, ?)', { time.now(), req.path })
  local n = db.query('SELECT count(*) AS n FROM hits')[1].n
  return { json = { hello = 'vagalun', method = req.method, path = req.path, hits = n, sha = crypto.sha256(req.path) } }
end
"""
    }
}
