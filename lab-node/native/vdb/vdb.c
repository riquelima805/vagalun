#include "vdb.h"
#include "../third_party/sqlite/sqlite3.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define PAGE_SIZE_BYTES 4096

struct vdb {
  sqlite3 *db;
  long long deadline_ns;      /* absoluto (monotônico), 0 = sem prazo */
  int violation;              /* authorizer negou algo */
  char vmsg[160];
  int max_rows;
  size_t max_result_bytes;
  long long reads, writes;
  long long quota_bytes;
};

static volatile int g_abort = 0;
void vdb_request_abort(void) { g_abort = 1; }

static long long now_ns(void) { struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec; }

/* ---------- authorizer ---------- */
static int pragma_allowed(const char *n) {
  static const char *ok[] = { "user_version", "table_info", "table_xinfo", "table_list", "index_list", "index_info",
                              "index_xinfo", "foreign_key_list", "data_version", "quick_check", NULL };
  if (!n) return 0;
  for (int i = 0; ok[i]; i++) if (strcasecmp(n, ok[i]) == 0) return 1;
  return 0;
}
static int deny(vdb *d, const char *what, const char *arg) {
  d->violation = 1;
  snprintf(d->vmsg, sizeof d->vmsg, "forbidden: %s%s%s", what, arg ? " " : "", arg ? arg : "");
  return SQLITE_DENY;
}
static int authorizer(void *ud, int action, const char *a1, const char *a2, const char *dbname, const char *trig) {
  vdb *d = (vdb *)ud; (void)dbname; (void)trig;
  switch (action) {
    case SQLITE_ATTACH: return deny(d, "ATTACH", NULL);
    case SQLITE_DETACH: return deny(d, "DETACH", NULL);
    case SQLITE_PRAGMA: if (!pragma_allowed(a1)) return deny(d, "PRAGMA", a1); return SQLITE_OK;
    case SQLITE_FUNCTION:
      if (a2 && (strcasecmp(a2, "load_extension") == 0 || strcasecmp(a2, "fts3_tokenizer") == 0)) return deny(d, "function", a2);
      return SQLITE_OK;
    case SQLITE_CREATE_VTABLE:
    case SQLITE_DROP_VTABLE:
      if (!a2 || strcasecmp(a2, "fts5") != 0) return deny(d, "virtual table module", a2);
      return SQLITE_OK;
    case SQLITE_INSERT: case SQLITE_UPDATE: case SQLITE_DELETE:
    case SQLITE_CREATE_TABLE: case SQLITE_DROP_TABLE: case SQLITE_ALTER_TABLE:
      /* DDL grava em sqlite_master internamente (o authorizer é consultado); escrita DIRETA nela já é barrada pelo modo
       * DEFENSIVE do SQLite. Aqui só negamos as demais tabelas internas. */
      if (a1 && strncasecmp(a1, "sqlite_", 7) == 0 && strcasecmp(a1, "sqlite_sequence") != 0 && strcasecmp(a1, "sqlite_master") != 0 &&
          strcasecmp(a1, "sqlite_schema") != 0 && strcasecmp(a1, "sqlite_temp_master") != 0 && strcasecmp(a1, "sqlite_temp_schema") != 0)
        return deny(d, "write to", a1);
      return SQLITE_OK;
    default: return SQLITE_OK;
  }
}
static int progress(void *ud) {
  vdb *d = (vdb *)ud;
  if (g_abort) return 1;
  if (d->deadline_ns && now_ns() > d->deadline_ns) return 1;
  return 0;
}

/* ---------- abrir / fechar ---------- */
static int run_sql(sqlite3 *db, const char *sql, char *err, size_t errlen) {
  char *m = NULL;
  int rc = sqlite3_exec(db, sql, NULL, NULL, &m);
  if (rc != SQLITE_OK) { if (err) snprintf(err, errlen, "%s: %s", sql, m ? m : sqlite3_errstr(rc)); sqlite3_free(m); return rc; }
  return 0;
}

