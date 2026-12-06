package com.vagalun.functionslab

import com.vagalun.functionslab.crypto.Base58
import com.vagalun.functionslab.crypto.Ed25519
import com.vagalun.functionslab.crypto.Hex
import com.vagalun.functionslab.crypto.Sha256
import org.junit.Assert.*
import org.junit.Test

class CryptoTest {
    private fun hex(s: String) = ByteArray(s.length / 2) { s.substring(2 * it, 2 * it + 2).toInt(16).toByte() }

    @Test fun base58_known_vectors() {
        assertEquals("2NEpo7TZRRrLZSi2U", Base58.encode("Hello World!".toByteArray()))
        assertEquals("1".repeat(32), Base58.encode(ByteArray(32)))
        assertEquals("112", Base58.encode(byteArrayOf(0, 0, 1)))
        assertArrayEquals("Hello World!".toByteArray(), Base58.decode("2NEpo7TZRRrLZSi2U"))
        assertArrayEquals(ByteArray(32), Base58.decode("1".repeat(32)))
    }
    @Test fun base58_rejects_invalid_chars() { assertNull(Base58.decode("0OIl")); assertNull(Base58.decode("abc!")) }
    @Test fun base58_roundtrip_random() {
        val r = java.util.Random(7)
        repeat(300) { n -> val b = ByteArray(n % 70).also { r.nextBytes(it) }; assertArrayEquals(b, Base58.decode(Base58.encode(b))) }
    }
    @Test fun sha256_abc() { assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", Sha256.hex("abc")) }
    @Test fun hex_encode() { assertEquals("00ff10", Hex.encode(byteArrayOf(0, -1, 16))) }

    @Test fun ed25519_rfc8032_vector1() {
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val kp = Ed25519.fromSeed(seed)
        assertEquals("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", Hex.encode(kp.pub))
        val sig = Ed25519.sign(seed, ByteArray(0))
        assertEquals("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b", Hex.encode(sig))
        assertTrue(Ed25519.verify(kp.pub, ByteArray(0), sig))
    }
    @Test fun ed25519_rejects_tampering_and_bad_sizes() {
        val kp = Ed25519.generate(); val msg = "vagalun".toByteArray(); val sig = Ed25519.sign(kp.seed, msg)
        assertTrue(Ed25519.verify(kp.pub, msg, sig))
        assertFalse(Ed25519.verify(kp.pub, "vagalun!".toByteArray(), sig))
        val bad = sig.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }
        assertFalse(Ed25519.verify(kp.pub, msg, bad))
        assertFalse(Ed25519.verify(Ed25519.generate().pub, msg, sig))
        assertFalse(Ed25519.verify(kp.pub, msg, ByteArray(10)))
        assertFalse(Ed25519.verify(ByteArray(5), msg, sig))
    }

    @Test fun key_cache_keeps_results_correct_across_many_calls() {
        val a = Ed25519.generate(); val b = Ed25519.generate(); val msg = "cache".toByteArray()
        val sa = Ed25519.sign(a.seed, msg)
        repeat(5) { assertTrue(Ed25519.verify(a.pub, msg, sa)); assertFalse(Ed25519.verify(b.pub, msg, sa)) }
        assertArrayEquals(sa, Ed25519.sign(a.seed, msg))          // Ed25519 é determinístico: a chave em cache assina igual
        val bad = ByteArray(32) { 0x7f }; repeat(3) { assertFalse(Ed25519.verify(bad, msg, sa)) }   // chave inválida nunca vira "ok" por cache
        repeat(200) { Ed25519.generate().let { k -> assertTrue(Ed25519.verify(k.pub, msg, Ed25519.sign(k.seed, msg))) } }  // passa do limite do cache
    }
}
