/* JNI do banco — carregado SÓ no processo :db. NÃO COMPILADO AQUI (precisa do NDK): validar no M2 em aparelho. */
#include <jni.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../vdb/vdb.h"

#define FN(name) Java_com_vagalun_functionslab_db_NativeDb_##name
static __thread char g_last_err[256];

static char *jstr(JNIEnv *env, jstring s) { const char *u = (*env)->GetStringUTFChars(env, s, NULL); char *c = strdup(u ? u : ""); (*env)->ReleaseStringUTFChars(env, s, u); return c; }
static jbyteArray to_jarr(JNIEnv *env, const unsigned char *p, size_t n) {
  jbyteArray a = (*env)->NewByteArray(env, (jsize)n);
  if (a && n) (*env)->SetByteArrayRegion(env, a, 0, (jsize)n, (const jbyte *)p);
  return a;
}

JNIEXPORT jlong JNICALL FN(open)(JNIEnv *env, jclass c, jstring path, jlong quota, jint maxRows, jint maxResultBytes) {
  (void)c; char *p = jstr(env, path);
  vdb *d = vdb_open(p, quota, maxRows, (size_t)maxResultBytes, g_last_err, sizeof g_last_err);
  free(p); return (jlong)(intptr_t)d;
}
JNIEXPORT jstring JNICALL FN(lastError)(JNIEnv *env, jclass c) { (void)c; return (*env)->NewStringUTF(env, g_last_err); }
JNIEXPORT void JNICALL FN(close)(JNIEnv *env, jclass c, jlong h) { (void)env; (void)c; vdb_close((vdb *)(intptr_t)h); }

JNIEXPORT jbyteArray JNICALL FN(exec)(JNIEnv *env, jclass c, jlong h, jbyteArray sql, jbyteArray params, jlong deadlineMs) {
  (void)c;
  jsize sl = (*env)->GetArrayLength(env, sql), pl = (*env)->GetArrayLength(env, params);
  jbyte *s = (*env)->GetByteArrayElements(env, sql, NULL), *p = (*env)->GetByteArrayElements(env, params, NULL);
  vbuf out; vdb_exec((vdb *)(intptr_t)h, (const unsigned char *)s, (size_t)sl, (const unsigned char *)p, (size_t)pl, deadlineMs, &out);
  (*env)->ReleaseByteArrayElements(env, sql, s, JNI_ABORT); (*env)->ReleaseByteArrayElements(env, params, p, JNI_ABORT);
  jbyteArray r = to_jarr(env, out.p, out.len); vb_free(&out); return r;
}
JNIEXPORT void JNICALL FN(reset)(JNIEnv *env, jclass c, jlong h) { (void)env; (void)c; vdb_reset((vdb *)(intptr_t)h); }
JNIEXPORT void JNICALL FN(checkpoint)(JNIEnv *env, jclass c, jlong h) { (void)env; (void)c; vdb_checkpoint((vdb *)(intptr_t)h); }
JNIEXPORT jint JNICALL FN(backup)(JNIEnv *env, jclass c, jlong h, jstring dest) {
  (void)c; char *p = jstr(env, dest); int r = vdb_backup((vdb *)(intptr_t)h, p, g_last_err, sizeof g_last_err); free(p); return r;
}
JNIEXPORT jstring JNICALL FN(integrity)(JNIEnv *env, jclass c, jlong h) {
  (void)c; char out[512]; int r = vdb_integrity((vdb *)(intptr_t)h, out, sizeof out);
  char full[560]; snprintf(full, sizeof full, "%s%s", r == 0 ? "ok" : "FAIL: ", r == 0 ? "" : out); return (*env)->NewStringUTF(env, full);
}
JNIEXPORT jstring JNICALL FN(verifyFile)(JNIEnv *env, jclass c, jstring path) {
  (void)c; char *p = jstr(env, path); char out[512]; int r = vdb_verify_file(p, out, sizeof out); free(p);
  char full[560]; snprintf(full, sizeof full, "%s%s", r == 0 ? "ok" : "FAIL: ", r == 0 ? "" : out); return (*env)->NewStringUTF(env, full);
}
JNIEXPORT jlongArray JNICALL FN(stats)(JNIEnv *env, jclass c, jlong h) {
  (void)c; long long r = 0, w = 0, b = 0; vdb_stats((vdb *)(intptr_t)h, &r, &w, &b);
  jlong v[3] = { r, w, b }; jlongArray a = (*env)->NewLongArray(env, 3); (*env)->SetLongArrayRegion(env, a, 0, 3, v); return a;
}
/* retorna "" (aplicada), "skip" (já aplicada) ou a mensagem de erro */
JNIEXPORT jstring JNICALL FN(migrate)(JNIEnv *env, jclass c, jlong h, jstring sql, jlong version) {
  (void)c; char *s = jstr(env, sql); char err[256]; err[0] = 0; long long cur = 0;
  int r = vdb_migrate((vdb *)(intptr_t)h, s, version, err, sizeof err, &cur); free(s);
  return (*env)->NewStringUTF(env, r == 0 ? "" : r == 1 ? "skip" : (err[0] ? err : "migration failed"));
}
JNIEXPORT void JNICALL FN(requestAbort)(JNIEnv *env, jclass c) { (void)env; (void)c; vdb_request_abort(); }