vdb *vdb_open(const char *path, long long quota_bytes, int max_rows, size_t max_result_bytes, char *err, size_t errlen) {
  static int global_init = 0;
  if (!global_init) {
    sqlite3_soft_heap_limit64(32LL * 1024 * 1024);
    sqlite3_hard_heap_limit64(64LL * 1024 * 1024);
    global_init = 1;
  }
  vdb *d = (vdb *)calloc(1, sizeof *d);
  if (!d) { snprintf(err, errlen, "sem memória"); return NULL; }
  d->max_rows = max_rows > 0 ? max_rows : 10000;
  d->max_result_bytes = max_result_bytes ? max_result_bytes : 512 * 1024;
  d->quota_bytes = quota_bytes;
  int rc = sqlite3_open_v2(path, &d->db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX | SQLITE_OPEN_NOFOLLOW, NULL);
  if (rc != SQLITE_OK) { snprintf(err, errlen, "open: %s", d->db ? sqlite3_errmsg(d->db) : sqlite3_errstr(rc)); if (d->db) sqlite3_close(d->db); free(d); return NULL; }
  sqlite3 *db = d->db;
  /* endurecimento */
  sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, 0, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DML, 0, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DDL, 0, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, 1, NULL);
  sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FTS3_TOKENIZER, 0, NULL);
  sqlite3_busy_timeout(db, 2000);
  char buf[160];
  if (run_sql(db, "PRAGMA journal_mode=WAL", err, errlen)) goto fail;
  if (run_sql(db, "PRAGMA synchronous=NORMAL", err, errlen)) goto fail;
  if (run_sql(db, "PRAGMA foreign_keys=ON", err, errlen)) goto fail;
  if (run_sql(db, "PRAGMA cache_size=-2000", err, errlen)) goto fail;
  if (run_sql(db, "PRAGMA wal_autocheckpoint=500", err, errlen)) goto fail;
  if (run_sql(db, "PRAGMA journal_size_limit=4194304", err, errlen)) goto fail;
  if (quota_bytes > 0) {
    snprintf(buf, sizeof buf, "PRAGMA max_page_count=%lld", quota_bytes / PAGE_SIZE_BYTES);
    if (run_sql(db, buf, err, errlen)) goto fail;
  }
  /* tabela kv padrão (a API kv do Lua é só açúcar sobre ela) */
  if (run_sql(db, "CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v) WITHOUT ROWID", err, errlen)) goto fail;
  /* limites por conexão */
  sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 1000000);
  sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, 65536);
  sqlite3_limit(db, SQLITE_LIMIT_COLUMN, 64);
  sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, 100);
  sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, 16);
  sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, 100000);
  sqlite3_limit(db, SQLITE_LIMIT_FUNCTION_ARG, 16);
  sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);
  sqlite3_limit(db, SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 256);
  sqlite3_limit(db, SQLITE_LIMIT_VARIABLE_NUMBER, 64);
  sqlite3_limit(db, SQLITE_LIMIT_TRIGGER_DEPTH, 8);
  sqlite3_limit(db, SQLITE_LIMIT_WORKER_THREADS, 0);
  /* só depois dos PRAGMAs de setup: ligar authorizer + progress */
  sqlite3_set_authorizer(db, authorizer, d);
  sqlite3_progress_handler(db, 2000, progress, d);
  return d;
fail:
  sqlite3_close(db); free(d); return NULL;
}

void vdb_close(vdb *d) {
  if (!d) return;
  sqlite3_set_authorizer(d->db, NULL, NULL);
  sqlite3_progress_handler(d->db, 0, NULL, NULL);
  sqlite3_close(d->db);
  free(d);
}

void vdb_reset(vdb *d) {
  if (!d || sqlite3_get_autocommit(d->db)) return;
  sqlite3_exec(d->db, "ROLLBACK", NULL, NULL, NULL);
}

