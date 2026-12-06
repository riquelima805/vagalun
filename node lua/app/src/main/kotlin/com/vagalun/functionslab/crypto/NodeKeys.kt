package com.vagalun.functionslab.crypto

import android.content.Context

/** Identidade do nó de TESTE (chave nova, gerada no primeiro uso; não é a wallet do app principal). */
class NodeKeys(ctx: Context) {
    private val sp = ctx.applicationContext.getSharedPreferences("lab_keys", Context.MODE_PRIVATE)
    private val pair: Ed25519.KeyPair = run {
        val saved = sp.getString("seed", null)
        if (saved != null) Ed25519.fromSeed(java.util.Base64.getDecoder().decode(saved))
        else Ed25519.generate().also { sp.edit().putString("seed", java.util.Base64.getEncoder().encodeToString(it.seed)).apply() }
    }
    val pubB58: String get() = pair.pubB58
    /** Não começa com prefixo de infra (gateway-/viewer-/...), então o signaling EXIGE a assinatura de posse. */
    val nodeId: String get() = "lab-" + Sha256.hex(pair.pub).take(12)
    fun sign(msg: ByteArray): ByteArray = Ed25519.sign(pair.seed, msg)
}
