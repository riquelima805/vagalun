package com.vagalun.functionslab.protocol

import com.vagalun.functionslab.crypto.Base58
import com.vagalun.functionslab.crypto.Ed25519
import com.vagalun.functionslab.crypto.Sha256
import org.json.JSONObject

/** Códigos do prompt + extensões do lab (marcadas). */
enum class ErrorCode(val wire: String, val http: Int) {
    BUSY("busy", 503), LOW_BATTERY("low_battery", 503), THERMAL("thermal", 503),
    TIMEOUT("timeout", 504), OOM("oom", 507), QUOTA("quota", 507),
    SANDBOX_VIOLATION("sandbox_violation", 403), BAD_SIGNATURE("bad_signature", 401), STALE_EPOCH("stale_epoch", 409),
    // extensões do lab (não estavam no prompt):
    SCRIPT_ERROR("script_error", 500), NOT_FOUND("not_found", 404), BAD_REQUEST("bad_request", 400),
    FORBIDDEN("forbidden", 403), NETWORK("network_not_allowed", 503), HOST_FAIL("host_fail", 502),
    /** Pedido pelo gateway (FUNCTIONS.md): o nó não tem esse pacote; o gateway manda fn_deploy e repete o invoke. */
    UNKNOWN_BUNDLE("unknown_bundle", 409);
}

class ProtocolException(val code: ErrorCode, message: String) : Exception(message)

object Ids {
    private val RE = Regex("^[a-z0-9][a-z0-9-]{2,39}$")
    /** Vira nome de diretório: nada de '.', '/', maiúsculas. */
    fun valid(s: String?) = s != null && RE.matches(s)
    private val SITE = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$")
    /** siteId NÃO vira caminho (o backend usa o domínio, ex. "vagalun-market.localhost"), então aceita pontos. */
    fun validSite(s: String?) = s != null && SITE.matches(s)
}

/** Textos canônicos que são ASSINADOS. Qualquer mudança aqui quebra a compatibilidade com o gateway: versionados no 1º campo. */
object Canon {
    fun invoke(h: InvokeHeader, bodySha256Hex: String) = listOf(
        "vagalun-invoke-v1", h.tenantId, h.siteId, h.epoch.toString(), h.reqId, h.method, h.path, h.query,
        h.maxMs.toString(), h.ts.toString(), bodySha256Hex
    ).joinToString("\n")

    /** Manifesto de função (mesmo estilo do manifesto de site: texto canônico + Ed25519 destacado). */
    fun fnManifest(tenantId: String, siteId: String, version: Long, packageSha256: String, ownerB58: String) =
        listOf("vagalun-fn-v1", tenantId, siteId, version.toString(), packageSha256, "main.lua", ownerB58).joinToString("\n")

    fun op(op: String, tenantId: String, ts: Long, vararg args: String) =
        (listOf("vagalun-fn-op-v1", op, tenantId, ts.toString()) + args).joinToString("\n")

    /** Deploy de pacote (formato do backend: arquivos + manifesto + migrações), assinado pelo GATEWAY. siteId vazio se o gateway não enviar. */
    fun deployBundle(tenantId: String, siteId: String, version: Long, bundleHash: String, bodySha256Hex: String, ts: Long) =
        listOf("vagalun-fn-deploy-v2", tenantId, siteId, version.toString(), bundleHash, bodySha256Hex, ts.toString()).joinToString("\n")

    fun response(reqId: String, status: Int, bodySha256Hex: String) = listOf("vagalun-invoke-resp-v1", reqId, status.toString(), bodySha256Hex).joinToString("\n")
}

data class InvokeHeader(
    val tenantId: String, val siteId: String, val epoch: Long, val reqId: String,
    val method: String, val path: String, val query: String, val headers: Map<String, String>,
    val maxMs: Int, val ts: Long, val gw: String, val sig: String,
    /** hash do pacote que o gateway espera que o nó tenha (vazio = não verificar; usado pela CLI de teste) */
    val bundleHash: String = "", val version: Long = 0
)

object Parse {
    private val METHODS = setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")