void vdb_stats(vdb *d, long long *reads, long long *writes, long long *db_bytes) {
  if (reads) *reads = d->reads;
  if (writes) *writes = d->writes;
  if (db_bytes) {
    sqlite3_stmt *st; long long pc = 0, ps = PAGE_SIZE_BYTES;
    if (sqlite3_prepare_v2(d->db, "PRAGMA page_count", -1, &st, NULL) == SQLITE_OK) { if (sqlite3_step(st) == SQLITE_ROW) pc = sqlite3_column_int64(st, 0); sqlite3_finalize(st); }
    *db_bytes = pc * ps;
  }
}
void vdb_checkpoint(vdb *d) { sqlite3_wal_checkpoint_v2(d->db, NULL, SQLITE_CHECKPOINT_TRUNCATE, NULL, NULL); }

/* ---------- exec ---------- */
static int fail_wire(vbuf *out, int status, const char *msg) {
  out->len = 0; vb_u8(out, (uint8_t)status); vb_str(out, msg, strlen(msg)); return status;
}
static int map_rc(vdb *d, int rc, vbuf *out) {
  if (d->violation || (rc & 0xff) == SQLITE_AUTH) return fail_wire(out, VDB_ERR_FORBIDDEN, d->violation ? d->vmsg : "forbidden");
  switch (rc & 0xff) {
    case SQLITE_FULL: return fail_wire(out, VDB_ERR_FULL, "database quota exceeded");
    case SQLITE_INTERRUPT: return fail_wire(out, VDB_ERR_TIMEOUT, "query interrupted (time limit)");
    case SQLITE_TOOBIG: return fail_wire(out, VDB_ERR_LIMIT, "value too large");
    case SQLITE_NOMEM: return fail_wire(out, VDB_ERR_LIMIT, "sqlite out of memory");
    default: return fail_wire(out, VDB_ERR_SQL, sqlite3_errmsg(d->db));
  }
}

