package com.vagalun.functionslab.db

/** Ponte JNI para libvdb (NÃO COMPILADO AQUI). Só é carregada no processo :db. */
object NativeDb {
    init { System.loadLibrary("vdb") }
    @JvmStatic external fun open(path: String, quotaBytes: Long, maxRows: Int, maxResultBytes: Int): Long
    @JvmStatic external fun lastError(): String
    @JvmStatic external fun close(h: Long)
    @JvmStatic external fun exec(h: Long, sql: ByteArray, params: ByteArray, deadlineMs: Long): ByteArray
    @JvmStatic external fun reset(h: Long)
    @JvmStatic external fun checkpoint(h: Long)
    @JvmStatic external fun backup(h: Long, dest: String): Int
    @JvmStatic external fun integrity(h: Long): String
    @JvmStatic external fun verifyFile(path: String): String
    @JvmStatic external fun stats(h: Long): LongArray
    /** "" aplicada, "skip" já aplicada, senão a mensagem de erro */
    @JvmStatic external fun migrate(h: Long, sql: String, version: Long): String
    @JvmStatic external fun requestAbort()
}
