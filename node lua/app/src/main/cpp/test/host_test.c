#define _GNU_SOURCE

/* Teste no computador do núcleo nativo (sem Android): gcc + make. Cada caso é um dos cenários perigosos do Limits Lab. */
#include "../vlua/vlua.h"
#include "../vdb/vdb.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <time.h>
#include <limits.h>


static vdb *g_db;
static int host_exec(void *ud, const unsigned char *sql, size_t sl, const unsigned char *p, size_t pl, unsigned char **out, size_t *ol) {
  (void)ud; vbuf b; vdb_exec(g_db, sql, sl, p, pl, 2000, &b);
  *out = b.p; *ol = b.len; return 0;   /* b.p é malloc: vlua faz free */
}
static int fails = 0, total = 0;
static vlua_limits LIM(void) { vlua_limits l = { 5000000, 16u << 20, 500, 100, 1u << 20, 3000000, 8192, 4u << 20 }; return l; }

static vlua_result run(const char *code, vlua_limits *lim) {
  vlua_host h = { NULL, host_exec };
  vlua_request rq = { code, strlen(code), "GET", "/x", "a=1+2&b%20c=zz&n=5&x=%41&%C3%A9=ok&flag", "content-type\napplication/json\n", (const unsigned char *)"{\"n\":7}", 7, 1700000000000LL };
  vlua_result r; vlua_run(&rq, lim, &h, &r); vdb_reset(g_db); return r;
}
static double ms(struct timespec a, struct timespec b) { return (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6; }
static void check(const char *name, const char *code, int want_code, int want_status, const char *body_has, vlua_limits *lim) {
  vlua_limits l = LIM(); if (!lim) lim = &l;
  struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a);
  vlua_result r = run(code, lim);
  clock_gettime(CLOCK_MONOTONIC, &b);
  int ok = r.code == want_code && (want_status < 0 || r.status == want_status) && (!body_has || (r.body && strstr((char *)r.body, body_has)));
  total++; if (!ok) fails++;
  printf("%s %-34s code=%d status=%d %7.1fms cpu=%ldms instr=%lld mem=%zuKB db=%d err='%s'\n", ok ? "PASS" : "FAIL", name, r.code, r.status, ms(a, b), r.cpu_ms, r.instr, r.peak_mem / 1024, r.db_calls, r.err);
  if (!ok) printf("     esperado code=%d status=%d body~'%s' | body='%.80s'\n", want_code, want_status, body_has ? body_has : "-", r.body ? (char *)r.body : "");
  vlua_result_free(&r);
}

