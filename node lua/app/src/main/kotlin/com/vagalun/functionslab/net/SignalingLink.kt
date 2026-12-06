package com.vagalun.functionslab.net

import com.vagalun.functionslab.crypto.NodeKeys
import okhttp3.*
import org.json.JSONObject
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Cliente mínimo do signaling existente (sever/server.js), só o que o nó de funções precisa:
 *   -> {type:"register", nodeId, pubkey(base58), sig(base64 de Ed25519 sobre o nodeId)}
 *   <- {type:"relay", from, requestId:int, header:{...}, payloadBase64}
 *   -> {type:"relay_response", to, requestId, header, payloadBase64}
 * Confirmado lendo o servidor: ele NÃO responde ao register (só envia {type:"error", reason:"register_unauthorized"} se recusar).
 * Reconecta com backoff. Dados e erros do servidor são só registrados em log (nada é executado a partir deles).
 */
class SignalingLink(
    private val keys: NodeKeys,
    private val url: () -> String,
    private val onRelay: (from: String, requestId: Int, header: JSONObject, payload: ByteArray) -> Unit,
    private val onState: (String) -> Unit
) {
    private val client = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).build()
    @Volatile private var ws: WebSocket? = null
    @Volatile private var running = false
    private val attempt = AtomicInteger(0)
    private val timer = java.util.Timer("signaling-reconnect", true)
    val reconnects = AtomicInteger(0)

    @Synchronized fun start() { if (running) return; running = true; connect() }
    @Synchronized fun stop() { running = false; ws?.close(1000, "bye"); ws = null; onState("parado") }

    private fun connect() {
        if (!running) return
        val u = url()
        if (u.isBlank()) { onState("sem URL do signaling (Config)"); return }
        onState("conectando…")
        ws = client.newWebSocket(Request.Builder().url(u).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val sig = Base64.getEncoder().encodeToString(keys.sign(keys.nodeId.toByteArray(Charsets.UTF_8)))
                webSocket.send(JSONObject().put("type", "register").put("nodeId", keys.nodeId).put("pubkey", keys.pubB58).put("sig", sig).toString())
                attempt.set(0); onState("registrado como ${keys.nodeId}")
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val m = JSONObject(text)
                    when (m.optString("type")) {
                        "relay" -> onRelay(m.optString("from"), m.optInt("requestId"), m.optJSONObject("header") ?: JSONObject(),
                            Base64.getDecoder().decode(m.optString("payloadBase64", "")))
                        "error" -> onState("erro do signaling: ${m.optString("reason")} ${m.optString("detail")}")
                    }
                } catch (e: Exception) { onState("mensagem inválida ignorada: ${e.javaClass.simpleName}") }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { retry("fechado ($code)") }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { retry("falha: ${t.message}") }
        })
    }

    private fun retry(why: String) {
        if (!running) return
        val n = attempt.incrementAndGet(); val delay = minOf(30_000L, 1000L * (1L shl minOf(n, 5)))
        reconnects.incrementAndGet(); onState("$why; reconectando em ${delay / 1000}s")
        timer.schedule(object : java.util.TimerTask() { override fun run() { connect() } }, delay)
    }

    fun sendResponse(to: String, requestId: Int, header: JSONObject, payload: ByteArray): Boolean =
        ws?.send(JSONObject().put("type", "relay_response").put("to", to).put("requestId", requestId).put("header", header)
            .put("payloadBase64", Base64.getEncoder().encodeToString(payload)).toString()) ?: false
}
