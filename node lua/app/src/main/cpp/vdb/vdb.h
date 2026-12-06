#ifndef VDB_H
#define VDB_H
#include <stddef.h>
#include "vwire.h"
typedef struct vdb vdb;

/* Abre (ou cria) o banco de UM cliente com WAL, synchronous=NORMAL, foreign_keys=ON, busy_timeout, cota de páginas,
 * limits, authorizer e progress handler. NULL em erro (mensagem em err). */
vdb *vdb_open(const char *path, long long quota_bytes, int max_rows, size_t max_result_bytes, char *err, size_t errlen);
void vdb_close(vdb *db);
/* Executa UMA instrução. deadline_ms = prazo relativo (<=0: sem prazo). Devolve o status (VDB_*); 'out' recebe o wire. */
int vdb_exec(vdb *db, const unsigned char *sql, size_t sql_len, const unsigned char *params, size_t params_len, long long deadline_ms, vbuf *out);
/* Se houver transação aberta (script abortado no meio), faz ROLLBACK. */
void vdb_reset(vdb *db);
/* Snapshot consistente (API de backup online) para um arquivo novo. 0 = ok. */
int vdb_backup(vdb *db, const char *dest_path, char *err, size_t errlen);
/* PRAGMA integrity_check; 0 = "ok". Texto do resultado em out. */
int vdb_integrity(vdb *db, char *out, size_t outlen);
/* Abre um arquivo qualquer só-leitura e roda integrity_check (para validar backup antes de restaurar). */
int vdb_verify_file(const char *path, char *out, size_t outlen);
void vdb_stats(vdb *db, long long *reads, long long *writes, long long *db_bytes);
void vdb_checkpoint(vdb *db);
/* Migração SQL (arquivo com VÁRIAS instruções), tudo-ou-nada: BEGIN IMMEDIATE; sql; PRAGMA user_version=version; COMMIT.
 * O authorizer continua ativo (ATTACH/PRAGMAs proibidos valem para migrações também). 0 = aplicada, 1 = já aplicada (version <= atual), -1 = erro. */
int vdb_migrate(vdb *db, const char *sql, long long version, char *err, size_t errlen, long long *current_out);
/* pede para interromper qualquer vdb_exec em andamento (watchdog) */
void vdb_request_abort(void);
#endif