int main(void) {
  char err[256]; unlink("/tmp/vl_mig.db"); unlink("/tmp/vl_mig.db-wal"); unlink("/tmp/vl_mig.db-shm"); unlink("/tmp/vl_test.db"); unlink("/tmp/vl_test.db-wal"); unlink("/tmp/vl_test.db-shm");
  g_db = vdb_open("/tmp/vl_test.db", 256 * 1024, 10000, 512 * 1024, err, sizeof err);
  if (!g_db) { printf("vdb_open falhou: %s\n", err); return 2; }

  /* --- caminho feliz --- */
  check("hello json", "function handle(req) return {json={m=req.method,p=req.path,n=req.json().n}} end", VL_OK, 200, "\"n\":7", NULL);
  check("string de retorno", "function handle(req) return 'oi' end", VL_OK, 200, "oi", NULL);
  check("sql tx + kv", "function handle(req) db.exec('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT)') "
        "db.tx(function() db.exec('INSERT INTO t(v) VALUES(?)',{'a'}) db.exec('INSERT INTO t(v) VALUES(?)',{'b'}) end) kv.set('k','v1') "
        "return {json={rows=db.query('SELECT id,v FROM t ORDER BY id'), k=kv.get('k')}} end", VL_OK, 200, "\"k\":\"v1\"", NULL);
  check("crypto sha256('abc')", "function handle() return crypto.sha256('abc') end", VL_OK, 200, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", NULL);
  check("hmac rfc4231 #2", "function handle() return crypto.hmac_sha256('Jefe','what do ya want for nothing?') end", VL_OK, 200, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", NULL);
  check("random 16 -> 32 hex", "function handle() return tostring(#crypto.random_hex(16)) end", VL_OK, 200, "32", NULL);
  check("time injetado", "function handle() return tostring(os.time()) end", VL_OK, 200, "17000000", NULL);
  check("tx com erro faz rollback", "function handle() pcall(db.tx, function() db.exec('INSERT INTO t(v) VALUES(?)',{'zzz'}) error('boom') end) "
        "return tostring(#db.query('SELECT * FROM t WHERE v=?',{'zzz'})) end", VL_OK, 200, "0", NULL);
  check("erro de SQL é capturável", "function handle() local ok,e=pcall(db.query,'SELECT * FROM nao_existe') return tostring(ok)..'|'..tostring(e) end", VL_OK, 200, "false|", NULL);

  /* --- sandbox: o que NÃO existe --- */
  check("sem io/os.execute/debug/load/require/http", "function handle() return tostring(io)..tostring(os.execute)..tostring(debug)..tostring(load)..tostring(require)..tostring(http)..tostring(dofile)..tostring(collectgarbage)..tostring(coroutine)..tostring(string.dump) end", VL_OK, 200, "nilnilnilnilnilnilnilnilnilnil", NULL);
  { char code[] = "\x1bLua"; check("chunk binário recusado", code, VL_SCRIPT_ERROR, 500, NULL, NULL); }

  /* --- limites (Limits Lab) --- */
  check("laço infinito", "function handle() while true do end end", VL_TIMEOUT, -1, NULL, NULL);
  check("laço infinito + pcall (burla do hook)", "function handle() while true do pcall(function() while true do end end) end end", VL_TIMEOUT, -1, NULL, NULL);
  check("string.rep gigante", "function handle() return #string.rep('x', 1e9) end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("tabela crescente (OOM)", "function handle() local t={} for i=1,1e9 do t[i]={i} end end", VL_OOM, -1, NULL, NULL);
  check("concat crescente (OOM)", "function handle() local s='x' while true do s=s..s end end", VL_OOM, -1, NULL, NULL);
  check("regex patológica", "function handle() return tostring(string.find(string.rep('a',3000)..'c', '.-.-.-.-.-.-.-.-b')) end", VL_TIMEOUT, -1, NULL, NULL);
  check("gsub patológico", "function handle() return (string.rep('a',5000):gsub('(a*)*b','x')) end", VL_TIMEOUT, -1, NULL, NULL);
  check("recursão profunda", "local function f(n) return 1 + f(n+1) end function handle() return tostring(f(1)) end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("pcall não captura o OOM", "function handle() while true do pcall(function() local t={} for i=1,1e9 do t[i]=i end end) end end", VL_OOM, -1, NULL, NULL);
  { vlua_limits l = LIM(); l.max_resp_body = 1u << 20; check("resposta > 1 MB", "function handle() return string.rep('x', 2*1024*1024) end", VL_QUOTA, -1, NULL, &l); }
  { vlua_limits l = LIM(); l.max_ms = 100; l.max_instr = 1000000000000LL; check("tempo de parede (100ms)", "function handle() local n=0 while true do n=n+1 end end", VL_TIMEOUT, -1, NULL, &l); }
  check("limite de 100 chamadas de banco", "function handle() for i=1,200 do db.query('SELECT 1') end return 'x' end", VL_QUOTA, -1, NULL, NULL);
  check("__gc malicioso é recusado (o hook não roda em finalizadores)", "setmetatable({}, {__gc=function() while true do end end}) function handle() return 'ok' end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("__gc adicionado depois do setmetatable não vira finalizador", "function handle() local mt={} local t=setmetatable({}, mt) mt.__gc=function() while true do end end t=nil "
        "for i=1,300000 do local x={i} end return 'ok' end", VL_OK, 200, "ok", NULL);

  /* --- SQL proibido --- */
  check("ATTACH", "function handle() db.exec(\"ATTACH DATABASE '/tmp/outro.db' AS x\") end", VL_SANDBOX, -1, NULL, NULL);
  check("DETACH", "function handle() db.exec('DETACH DATABASE x') end", VL_SANDBOX, -1, NULL, NULL);
  check("load_extension (nem existe)", "function handle() db.query(\"SELECT load_extension('/tmp/x.so')\") end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("PRAGMA journal_mode", "function handle() db.query('PRAGMA journal_mode=DELETE') end", VL_SANDBOX, -1, NULL, NULL);
  check("PRAGMA max_page_count", "function handle() db.query('PRAGMA max_page_count=999999999') end", VL_SANDBOX, -1, NULL, NULL);
  check("PRAGMA writable_schema", "function handle() db.exec('PRAGMA writable_schema=1') end", VL_SANDBOX, -1, NULL, NULL);
  check("PRAGMA user_version (permitido)", "function handle() db.exec('PRAGMA user_version=3') return tostring(db.query('PRAGMA user_version')[1].user_version) end", VL_OK, 200, "3", NULL);
  check("UPDATE sqlite_master (DEFENSIVE)", "function handle() db.exec(\"UPDATE sqlite_master SET sql='x'\") end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("escrever em sqlite_stat1", "function handle() db.exec(\"CREATE TABLE IF NOT EXISTS s(a)\") db.exec('ANALYZE') db.exec(\"DELETE FROM sqlite_stat1\") end", VL_SANDBOX, -1, NULL, NULL);
  check("VIRTUAL TABLE não-fts5", "function handle() db.exec('CREATE VIRTUAL TABLE v USING rtree(id,a,b)') end", VL_SANDBOX, -1, NULL, NULL);
  check("duas instruções numa chamada", "function handle() db.exec('SELECT 1; SELECT 2') end", VL_SCRIPT_ERROR, 500, NULL, NULL);
  check("fts5 permitido", "function handle() db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS f USING fts5(c)') return 'ok' end", VL_OK, 200, "ok", NULL);

  /* --- cota de banco (256 KB) --- */
  check("banco acima da cota", "function handle() db.exec('CREATE TABLE IF NOT EXISTS big(b)') for i=1,90 do db.exec('INSERT INTO big VALUES(zeroblob(8000))') end return 'x' end", VL_QUOTA, -1, NULL, NULL);
  check("cota estourada não corrompe", "function handle() return tostring(#db.query('SELECT id FROM t')>=2) end", VL_OK, 200, "true", NULL);


  /* --- compatibilidade com o backend (FUNCTIONS.md): req.query tabela, senha, migrações --- */
  check("req.query é tabela (+ decode) e req.qs é a string crua", "function handle(req) return {json={a=req.query.a, b=req.query['b c'], n=req.query.n, qs=req.qs}} end", VL_OK, 200, "\"a\":\"1 2\"", NULL);
  check("req.query: %XX, +, chave sem valor e vazia", "function handle(req) return tostring(req.query.x)..'|'..tostring(req.query['é'])..'|'..tostring(req.query.flag)..'|'..tostring(next(req.query)~=nil) end", VL_OK, 200, "A|", NULL);
  check("PBKDF2 RFC7914 c=1", "function handle() return crypto.pbkdf2('password','salt',1,32) end", VL_OK, 200, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b", NULL);
  check("PBKDF2 RFC7914 c=2", "function handle() return crypto.pbkdf2('password','salt',2,32) end", VL_OK, 200, "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43", NULL);
  check("PBKDF2 RFC7914 c=4096", "function handle() return crypto.pbkdf2('password','salt',4096,32) end", VL_OK, 200, "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a", NULL);
  check("PBKDF2 dkLen>32 (RFC c=4096, 40 bytes)", "function handle() return crypto.pbkdf2('passwordPASSWORDpassword','saltSALTsaltSALTsaltSALTsaltSALTsalt',4096,40) end", VL_OK, 200, "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9", NULL);
  check("hash_password / verify_password", "function handle() local h=crypto.hash_password('segredo') "
        "local bad=h:sub(1,-2)..(h:sub(-1)=='0' and '1' or '0') "
        "return tostring(crypto.verify_password('segredo',h))..'|'..tostring(crypto.verify_password('outra',h))..'|'..tostring(crypto.verify_password('segredo',bad))..'|'..h:sub(1,20)..'|'..tostring(#h) end", VL_OK, 200, "true|false|false|pbkdf2-sha256$20000$|", NULL);
  check("verify_password não explode com lixo", "function handle() return tostring(crypto.verify_password('x','')) .. tostring(crypto.verify_password('x','pbkdf2-sha256$99999999$aa$bb')) .. tostring(crypto.verify_password('x','pbkdf2-sha256$1$zz$'..string.rep('0',64))) .. tostring(crypto.verify_password('x',string.rep('a',5000))) end", VL_OK, 200, "falsefalsefalsefalse", NULL);
  check("hash_password gera sal diferente", "function handle() return tostring(crypto.hash_password('a')~=crypto.hash_password('a')) end", VL_OK, 200, "true", NULL);
  check("json.parse/stringify existem", "function handle() return json.stringify(json.parse('{\"k\":[1,2]}')) end", VL_OK, 200, "[1,2]", NULL);

  /* --- migrações --- */
  { char em[256]; long long cur = -1;
    vdb *m = vdb_open("/tmp/vl_mig.db", 1 << 20, 1000, 65536, em, sizeof em);
    int r1 = vdb_migrate(m, "CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT UNIQUE); INSERT INTO users(email) VALUES('a@x'); CREATE INDEX ix ON users(email);", 1, em, sizeof em, &cur);
    total++; if (r1 != 0 || cur != 1) fails++; printf("%s migração 001 (várias instruções) aplicada: rc=%d user_version=%lld %s\n", (r1 == 0 && cur == 1) ? "PASS" : "FAIL", r1, cur, em);
    int r1b = vdb_migrate(m, "CREATE TABLE users(id)", 1, em, sizeof em, &cur);
    total++; if (r1b != 1) fails++; printf("%s migração 001 de novo é ignorada (idempotente): rc=%d\n", r1b == 1 ? "PASS" : "FAIL", r1b);
    int r2 = vdb_migrate(m, "ALTER TABLE users ADD COLUMN nome TEXT; INSERT INTO tabela_que_nao_existe VALUES(1);", 2, em, sizeof em, &cur);
    vbuf vb; vdb_exec(m, (const unsigned char *)"PRAGMA table_info(users)", 24, NULL, 0, 1000, &vb);
    int has_nome = vb.p && memmem(vb.p, vb.len, "nome", 4) != NULL; vb_free(&vb);
    total++; if (r2 != -1 || has_nome || cur != 1) fails++; printf("%s migração com erro faz ROLLBACK total (sem coluna 'nome', versão segue 1): rc=%d nome=%d cur=%lld err='%s'\n", (r2 == -1 && !has_nome && cur == 1) ? "PASS" : "FAIL", r2, has_nome, cur, em);
    int r3 = vdb_migrate(m, "ATTACH DATABASE '/tmp/x.db' AS x;", 3, em, sizeof em, &cur);
    total++; if (r3 != -1 || strstr(em, "forbidden") == NULL) fails++; printf("%s migração com ATTACH é barrada pelo authorizer: rc=%d err='%s'\n", (r3 == -1 && strstr(em, "forbidden")) ? "PASS" : "FAIL", r3, em);
    int r4 = vdb_migrate(m, "PRAGMA journal_mode=DELETE;", 3, em, sizeof em, &cur);
    total++; if (r4 != -1) fails++; printf("%s migração com PRAGMA journal_mode é barrada: rc=%d err='%s'\n", r4 == -1 ? "PASS" : "FAIL", r4, em);
    int r5 = vdb_migrate(m, "ALTER TABLE users ADD COLUMN nome TEXT;", 2, em, sizeof em, &cur);
    total++; if (r5 != 0 || cur != 2) fails++; printf("%s migração 002 aplicada depois da falha: rc=%d user_version=%lld\n", (r5 == 0 && cur == 2) ? "PASS" : "FAIL", r5, cur);
    vdb_close(m);
  }

  /* --- Android: filesDir passa por link simbólico (/data/user/0 -> /data/data); SQLITE_OPEN_NOFOLLOW recusa links no caminho --- */
  { char em[256]; system("rm -rf /tmp/vl_real /tmp/vl_link; mkdir -p /tmp/vl_real && ln -s /tmp/vl_real /tmp/vl_link");
    vdb *a = vdb_open("/tmp/vl_link/x.db", 1 << 20, 100, 65536, em, sizeof em);
    total++; if (a) fails++; printf("%s caminho COM link simbólico é recusado (era o bug no Android): '%s'\n", a ? "FAIL" : "PASS", a ? "abriu" : em); if (a) vdb_close(a);
    char *real = realpath("/tmp/vl_link", NULL); char p2[300]; snprintf(p2, sizeof p2, "%s/x.db", real); free(real);
    vdb *b = vdb_open(p2, 1 << 20, 100, 65536, em, sizeof em);
    total++; if (!b) fails++; printf("%s caminho CANÔNICO (links resolvidos) abre normalmente: %s\n", b ? "PASS" : "FAIL", b ? p2 : em); if (b) vdb_close(b);
  }

  char out[512];
  int ic = vdb_integrity(g_db, out, sizeof out); total++; if (ic) fails++;
  printf("%s integrity_check = %s\n", ic ? "FAIL" : "PASS", out);
  unlink("/tmp/vl_bak.db");
  int bk = vdb_backup(g_db, "/tmp/vl_bak.db", err, sizeof err); total++; if (bk) fails++;
  printf("%s backup online (%s)\n", bk ? "FAIL" : "PASS", bk ? err : "/tmp/vl_bak.db");
  int vf = vdb_verify_file("/tmp/vl_bak.db", out, sizeof out); total++; if (vf) fails++;
  printf("%s verify_file do backup = %s\n", vf ? "FAIL" : "PASS", out);
  vdb_close(g_db);
  printf("\n%d/%d passaram\n", total - fails, total);
  return fails ? 1 : 0;
}
