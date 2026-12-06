/* vl-host — executável nativo do nó Node.js do Functions Lab.
 * Faz o papel do "processo isolado (Lua) + processo :db" do app Android, num único processo CURTO por pedido:
 *   vl-host run        : abre o banco do cliente, roda o Lua na sandbox (vlua) e devolve o resultado
 *   vl-host backup     : snapshot consistente (API de backup online do SQLite)
 *   vl-host verify     : integrity_check de um arquivo (valida backup antes de restaurar)
 *   vl-host integrity  : integrity_check do banco do cliente
 *   vl-host migrate    : aplica migrações (tudo-ou-nada, por PRAGMA user_version)
 *   vl-host checkpoint : WAL checkpoint (TRUNCATE)
 * Entrada: 1 frame binário em stdin (little-endian, helpers de vwire.h). Saída: 1 frame em stdout. Sem estado entre chamadas.
 * Limites do sistema operacional por cima dos limites do Lua: RLIMIT_AS / CPU / NOFILE / FSIZE e um relógio SIGALRM. */
#define _GNU_SOURCE
#include "vlua/vlua.h"
#include "vdb/vdb.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <time.h>
#include <limits.h>
#include <libgen.h>
#include <sys/resource.h>
#include <sys/time.h>

static vdb *g_db;
static long long g_max_ms, g_t0_ms;
static volatile sig_atomic_t g_alarms;

static long long now_ms_mono(void) { struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000; }

static void on_alarm(int s) { (void)s; if (++g_alarms == 1) { vlua_request_abort(); vdb_request_abort(); } else _exit(124); }

static char *dupn(const unsigned char *p, size_t n) { char *c = (char *)malloc(n + 1); if (!c) exit(70); if (n) memcpy(c, p, n); c[n] = 0; return c; }

/* Caminho canônico (SQLITE_OPEN_NOFOLLOW recusa links). O arquivo pode não existir ainda: resolve o diretório. */
static char *canon(const char *path) {
  char buf[PATH_MAX], d[PATH_MAX], b[PATH_MAX], out[PATH_MAX * 2];
  if (realpath(path, buf)) return strdup(buf);
  strncpy(d, path, sizeof d - 1); d[sizeof d - 1] = 0; strncpy(b, path, sizeof b - 1); b[sizeof b - 1] = 0;
  char *dir = dirname(d), *base = basename(b);
  if (!realpath(dir, buf)) return strdup(path);
  snprintf(out, sizeof out, "%s/%s", buf, base); return strdup(out);
}

static unsigned char *read_stdin(size_t *n) {
  size_t cap = 1 << 16, len = 0; unsigned char *p = (unsigned char *)malloc(cap);
  for (;;) {
    if (len == cap) { cap *= 2; p = (unsigned char *)realloc(p, cap); if (!p) exit(70); }
    ssize_t r = read(0, p + len, cap - len); if (r <= 0) break; len += (size_t)r;
  }
  *n = len; return p;
}
static void emit(vbuf *b) { fwrite(b->p, 1, b->len, stdout); fflush(stdout); }

static int host_exec(void *ud, const unsigned char *sql, size_t sl, const unsigned char *p, size_t pl, unsigned char **out, size_t *ol) {
  (void)ud; long long left = g_max_ms - (now_ms_mono() - g_t0_ms); if (left < 1) left = 1;
  vbuf b; vdb_exec(g_db, sql, sl, p, pl, left, &b);
  *out = b.p; *ol = b.len; return 0;
}

static void limits_os(long long as_mb, long long max_ms, long long fsize) {
  struct rlimit r;
  if (as_mb > 0) { r.rlim_cur = r.rlim_max = (rlim_t)as_mb << 20; setrlimit(RLIMIT_AS, &r); }
  r.rlim_cur = r.rlim_max = (rlim_t)(max_ms / 1000 + 3); setrlimit(RLIMIT_CPU, &r);
  r.rlim_cur = r.rlim_max = 64; setrlimit(RLIMIT_NOFILE, &r);
  if (fsize > 0) { r.rlim_cur = r.rlim_max = (rlim_t)fsize; setrlimit(RLIMIT_FSIZE, &r); signal(SIGXFSZ, SIG_IGN); }
  r.rlim_cur = r.rlim_max = 0; setrlimit(RLIMIT_CORE, &r);
}

