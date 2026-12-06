/* JNI do Lua — carregado SÓ no processo isolado. NÃO COMPILADO AQUI (precisa do NDK).
 * Resultado devolvido como byte[] (big-endian):
 *   i32 code | i32 status | i64 instr | i32 cpuMs | i64 peakMem | i32 dbCalls | blk err | blk headers | blk body | blk log
 *   blk = i32 len + bytes
 */
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "../vlua/vlua.h"

#define FN(name) Java_com_vagalun_functionslab_sandbox_NativeLua_##name

typedef struct { JNIEnv *env; jobject host; jmethodID mid; } jhost;

static int host_db_exec(void *ud, const unsigned char *sql, size_t sl, const unsigned char *p, size_t pl, unsigned char **out, size_t *ol) {
  jhost *h = (jhost *)ud; JNIEnv *env = h->env;
  jbyteArray js = (*env)->NewByteArray(env, (jsize)sl), jp = (*env)->NewByteArray(env, (jsize)pl);
  if (!js || !jp) { (*env)->ExceptionClear(env); return -1; }
  (*env)->SetByteArrayRegion(env, js, 0, (jsize)sl, (const jbyte *)sql);
  if (pl) (*env)->SetByteArrayRegion(env, jp, 0, (jsize)pl, (const jbyte *)p);
  jbyteArray r = (jbyteArray)(*env)->CallObjectMethod(env, h->host, h->mid, js, jp);
  (*env)->DeleteLocalRef(env, js); (*env)->DeleteLocalRef(env, jp);
  if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); return -1; }   /* ex.: DeadObjectException do Binder */
  if (!r) return -1;
  jsize n = (*env)->GetArrayLength(env, r);
  unsigned char *buf = (unsigned char *)malloc(n ? (size_t)n : 1);
  if (!buf) { (*env)->DeleteLocalRef(env, r); return -1; }
  (*env)->GetByteArrayRegion(env, r, 0, n, (jbyte *)buf);
  (*env)->DeleteLocalRef(env, r);
  *out = buf; *ol = (size_t)n; return 0;
}

static char *jstr(JNIEnv *env, jstring s) { if (!s) return strdup(""); const char *u = (*env)->GetStringUTFChars(env, s, NULL); char *c = strdup(u ? u : ""); (*env)->ReleaseStringUTFChars(env, s, u); return c; }

static void put32(unsigned char *p, uint32_t v) { p[0] = (unsigned char)(v >> 24); p[1] = (unsigned char)(v >> 16); p[2] = (unsigned char)(v >> 8); p[3] = (unsigned char)v; }
static void put64(unsigned char *p, uint64_t v) { put32(p, (uint32_t)(v >> 32)); put32(p + 4, (uint32_t)v); }

JNIEXPORT jbyteArray JNICALL FN(run)(JNIEnv *env, jclass cls, jbyteArray code, jstring method, jstring path, jstring query, jstring headers,
                                    jbyteArray body, jlongArray limits, jlong nowMs, jobject host) {
  (void)cls;
  jlong lv[8]; (*env)->GetLongArrayRegion(env, limits, 0, 8, lv);
  vlua_limits lim = { lv[0], (size_t)lv[1], (int)lv[2], (int)lv[3], (size_t)lv[4], lv[5], (size_t)lv[6], (size_t)lv[7] };
  jsize cl = (*env)->GetArrayLength(env, code), bl = (*env)->GetArrayLength(env, body);
  char *cbuf = (char *)malloc((size_t)cl + 1); unsigned char *bbuf = (unsigned char *)malloc((size_t)bl + 1);
  (*env)->GetByteArrayRegion(env, code, 0, cl, (jbyte *)cbuf); (*env)->GetByteArrayRegion(env, body, 0, bl, (jbyte *)bbuf);
  char *m = jstr(env, method), *p = jstr(env, path), *q = jstr(env, query), *h = jstr(env, headers);

  jclass hc = (*env)->GetObjectClass(env, host);
  jmethodID mid = (*env)->GetMethodID(env, hc, "exec", "([B[B)[B");
  jbyteArray ret = NULL;
  if (mid) {
    jhost jh = { env, host, mid };
    vlua_host vh = { &jh, host_db_exec };
    vlua_request rq = { cbuf, (size_t)cl, m, p, q, h, bbuf, (size_t)bl, (long long)nowMs };
    vlua_result r; vlua_run(&rq, &lim, &vh, &r);
    size_t el = strlen(r.err), hl = r.headers ? strlen(r.headers) : 0;
    size_t total = 4 + 4 + 8 + 4 + 8 + 4 + (4 + el) + (4 + hl) + (4 + r.body_len) + (4 + r.log_len);
    unsigned char *o = (unsigned char *)malloc(total), *w = o;
    put32(w, (uint32_t)r.code); w += 4; put32(w, (uint32_t)r.status); w += 4; put64(w, (uint64_t)r.instr); w += 8;
    put32(w, (uint32_t)r.cpu_ms); w += 4; put64(w, (uint64_t)r.peak_mem); w += 8; put32(w, (uint32_t)r.db_calls); w += 4;
    put32(w, (uint32_t)el); w += 4; memcpy(w, r.err, el); w += el;
    put32(w, (uint32_t)hl); w += 4; if (hl) memcpy(w, r.headers, hl); w += hl;
    put32(w, (uint32_t)r.body_len); w += 4; if (r.body_len) memcpy(w, r.body, r.body_len); w += r.body_len;
    put32(w, (uint32_t)r.log_len); w += 4; if (r.log_len) memcpy(w, r.log, r.log_len); w += r.log_len;
    ret = (*env)->NewByteArray(env, (jsize)total);
    if (ret) (*env)->SetByteArrayRegion(env, ret, 0, (jsize)total, (const jbyte *)o);
    free(o); vlua_result_free(&r);
  }
  free(cbuf); free(bbuf); free(m); free(p); free(q); free(h);
  return ret;
}
JNIEXPORT jstring JNICALL FN(buildInfo)(JNIEnv *env, jclass cls) {
  (void)cls;
#ifdef __OPTIMIZE__
  return (*env)->NewStringUTF(env, "nativo OTIMIZADO (-O" "2) " __VERSION__);
#else
  return (*env)->NewStringUTF(env, "nativo SEM otimização (-O0): medições de CPU ficam ~5x piores " __VERSION__);
#endif
}
JNIEXPORT void JNICALL FN(requestAbort)(JNIEnv *env, jclass cls) { (void)env; (void)cls; vlua_request_abort(); }