int vdb_exec(vdb *d, const unsigned char *sql, size_t sql_len, const unsigned char *params, size_t params_len, long long deadline_ms, vbuf *out) {
  vb_init(out);
  d->violation = 0;
  d->deadline_ns = deadline_ms > 0 ? now_ns() + deadline_ms * 1000000LL : 0;
  if (g_abort) { g_abort = 0; return fail_wire(out, VDB_ERR_TIMEOUT, "aborted"); }
  if (sql_len == 0 || sql_len > 65536) return fail_wire(out, VDB_ERR_SQL, "invalid SQL length");

  sqlite3_stmt *st = NULL; const char *tail = NULL;
  int rc = sqlite3_prepare_v2(d->db, (const char *)sql, (int)sql_len, &st, &tail);
  if (rc != SQLITE_OK) return map_rc(d, rc, out);
  if (!st) { out->len = 0; vb_u8(out, 0); vb_i64(out, 0); vb_i64(out, 0); vb_u32(out, 0); vb_u32(out, 0); return VDB_OK; }
  const char *end = (const char *)sql + sql_len;
  while (tail < end && (*tail == ' ' || *tail == '\t' || *tail == '\n' || *tail == '\r' || *tail == ';')) tail++;
  if (tail < end) { sqlite3_finalize(st); return fail_wire(out, VDB_ERR_SQL, "only one statement per call"); }

  /* parâmetros */
  vrd r; vr_init(&r, params, params_len);
  uint32_t np = params_len ? vr_u32(&r) : 0;
  if ((int)np != sqlite3_bind_parameter_count(st) || r.err) {
    sqlite3_finalize(st);
    char m[80]; snprintf(m, sizeof m, "expected %d parameters, got %u", sqlite3_bind_parameter_count(st), (unsigned)np);
    return fail_wire(out, VDB_ERR_SQL, m);
  }
  for (uint32_t i = 0; i < np; i++) {
    uint8_t tag = vr_u8(&r); size_t n; const unsigned char *b;
    switch (tag) {
      case VW_NULL: rc = sqlite3_bind_null(st, i + 1); break;
      case VW_INT:  rc = sqlite3_bind_int64(st, i + 1, vr_i64(&r)); break;
      case VW_REAL: rc = sqlite3_bind_double(st, i + 1, vr_f64(&r)); break;
      case VW_TEXT: b = vr_str(&r, &n); rc = r.err ? SQLITE_MISUSE : sqlite3_bind_text64(st, i + 1, (const char *)b, n, SQLITE_TRANSIENT, SQLITE_UTF8); break;
      case VW_BLOB: b = vr_str(&r, &n); rc = r.err ? SQLITE_MISUSE : sqlite3_bind_blob64(st, i + 1, b, n, SQLITE_TRANSIENT); break;
      default: rc = SQLITE_MISUSE; break;
    }
    if (rc != SQLITE_OK) { sqlite3_finalize(st); return fail_wire(out, VDB_ERR_SQL, "bad parameter"); }
  }

  int readonly = sqlite3_stmt_readonly(st);
  int ncols = sqlite3_column_count(st);
  long long changes_before = sqlite3_total_changes64(d->db);
  vbuf rows; vb_init(&rows);
  uint32_t nrows = 0; int status = VDB_OK;
  while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
    if ((int)nrows >= d->max_rows) { status = fail_wire(out, VDB_ERR_LIMIT, "too many rows"); goto done; }
    for (int c = 0; c < ncols; c++) {
      switch (sqlite3_column_type(st, c)) {
        case SQLITE_INTEGER: vb_u8(&rows, VW_INT); vb_i64(&rows, sqlite3_column_int64(st, c)); break;
        case SQLITE_FLOAT:   vb_u8(&rows, VW_REAL); vb_f64(&rows, sqlite3_column_double(st, c)); break;
        case SQLITE_TEXT:    vb_u8(&rows, VW_TEXT); vb_str(&rows, sqlite3_column_text(st, c), (size_t)sqlite3_column_bytes(st, c)); break;
        case SQLITE_BLOB:    vb_u8(&rows, VW_BLOB); vb_str(&rows, sqlite3_column_blob(st, c), (size_t)sqlite3_column_bytes(st, c)); break;
        default:             vb_u8(&rows, VW_NULL); break;
      }
    }
    nrows++;
    if (rows.oom || rows.len > d->max_result_bytes) { status = fail_wire(out, VDB_ERR_LIMIT, "result too large"); goto done; }
  }
  if (rc != SQLITE_DONE) { status = map_rc(d, rc, out); goto done; }

  out->len = 0;
  vb_u8(out, 0);
  vb_i64(out, readonly ? 0 : sqlite3_total_changes64(d->db) - changes_before);
  vb_i64(out, sqlite3_last_insert_rowid(d->db));
  vb_u32(out, (uint32_t)ncols);
  for (int c = 0; c < ncols; c++) { const char *nm = sqlite3_column_name(st, c); vb_str(out, nm ? nm : "", nm ? strlen(nm) : 0); }
  vb_u32(out, nrows);
  vb_bytes(out, rows.p, rows.len);
  if (out->oom) { status = fail_wire(out, VDB_ERR_LIMIT, "out of memory"); }
  else if (readonly) d->reads++; else d->writes++;
done:
  vb_free(&rows);
  sqlite3_finalize(st);
  return status;
}

/* ---------- backup / integridade ---------- */
int vdb_backup(vdb *d, const char *dest, char *err, size_t errlen) {
  sqlite3 *dst = NULL;
  int rc = sqlite3_open_v2(dest, &dst, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX, NULL);
  if (rc != SQLITE_OK) { snprintf(err, errlen, "backup open: %s", dst ? sqlite3_errmsg(dst) : sqlite3_errstr(rc)); if (dst) sqlite3_close(dst); return -1; }
  /* durante o backup o authorizer/progress do banco de origem não interferem (conexão destino é separada) */
  sqlite3_backup *b = sqlite3_backup_init(dst, "main", d->db, "main");
  if (!b) { snprintf(err, errlen, "backup init: %s", sqlite3_errmsg(dst)); sqlite3_close(dst); return -1; }
  int brc; int tries = 0;
  do { brc = sqlite3_backup_step(b, 256); if (brc == SQLITE_BUSY || brc == SQLITE_LOCKED) { sqlite3_sleep(25); if (++tries > 200) break; } } while (brc == SQLITE_OK || brc == SQLITE_BUSY || brc == SQLITE_LOCKED);
  sqlite3_backup_finish(b);
  if (brc != SQLITE_DONE) { snprintf(err, errlen, "backup step: %s", sqlite3_errstr(brc)); sqlite3_close(dst); return -1; }
  /* arquivo final autocontido (sem -wal) */
  sqlite3_exec(dst, "PRAGMA journal_mode=DELETE", NULL, NULL, NULL);
  sqlite3_close(dst);
  return 0;
}