static int cmd_run(vrd *in) {
  size_t n; const unsigned char *t;
  t = vr_str(in, &n); char *dbp = dupn(t, n);
  long long quota = vr_i64(in); long long L[8]; for (int i = 0; i < 8; i++) L[i] = vr_i64(in);
  long long now_ms = vr_i64(in), as_mb = vr_i64(in);
  t = vr_str(in, &n); char *method = dupn(t, n); t = vr_str(in, &n); char *path = dupn(t, n);
  t = vr_str(in, &n); char *query = dupn(t, n); t = vr_str(in, &n); char *headers = dupn(t, n);
  size_t cl; const unsigned char *code = vr_str(in, &cl); size_t bl; const unsigned char *body = vr_str(in, &bl);
  if (in->err) return 2;
  g_max_ms = L[2]; g_t0_ms = now_ms_mono();
  limits_os(as_mb, g_max_ms, quota * 2 + (16 << 20));
  struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_handler = on_alarm; sigaction(SIGALRM, &sa, NULL);
  struct itimerval it; long long first = g_max_ms + 300;
  it.it_value.tv_sec = first / 1000; it.it_value.tv_usec = (first % 1000) * 1000; it.it_interval.tv_sec = 0; it.it_interval.tv_usec = 300000;
  setitimer(ITIMER_REAL, &it, NULL);

  char *cp = canon(dbp); char err[256]; err[0] = 0;
  g_db = vdb_open(cp, quota, 10000, 512 * 1024, err, sizeof err);
  vbuf o; vb_init(&o);
  if (!g_db) {
    vb_u32(&o, VL_HOST_FAIL); vb_u32(&o, 500); vb_i64(&o, 0); vb_i64(&o, 0); vb_i64(&o, 0); vb_u32(&o, 0); vb_i64(&o, 0); vb_i64(&o, 0);
    char m[300]; snprintf(m, sizeof m, "db open: %s", err); vb_str(&o, m, strlen(m)); vb_str(&o, "", 0); vb_str(&o, "", 0); vb_str(&o, "", 0);
    emit(&o); return 0;
  }
  long long r0 = 0, w0 = 0, b0 = 0, r1 = 0, w1 = 0; vdb_stats(g_db, &r0, &w0, &b0);
  vlua_limits lim = { L[0], (size_t)L[1], (int)L[2], (int)L[3], (size_t)L[4], L[5], (size_t)L[6], (size_t)L[7] };
  vlua_host host = { NULL, host_exec };
  vlua_request rq = { (const char *)code, cl, method, path, query, headers, body, bl, now_ms };
  vlua_result r; vlua_run(&rq, &lim, &host, &r);
  vdb_reset(g_db);                 /* transação aberta por script abortado => ROLLBACK */
  vdb_stats(g_db, &r1, &w1, &b0);
  vb_u32(&o, (uint32_t)r.code); vb_u32(&o, (uint32_t)r.status); vb_i64(&o, r.instr); vb_i64(&o, r.cpu_ms); vb_i64(&o, (long long)r.peak_mem);
  vb_u32(&o, (uint32_t)r.db_calls); vb_i64(&o, r1 - r0); vb_i64(&o, w1 - w0);
  vb_str(&o, r.err, strlen(r.err)); vb_str(&o, r.headers ? r.headers : "", r.headers ? strlen(r.headers) : 0);
  vb_str(&o, r.body, r.body_len); vb_str(&o, r.log ? r.log : "", r.log_len);
  setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 0}}, NULL);
  vdb_close(g_db);                 /* checkpoint WAL ao fechar a última conexão */
  emit(&o); vb_free(&o); vlua_result_free(&r);
  return 0;
}

static void reply_str(const char *s) { vbuf o; vb_init(&o); vb_str(&o, s, strlen(s)); emit(&o); vb_free(&o); }

