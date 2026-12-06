package com.vagalun.functionslab

import com.vagalun.functionslab.sandbox.NativeResult
import com.vagalun.functionslab.sandbox.VL
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream

class NativeResultTest {
    @Test fun parses_the_layout_written_by_jni_lua_c() {
        // mesmo layout de jni/jni_lua.c: i32 code | i32 status | i64 instr | i32 cpuMs | i64 peakMem | i32 dbCalls | blk err | blk headers | blk body | blk log
        val bo = ByteArrayOutputStream(); val o = DataOutputStream(bo)
        o.writeInt(VL.OK); o.writeInt(200); o.writeLong(123456); o.writeInt(7); o.writeLong(2_000_000); o.writeInt(3)
        fun blk(s: String) { val b = s.toByteArray(); o.writeInt(b.size); o.write(b) }
        blk(""); blk("content-type\napplication/json\n"); blk("{\"a\":1}"); blk("log line\n")
        val r = NativeResult.parse(bo.toByteArray())
        assertEquals(VL.OK, r.code); assertEquals(200, r.status); assertEquals(123456L, r.instr); assertEquals(7, r.cpuMs)
        assertEquals(2_000_000L, r.peakMem); assertEquals(3, r.dbCalls)
        assertEquals("content-type\napplication/json\n", r.headers); assertEquals("{\"a\":1}", String(r.body)); assertEquals("log line\n", r.log)
    }
    @Test fun meta_roundtrip_carries_everything_but_the_body() {
        val r = NativeResult(VL.TIMEOUT, 0, 5_001_000, 20, 41_000, 1, "instruction limit exceeded", "", "x", "corpo".toByteArray())
        val back = NativeResult.decodeMeta(r.encodeMeta(), "corpo".toByteArray())
        assertEquals(VL.TIMEOUT, back.code); assertEquals("instruction limit exceeded", back.err); assertEquals(5_001_000L, back.instr)
        assertEquals("corpo", String(back.body)); assertEquals("x", back.log)
    }
    @Test fun host_fail_has_no_body() { val r = NativeResult.hostFail("boom"); assertEquals(VL.HOST_FAIL, r.code); assertEquals(0, r.body.size) }
}
