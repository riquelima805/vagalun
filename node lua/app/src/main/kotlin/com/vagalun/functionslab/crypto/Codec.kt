package com.vagalun.functionslab.crypto

import java.security.MessageDigest

object Hex {
    private const val D = "0123456789abcdef"
    fun encode(b: ByteArray): String { val sb = StringBuilder(b.size * 2); for (x in b) { sb.append(D[(x.toInt() shr 4) and 15]); sb.append(D[x.toInt() and 15]) }; return sb.toString() }
}

object Sha256 {
    fun bytes(d: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(d)
    fun hex(d: ByteArray): String = Hex.encode(bytes(d))
    fun hex(s: String): String = hex(s.toByteArray(Charsets.UTF_8))
}

object Base58 {
    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    private val INDEX = IntArray(128) { -1 }.also { for (i in ALPHABET.indices) it[ALPHABET[i].code] = i }

    fun encode(input: ByteArray): String {
        if (input.isEmpty()) return ""
        var zeros = 0
        while (zeros < input.size && input[zeros].toInt() == 0) zeros++
        val copy = input.copyOf()
        val out = CharArray(copy.size * 2)
        var j = out.size
        var start = zeros
        while (start < copy.size) {
            var rem = 0
            for (i in start until copy.size) {
                val v = rem * 256 + (copy[i].toInt() and 0xFF)
                copy[i] = (v / 58).toByte(); rem = v % 58
            }
            if (copy[start].toInt() == 0) start++
            out[--j] = ALPHABET[rem]
        }
        while (j < out.size && out[j] == ALPHABET[0]) j++
        repeat(zeros) { out[--j] = ALPHABET[0] }
        return String(out, j, out.size - j)
    }

    /** null se houver caractere inválido. */
    fun decode(s: String): ByteArray? {
        if (s.isEmpty()) return ByteArray(0)
        val inp = ByteArray(s.length)
        for (i in s.indices) {
            val c = s[i].code
            val d = if (c < 128) INDEX[c] else -1
            if (d < 0) return null
            inp[i] = d.toByte()
        }
        var zeros = 0
        while (zeros < inp.size && inp[zeros].toInt() == 0) zeros++
        val out = ByteArray(s.length)
        var j = out.size
        var start = zeros
        while (start < inp.size) {
            var rem = 0
            for (i in start until inp.size) {
                val v = rem * 58 + (inp[i].toInt() and 0xFF)
                inp[i] = (v / 256).toByte(); rem = v % 256
            }
            if (inp[start].toInt() == 0) start++
            out[--j] = rem.toByte()
        }
        while (j < out.size && out[j].toInt() == 0) j++
        return ByteArray(zeros + (out.size - j)).also { System.arraycopy(out, j, it, zeros, out.size - j) }
    }
}