static int integrity_on(sqlite3 *db, char *out, size_t outlen) {
  sqlite3_stmt *st;
  if (sqlite3_prepare_v2(db, "PRAGMA integrity_check", -1, &st, NULL) != SQLITE_OK) { snprintf(out, outlen, "%s", sqlite3_errmsg(db)); return -1; }
  int ok = 1; out[0] = 0; size_t used = 0;
  while (sqlite3_step(st) == SQLITE_ROW) {
    const char *t = (const char *)sqlite3_column_text(st, 0);
    if (!t) continue;
    if (strcmp(t, "ok") != 0) ok = 0;
    if (used + 1 < outlen) { int n = snprintf(out + used, outlen - used, "%s%s", used ? "; " : "", t); if (n > 0) used += (size_t)n; }
  }
  sqlite3_finalize(st);
  return ok ? 0 : -1;
}
int vdb_integrity(vdb *d, char *out, size_t outlen) {
  d->deadline_ns = 0;
  sqlite3_set_authorizer(d->db, NULL, NULL);          /* chamada interna do host: PRAGMA integrity_check não é permitido ao script */
  int r = integrity_on(d->db, out, outlen);
  sqlite3_set_authorizer(d->db, authorizer, d);
  return r;
}
int vdb_verify_file(const char *path, char *out, size_t outlen) {
  sqlite3 *db = NULL;
  int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX | SQLITE_OPEN_NOFOLLOW, NULL);
  if (rc != SQLITE_OK) { snprintf(out, outlen, "open: %s", db ? sqlite3_errmsg(db) : sqlite3_errstr(rc)); if (db) sqlite3_close(db); return -1; }
  int r = integrity_on(db, out, outlen);
  sqlite3_close(db);
  return r;
}

/* ---------- migrações ---------- */
int vdb_migrate(vdb *d, const char *sql, long long version, char *err, size_t errlen, long long *current_out) {
  sqlite3_stmt *st; long long cur = 0;
  d->violation = 0; d->deadline_ns = now_ns() + 10LL * 1000000000LL;
  if (sqlite3_prepare_v2(d->db, "PRAGMA user_version", -1, &st, NULL) != SQLITE_OK) { snprintf(err, errlen, "%s", sqlite3_errmsg(d->db)); return -1; }
  if (sqlite3_step(st) == SQLITE_ROW) cur = sqlite3_column_int64(st, 0);
  sqlite3_finalize(st);
  if (current_out) *current_out = cur;
  if (version <= cur) return 1;
  char *m = NULL; char pv[64];
  if (sqlite3_exec(d->db, "BEGIN IMMEDIATE", NULL, NULL, &m) != SQLITE_OK) { snprintf(err, errlen, "begin: %s", m ? m : "?"); sqlite3_free(m); return -1; }
  int rc = sqlite3_exec(d->db, sql, NULL, NULL, &m);
  if (rc == SQLITE_OK) { snprintf(pv, sizeof pv, "PRAGMA user_version=%lld", version); rc = sqlite3_exec(d->db, pv, NULL, NULL, &m); }
  if (rc == SQLITE_OK) rc = sqlite3_exec(d->db, "COMMIT", NULL, NULL, &m);
  if (rc != SQLITE_OK) {
    snprintf(err, errlen, "%s%s", d->violation ? d->vmsg : "", d->violation ? "" : (m ? m : sqlite3_errmsg(d->db)));
    sqlite3_free(m); sqlite3_exec(d->db, "ROLLBACK", NULL, NULL, NULL); return -1;
  }
  if (current_out) *current_out = version;
  return 0;
}
