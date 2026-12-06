package com.vagalun.functionslab.lab

import com.vagalun.functionslab.LabApp
import com.vagalun.functionslab.crypto.Ed25519
import com.vagalun.functionslab.handler.FunctionsRequestHandler
import com.vagalun.functionslab.handler.Reply
import com.vagalun.functionslab.protocol.Canon
import com.vagalun.functionslab.protocol.InvokeHeader
import com.vagalun.functionslab.protocol.Sig
import org.json.JSONObject
import java.util.Base64
import java.util.UUID

/**
 * Monta requisições ASSINADAS de verdade (gateway de teste + dono de teste, chaves geradas na hora) e as entrega ao mesmo
 * FunctionsRequestHandler que o relay usa. Assim cada teste exercita assinatura, replay, admissão, época, Binder, Lua e SQLite.
 */
class LabHarness(private val app: LabApp) {
    val gw = Ed25519.generate()
    val owner = Ed25519.generate()
    val intruder = Ed25519.generate()
    val handler: FunctionsRequestHandler get() = app.handler ?: app.newHandler()

    fun begin() { app.trust.addEphemeralGateway(gw.pubB58); app.trust.addEphemeralOwner(owner.pubB58) }
    fun end() { app.trust.clearEphemeral(); app.probe.clear() }

    fun siteOf(tenant: String) = "site-" + tenant.take(30)
    private fun b64(b: ByteArray) = Base64.getEncoder().encodeToString(b)

    fun deployHeader(tenant: String, code: ByteArray, version: Long, signer: Ed25519.KeyPair = owner, claimedOwner: String = owner.pubB58,
                     declaredSha: String = Sig.sha(code)): JSONObject {
        val site = siteOf(tenant)
        val sig = b64(Ed25519.sign(signer.seed, Canon.fnManifest(tenant, site, version, declaredSha, claimedOwner).toByteArray()))
        return JSONObject().put("op", "fn_deploy").put("tenantId", tenant).put("siteId", site).put("version", version)
            .put("owner", claimedOwner).put("packageSha256", declaredSha).put("sig", sig)
    }

    fun deploy(tenant: String, lua: String, version: Long = System.currentTimeMillis()): Reply =
        handler.handle(deployHeader(tenant, lua.toByteArray(), version), lua.toByteArray())

    fun invokeHeader(tenant: String, method: String, path: String, query: String, body: ByteArray, epoch: Long = 0,
                     signer: Ed25519.KeyPair = gw, ts: Long = System.currentTimeMillis(), reqId: String = UUID.randomUUID().toString().take(24),
                     maxMs: Int = 0): JSONObject {
        val h = InvokeHeader(tenant, siteOf(tenant), epoch, reqId, method, path, query, emptyMap(), maxMs, ts, signer.pubB58, "")
        val sig = b64(Ed25519.sign(signer.seed, Canon.invoke(h, Sig.sha(body)).toByteArray()))
        return JSONObject().put("op", "invoke").put("tenantId", tenant).put("siteId", h.siteId).put("epoch", epoch).put("reqId", reqId)
            .put("method", method).put("path", path).put("query", query).put("headers", JSONObject().put("content-type", "application/json"))
            .put("maxMs", maxMs).put("ts", ts).put("gw", signer.pubB58).put("sig", sig)
    }

    fun invoke(tenant: String, method: String = "GET", path: String = "/", query: String = "", body: ByteArray = ByteArray(0), epoch: Long = 0,
               signer: Ed25519.KeyPair = gw, maxMs: Int = 0): Reply =
        handler.handle(invokeHeader(tenant, method, path, query, body, epoch, signer, maxMs = maxMs), body)

    // ---- formato do BACKEND (sever/gateway/functions.js + FUNCTIONS.md): pacote {files}, manifesto, query como objeto, bundleHash ----
    fun bundleDeployHeader(tenant: String, site: String, version: Long, bundleHash: String, body: ByteArray, signer: Ed25519.KeyPair = gw, ts: Long = System.currentTimeMillis()): JSONObject {
        val sig = b64(Ed25519.sign(signer.seed, Canon.deployBundle(tenant, site, version, bundleHash, Sig.sha(body), ts).toByteArray()))
        return JSONObject().put("op", "fn_deploy").put("tenantId", tenant).put("siteId", site).put("version", version).put("bundleHash", bundleHash)
            .put("manifest", JSONObject().put("entry", "fn/main.lua").put("limits", JSONObject().put("timeout_ms", 500)))
            .put("gw", signer.pubB58).put("ts", ts).put("sig", sig)
    }
    /** files: caminho -> TEXTO (vira base64 como no gateway). */
    fun deployBundle(tenant: String, files: Map<String, String>, site: String = "vagalun-market.localhost", version: Long = 1, bundleHash: String = "hash-" + System.nanoTime(),
                     signer: Ed25519.KeyPair = gw): Reply {
        val fj = JSONObject(); files.forEach { (k, v) -> fj.put(k, Base64.getEncoder().encodeToString(v.toByteArray())) }
        val body = JSONObject().put("files", fj).toString().toByteArray()
        return handler.handle(bundleDeployHeader(tenant, site, version, bundleHash, body, signer), body)
    }
    /** invoke como o gateway do backend monta: query OBJETO + qs crua + bundleHash + siteId = domínio. */
    fun backendInvoke(tenant: String, bundleHash: String, method: String = "GET", path: String = "/api/x", qs: String = "", body: ByteArray = ByteArray(0),
                      site: String = "vagalun-market.localhost", signer: Ed25519.KeyPair = gw): Reply {
        val reqId = UUID.randomUUID().toString().replace("-", "").take(16); val ts = System.currentTimeMillis()
        val ih = InvokeHeader(tenant, site, 0, reqId, method, path, qs, emptyMap(), 500, ts, signer.pubB58, "")
        val sig = b64(Ed25519.sign(signer.seed, Canon.invoke(ih, Sig.sha(body)).toByteArray()))
        val q = JSONObject(); qs.split('&').filter { it.contains('=') }.forEach { q.put(it.substringBefore('='), it.substringAfter('=')) }
        val hd = JSONObject().put("op", "invoke").put("tenantId", tenant).put("siteId", site).put("version", 1).put("bundleHash", bundleHash).put("epoch", 0)
            .put("reqId", reqId).put("method", method).put("path", path).put("query", q).put("qs", qs)
            .put("headers", JSONObject().put("x-forwarded-for", "203.0.113.9").put("content-type", "application/json")).put("maxMs", 500)
            .put("ts", ts).put("gw", signer.pubB58).put("sig", sig)
        return handler.handle(hd, body)
    }

    fun ownerOp(op: String, tenant: String, vararg args: String, extra: JSONObject.() -> Unit = {}, chunk: ByteArray = ByteArray(0)): Reply {
        val ts = System.currentTimeMillis()
        val sig = b64(Ed25519.sign(owner.seed, Canon.op(op.removePrefix("fn_"), tenant, ts, *args).toByteArray()))
        val j = JSONObject().put("op", op).put("tenantId", tenant).put("owner", owner.pubB58).put("ts", ts).put("sig", sig)
        j.extra()
        return handler.handle(j, chunk)
    }
}
