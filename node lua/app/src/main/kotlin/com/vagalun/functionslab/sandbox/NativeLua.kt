package com.vagalun.functionslab.sandbox

import com.vagalun.functionslab.ipc.IDbSession
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer

/** Ponte JNI para libvlua (NÃO COMPILADO AQUI; o nome da função C depende deste pacote/objeto). */
object NativeLua {
    init { System.loadLibrary("vlua") }
    /** limits = [maxInstr, maxMem, maxMs, maxDbCalls, maxRespBody, patternBudget, maxLog, maxStr] */
    @JvmStatic external fun run(code: ByteArray, method: String, path: String, query: String, headers: String, body: ByteArray,
                                limits: LongArray, nowMs: Long, host: DbHost): ByteArray?
    @JvmStatic external fun buildInfo(): String
    @JvmStatic external fun requestAbort()
}

/** Chamado de dentro do C. O nome e a assinatura (exec: ([B[B)[B) são usados por GetMethodID: não renomear. */
class DbHost(private val session: IDbSession) {
    fun exec(sql: ByteArray, params: ByteArray): ByteArray? = try { session.exec(sql, params) } catch (_: Exception) { null }
}

/** Códigos do C (vlua.h). */
object VL { const val OK = 0; const val SCRIPT_ERROR = 1; const val TIMEOUT = 2; const val OOM = 3; const val QUOTA = 4; const val SANDBOX = 5; const val HOST_FAIL = 6 }

class NativeResult(
    val code: Int, val status: Int, val instr: Long, val cpuMs: Int, val peakMem: Long, val dbCalls: Int,
    val err: String, val headers: String, val log: String, val body: ByteArray
) {
    /** Metadados que atravessam o Binder (o corpo vai pelo pipe). */
    fun encodeMeta(): ByteArray {
        val bo = ByteArrayOutputStream(); val o = DataOutputStream(bo)
        o.writeInt(code); o.writeInt(status); o.writeLong(instr); o.writeInt(cpuMs); o.writeLong(peakMem); o.writeInt(dbCalls)
        for (s in listOf(err, headers, log)) { val b = s.toByteArray(Charsets.UTF_8); o.writeInt(b.size); o.write(b) }
        o.writeInt(body.size)
        return bo.toByteArray()
    }

    companion object {
        /** Formato do JNI: code,status,instr,cpuMs,peakMem,dbCalls, blk err, blk headers, blk body, blk log. */
        fun parse(raw: ByteArray): NativeResult {
            val b = ByteBuffer.wrap(raw)
            val code = b.int; val status = b.int; val instr = b.long; val cpu = b.int; val peak = b.long; val calls = b.int
            fun blk(): ByteArray { val n = b.int; val a = ByteArray(n); b.get(a); return a }
            val err = String(blk(), Charsets.UTF_8); val hdr = String(blk(), Charsets.UTF_8); val body = blk(); val log = String(blk(), Charsets.UTF_8)
            return NativeResult(code, status, instr, cpu, peak, calls, err, hdr, log, body)
        }
        fun hostFail(msg: String) = NativeResult(VL.HOST_FAIL, 0, 0, 0, 0, 0, msg, "", "", ByteArray(0))

        /** Lado do processo principal: o corpo chega separado. */
        fun decodeMeta(meta: ByteArray, body: ByteArray): NativeResult {
            val i = DataInputStream(meta.inputStream())
            val code = i.readInt(); val status = i.readInt(); val instr = i.readLong(); val cpu = i.readInt(); val peak = i.readLong(); val calls = i.readInt()
            fun str(): String { val n = i.readInt(); val a = ByteArray(n); i.readFully(a); return String(a, Charsets.UTF_8) }
            val err = str(); val hdr = str(); val log = str()
            return NativeResult(code, status, instr, cpu, peak, calls, err, hdr, log, body)
        }
    }
}