static int cmd_backup(vrd *in) {
  size_t n; const unsigned char *t = vr_str(in, &n); char *dbp = dupn(t, n); long long quota = vr_i64(in);
  t = vr_str(in, &n); char *dest = dupn(t, n); if (in->err) return 2;
  char *cp = canon(dbp), err[256] = ""; vdb *d = vdb_open(cp, quota, 10000, 512 * 1024, err, sizeof err);
  if (!d) { char m[300]; snprintf(m, sizeof m, "open: %s", err); reply_str(m); return 0; }
  int r = vdb_backup(d, dest, err, sizeof err); vdb_close(d);
  if (r == 0) reply_str(""); else { char m[300]; snprintf(m, sizeof m, "%s", err[0] ? err : "backup failed"); reply_str(m); }
  return 0;
}
static int cmd_verify(vrd *in) {
  size_t n; const unsigned char *t = vr_str(in, &n); char *p = dupn(t, n); if (in->err) return 2;
  char *cp = canon(p), out[512] = ""; int r = vdb_verify_file(cp, out, sizeof out);
  char full[560]; snprintf(full, sizeof full, "%s%s", r == 0 ? "ok" : "FAIL: ", r == 0 ? "" : out); reply_str(full); return 0;
}
static int cmd_integrity(vrd *in) {
  size_t n; const unsigned char *t = vr_str(in, &n); char *p = dupn(t, n); long long quota = vr_i64(in); if (in->err) return 2;
  char *cp = canon(p), err[256] = ""; vdb *d = vdb_open(cp, quota, 10000, 512 * 1024, err, sizeof err);
  if (!d) { char m[300]; snprintf(m, sizeof m, "FAIL: open: %s", err); reply_str(m); return 0; }
  char out[512] = ""; int r = vdb_integrity(d, out, sizeof out); vdb_close(d);
  char full[560]; snprintf(full, sizeof full, "%s%s", r == 0 ? "ok" : "FAIL: ", r == 0 ? "" : out); reply_str(full); return 0;
}
static int cmd_checkpoint(vrd *in) {
  size_t n; const unsigned char *t = vr_str(in, &n); char *p = dupn(t, n); long long quota = vr_i64(in); if (in->err) return 2;
  char *cp = canon(p), err[256] = ""; vdb *d = vdb_open(cp, quota, 10000, 512 * 1024, err, sizeof err);
  if (d) { vdb_checkpoint(d); vdb_close(d); } reply_str(d ? "" : err); return 0;
}
static int cmd_migrate(vrd *in) {
  size_t n; const unsigned char *t = vr_str(in, &n); char *p = dupn(t, n); long long quota = vr_i64(in); uint32_t cnt = vr_u32(in);
  if (in->err) return 2;
  char *cp = canon(p), err[256] = ""; vdb *d = vdb_open(cp, quota, 10000, 512 * 1024, err, sizeof err);
  if (!d) { char m[300]; snprintf(m, sizeof m, "open: %s", err); reply_str(m); return 0; }
  char res[300] = "";
  for (uint32_t i = 0; i < cnt && !res[0]; i++) {
    long long ver = vr_i64(in); size_t sl; const unsigned char *s = vr_str(in, &sl); if (in->err) { snprintf(res, sizeof res, "frame inválido"); break; }
    char *sql = dupn(s, sl); long long cur = 0; err[0] = 0;
    int r = vdb_migrate(d, sql, ver, err, sizeof err, &cur); free(sql);
    if (r < 0) snprintf(res, sizeof res, "versão %lld: %s", ver, err[0] ? err : "migration failed");
  }
  vdb_close(d); reply_str(res); return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "uso: vl-host run|backup|verify|integrity|migrate|checkpoint < frame\n"); return 64; }
  if (strcmp(argv[1], "selftest") == 0) { printf("vl-host ok\n"); return 0; }
  size_t n; unsigned char *buf = read_stdin(&n); vrd in; vr_init(&in, buf, n);
  if (!strcmp(argv[1], "run")) return cmd_run(&in);
  if (!strcmp(argv[1], "backup")) return cmd_backup(&in);
  if (!strcmp(argv[1], "verify")) return cmd_verify(&in);
  if (!strcmp(argv[1], "integrity")) return cmd_integrity(&in);
  if (!strcmp(argv[1], "migrate")) return cmd_migrate(&in);
  if (!strcmp(argv[1], "checkpoint")) return cmd_checkpoint(&in);
  return 64;
}