    fun invoke(j: JSONObject): InvokeHeader {
        fun bad(m: String): Nothing = throw ProtocolException(ErrorCode.BAD_REQUEST, m)
        val tenant = j.optString("tenantId"); if (!Ids.valid(tenant)) bad("invalid tenantId")
        val site = j.optString("siteId"); if (!Ids.validSite(site)) bad("invalid siteId")
        val method = j.optString("method", "GET").uppercase(); if (method !in METHODS) bad("invalid method")
        val path = j.optString("path", "/"); if (path.isEmpty() || path.length > 2048 || !path.startsWith("/") || path.any { it.code < 0x20 }) bad("invalid path")
        // `qs` = string crua da query (é ela que o gateway assina). O backend também manda `query` como OBJETO: ignorado aqui, o nó
        // decodifica a `qs` ele mesmo. A CLI de teste manda `query` como string.
        val rawQ = j.opt("query")
        val query = if (j.has("qs")) j.optString("qs", "") else if (rawQ is String) rawQ else ""
        if (query.length > 4096 || query.any { it == '\n' }) bad("invalid query")
        val reqId = j.optString("reqId"); if (reqId.isEmpty() || reqId.length > 64 || reqId.any { it == '\n' }) bad("invalid reqId")
        val epoch = if (j.has("leaseEpoch")) j.optLong("leaseEpoch", -1) else j.optLong("epoch", -1)
        if (epoch < 0) bad("invalid epoch")
        val ts = j.optLong("ts", -1); if (ts <= 0) bad("invalid ts")
        val hdrs = LinkedHashMap<String, String>()
        j.optJSONObject("headers")?.let { o ->
            var total = 0
            for (k in o.keys()) {
                val key = k.lowercase(); val v = o.optString(k, "")
                if (key in HOP) continue
                total += key.length + v.length
                if (hdrs.size >= 32 || total > 8192 || v.any { it == '\n' || it == '\r' } || key.any { it == '\n' || it == '\r' }) bad("headers rejected")
                hdrs[key] = v
            }
        }
        val gw = j.optString("gw"); val sig = j.optString("sig")
        if (gw.isEmpty() || sig.isEmpty()) throw ProtocolException(ErrorCode.BAD_SIGNATURE, "missing gw/sig")
        return InvokeHeader(tenant, site, epoch, reqId, method, path, query, hdrs, j.optInt("maxMs", 0), ts, gw, sig, j.optString("bundleHash", ""), j.optLong("version", 0))
    }
    private val HOP = setOf("connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length")
}

/**
 * FX (efeitos externos): o backend Lua não tem internet; o GATEWAY executa as chamadas e reinvoca o nó em caminhos reservados.
 * Os caminhos vêm assinados no invoke (Canon.invoke cobre path + sha256 do corpo); o gateway já devolve 404 a qualquer pedido público com `_fx`.
 */
object Fx {
    /** Cabeçalho reservado que o prelúdio Lua usa para entregar o JSON de efeitos ao Kotlin (nunca sai para o gateway como cabeçalho HTTP). */
    const val HEADER = "x-vagalun-fx"
    private val PATHS = setOf("/_fx/resume", "/_fx/hook", "/_fx/done")
    /** Corpo máximo das pernas /_fx/... (envelope com as respostas dos provedores). Igual ao MAX_ENV do gateway; o normal fica em cfg.maxReqBytes. */
    const val MAX_LEG_BODY = 400 * 1024
    fun isLeg(path: String) = path in PATHS
    /** Qualquer segmento `_fx` fora dos 3 caminhos exatos é recusado (defesa em profundidade: o gateway já bloqueia). */
    fun hasReservedSegment(path: String) = path.split('/').any { it == "_fx" }
    /** Lança se o pedido usa o espaço reservado de forma inválida. */
    fun guard(method: String, path: String) {
        if (!hasReservedSegment(path)) return
        if (!isLeg(path)) throw ProtocolException(ErrorCode.BAD_REQUEST, "reserved path")
        if (method != "POST") throw ProtocolException(ErrorCode.BAD_REQUEST, "fx legs require POST")
    }
}

object Sig {
    fun verifyB58(pubB58: String, message: String, sigB64: String): Boolean {
        val pub = Base58.decode(pubB58) ?: return false
        val sig = try { java.util.Base64.getDecoder().decode(sigB64) } catch (_: Exception) { return false }
        return Ed25519.verify(pub, message.toByteArray(Charsets.UTF_8), sig)
    }
    fun sha(body: ByteArray) = Sha256.hex(body)
}
