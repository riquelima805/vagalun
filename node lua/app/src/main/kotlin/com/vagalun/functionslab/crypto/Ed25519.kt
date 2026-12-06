package com.vagalun.functionslab.crypto

import net.i2p.crypto.eddsa.EdDSAEngine
import net.i2p.crypto.eddsa.EdDSAPrivateKey
import net.i2p.crypto.eddsa.EdDSAPublicKey
import net.i2p.crypto.eddsa.spec.EdDSANamedCurveTable
import net.i2p.crypto.eddsa.spec.EdDSAPrivateKeySpec
import net.i2p.crypto.eddsa.spec.EdDSAPublicKeySpec
import java.security.SecureRandom

/** Ed25519 com a mesma biblioteca do app principal (net.i2p.crypto:eddsa). Chaves SÓ de teste, geradas aqui. */
object Ed25519 {
    private val spec = EdDSANamedCurveTable.getByName(EdDSANamedCurveTable.ED_25519)

    class KeyPair(val seed: ByteArray, val pub: ByteArray) { val pubB58: String get() = Base58.encode(pub) }

    fun generate(): KeyPair = fromSeed(ByteArray(32).also { SecureRandom().nextBytes(it) })

    fun fromSeed(seed: ByteArray): KeyPair {
        require(seed.size == 32) { "seed deve ter 32 bytes" }
        val priv = EdDSAPrivateKeySpec(seed, spec)
        return KeyPair(seed, priv.a.toByteArray())
    }

    // PERF (0.6): montar a chave (descompressão do ponto / seed->A com multiplicação escalar + tabelas) é o trecho caro;
    // as chaves são imutáveis e seguras entre threads, então ficam em cache pequeno. O EdDSAEngine NÃO é thread-safe: um por chamada.
    private const val KEY_CACHE_MAX = 64
    private val privCache = object : LinkedHashMap<java.nio.ByteBuffer, EdDSAPrivateKey>(16, 0.75f, true) {
        override fun removeEldestEntry(e: MutableMap.MutableEntry<java.nio.ByteBuffer, EdDSAPrivateKey>) = size > KEY_CACHE_MAX
    }
    private val pubCache = object : LinkedHashMap<java.nio.ByteBuffer, EdDSAPublicKey>(16, 0.75f, true) {
        override fun removeEldestEntry(e: MutableMap.MutableEntry<java.nio.ByteBuffer, EdDSAPublicKey>) = size > KEY_CACHE_MAX
    }
    private fun privKey(seed: ByteArray): EdDSAPrivateKey {
        val k = java.nio.ByteBuffer.wrap(seed.copyOf())
        synchronized(privCache) { privCache[k]?.let { return it } }
        val made = EdDSAPrivateKey(EdDSAPrivateKeySpec(seed, spec))   // fora do lock: no pior caso duas threads montam a mesma chave
        synchronized(privCache) { privCache[k] = made }
        return made
    }
    private fun pubKey(pub: ByteArray): EdDSAPublicKey {
        val k = java.nio.ByteBuffer.wrap(pub.copyOf())
        synchronized(pubCache) { pubCache[k]?.let { return it } }
        val made = EdDSAPublicKey(EdDSAPublicKeySpec(pub, spec))      // lança se o ponto for inválido => verify devolve false; nada entra no cache
        synchronized(pubCache) { pubCache[k] = made }
        return made
    }

    fun sign(seed: ByteArray, msg: ByteArray): ByteArray {
        val e = EdDSAEngine()
        e.initSign(privKey(seed))
        e.update(msg)
        return e.sign()
    }

    fun verify(pub: ByteArray, msg: ByteArray, sig: ByteArray): Boolean = try {
        if (pub.size != 32 || sig.size != 64) false else {
            val e = EdDSAEngine()
            e.initVerify(pubKey(pub))
            e.update(msg)
            e.verify(sig)
        }
    } catch (_: Exception) { false }
}
