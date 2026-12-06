#ifndef VLUA_H
#define VLUA_H
#include <stddef.h>

/* Códigos de resultado (mapeados para os códigos do protocolo no lado Kotlin). */
enum {
  VL_OK = 0,
  VL_SCRIPT_ERROR = 1,   /* erro normal do script (HTTP 500) */
  VL_TIMEOUT = 2,        /* tempo, instruções ou orçamento de padrões estourado */
  VL_OOM = 3,            /* memória */
  VL_QUOTA = 4,          /* cota de banco, nº de chamadas de banco, resposta grande demais */
  VL_SANDBOX = 5,        /* tentativa proibida (ATTACH, PRAGMA fora da lista, ...) */
  VL_HOST_FAIL = 6       /* falha do host (Binder caiu etc.) */
};

typedef struct {
  long long max_instr;          /* ex.: 5,000,000 */
  size_t max_mem;               /* bytes, ex.: 16 MB */
  int max_ms;                   /* relógio de parede, ex.: 500 */
  int max_db_calls;             /* ex.: 100 */
  size_t max_resp_body;         /* ex.: 1 MB */
  long long pattern_budget;     /* passos de backtracking, ex.: 3,000,000 */
  size_t max_log;               /* bytes de log retidos */
  size_t max_str;               /* teto de string.rep etc. */
} vlua_limits;

/* Callback do banco. Devolve 0 se conseguiu falar com o host; *out = buffer malloc'ado (wire de vwire.h). */
typedef int (*vlua_db_fn)(void *ud, const unsigned char *sql, size_t sql_len, const unsigned char *params, size_t params_len,
                          unsigned char **out, size_t *out_len);
typedef struct { void *ud; vlua_db_fn db_exec; } vlua_host;

typedef struct {
  const char *code; size_t code_len;        /* fonte Lua (texto; bytecode é recusado) */
  const char *method, *path, *query;
  const char *headers;                      /* "k\nv\nk\nv\n" */
  const unsigned char *body; size_t body_len;
  long long now_ms;                         /* tempo injetado pelo host */
} vlua_request;

typedef struct {
  int code, status;
  long long instr; long cpu_ms; size_t peak_mem; int db_calls;
  char err[256];
  char *headers;                            /* "k\nv\n..." (malloc) */
  unsigned char *body; size_t body_len;     /* malloc */
  char *log; size_t log_len;                /* malloc */
} vlua_result;

void vlua_run(const vlua_request *req, const vlua_limits *lim, const vlua_host *host, vlua_result *out);
void vlua_result_free(vlua_result *r);
void vlua_request_abort(void);              /* chamada por outra thread: aborta a execução em curso */

/* usadas pelo Lua patchado (lstrlib.c) */
void vlua_pattern_tick(void);
size_t vlua_max_str(void);
#endif
