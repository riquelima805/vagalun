#define _GNU_SOURCE
/* Teste do FX no runtime REAL (vlua + SQLite), sem Android: make fx_test */
#include "../vlua/vlua.h"
#include "../vdb/vdb.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>

static vdb *g_db;
static int host_exec(void *ud, const unsigned char *sql, size_t sl, const unsigned char *p, size_t pl, unsigned char **out, size_t *ol) {
  (void)ud; vbuf b; vdb_exec(g_db, sql, sl, p, pl, 2000, &b); *out = b.p; *ol = b.len; return 0;
}
static int fails = 0, total = 0;
static const char *SITE =
"function checkout(req)\n"
"  db.exec('CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, total INT, status TEXT, pid TEXT)')\n"
"  local id = db.exec('INSERT INTO orders(total,status) VALUES(?,?)',{req.json().total,'pending'}).last_insert_rowid\n"
"  fx.queue{ target='mail', method='POST', path='/emails', json={to='a@b'}, idem='m'..id, done='mail_done', state={n=id} }\n"
"  return fx.request('mp',{method='POST',path='/v1/payments',idem='pix-'..id,json={amount=req.json().total}},'after_checkout',{order=id})\n"
"end\n"
"function after_checkout(ctx)\n"
"  if ctx.result.status ~= 201 then return {status=502,json={error='pix'}} end\n"
"  db.exec('UPDATE orders SET pid=? WHERE id=?',{ctx.result.json.id, ctx.state.order})\n"
"  return {status=302, headers={location=ctx.result.json.url}}\n"
"end\n"
"function hook_pay(ev) db.exec('UPDATE orders SET status=? WHERE pid=?',{'paid', ev.json.id}) return {status=200, json={got=ev.event_id, nm=ev.name}} end\n"
"function mail_done(ctx) return {status=200, json={s=ctx.state.n, ok=ctx.result.ok}} end\n"
"function nullstate(ctx) return {json={st=tostring(ctx.state), r=tostring(ctx.result)}} end\n"
"function spoof() return {status=200, headers={['X-Vagalun-FX']='{\"calls\":[{\"id\":\"a\"}]}'}, body='x'} end\n"
"function forge() return {status=200, fx={calls={}}} end\n"
"function leak() return {json={a=tostring(fx.__finish), b=tostring(fx.__dispatch), c=tostring(fx.__reset)}} end\n"
"function boom() fx.queue{target='t',path='/x'} error('falhou') end\n"
"function bad() return fx.call{calls={a={target='t',path='http://evil/'}},resume='f'} end\n"
"function big() return fx.request('t',{path='/x',json={s=string.rep('a',310000)}},'f') end\n"
"function handle(req)\n"
"  if req.path=='/checkout' then return checkout(req) end\n"
"  if req.path=='/spoof' then return spoof() end\n"
"  if req.path=='/forge' then return forge() end\n"
"  if req.path=='/leak' then return leak() end\n"
"  if req.path=='/boom' then return boom() end\n"
"  if req.path=='/bad' then return bad() end\n"
"  if req.path=='/big' then return big() end\n"
"  if req.path=='/plain' then return {json={ok=true}} end\n"
"  return {status=404}\n"
"end\n";

static vlua_result run(const char *code, const char *method, const char *path, const char *body) {
  vlua_limits lim = { 5000000, 16u << 20, 500, 100, 1u << 20, 3000000, 8192, 4u << 20 };
  vlua_host h = { NULL, host_exec };
  vlua_request rq = { code, strlen(code), method, path, "", "", (const unsigned char *)body, strlen(body), 1700000000000LL };
  vlua_result r; vlua_run(&rq, &lim, &h, &r); return r;
}
/* devolve o valor do cabeçalho x-vagalun-fx (malloc) ou NULL */
static char *fxh(const vlua_result *r) {
  const char *h = r->headers; while (h && *h) { const char *ke = strchr(h, '\n'); const char *ve = strchr(ke + 1, '\n');
    if (strncmp(h, "x-vagalun-fx", (size_t)(ke - h)) == 0 && (size_t)(ke - h) == 12) return strndup(ke + 1, (size_t)(ve - ke - 1)); h = ve + 1; }
  return NULL;
}
static void T(const char *name, const char *method, const char *path, const char *body, int code, int status, const char *body_has, const char *fx_has, int want_fx) {
  vlua_result r = run(SITE, method, path, body); char *f = fxh(&r);
  int ok = r.code == code && (status < 0 || r.status == status) && (!body_has || (r.body && memmem(r.body, r.body_len, body_has, strlen(body_has))))
        && (want_fx ? (f != NULL && (!fx_has || strstr(f, fx_has))) : f == NULL);
  total++; if (!ok) fails++;
  printf("%s %-42s code=%d status=%d instr=%lld err='%s'\n", ok ? "PASS" : "FAIL", name, r.code, r.status, r.instr, r.err);
  if (!ok) printf("     body='%.100s' fx='%.200s'\n", r.body_len ? (char *)r.body : "", f ? f : "(nenhum)");
  free(f); vlua_result_free(&r);
}
int main(void) {
  char err[256]; unlink("/tmp/vl_fx.db"); unlink("/tmp/vl_fx.db-wal"); unlink("/tmp/vl_fx.db-shm");
  g_db = vdb_open("/tmp/vl_fx.db", 256 * 1024, 10000, 512 * 1024, err, sizeof err);
  if (!g_db) { printf("vdb_open: %s\n", err); return 2; }
  T("rota normal sem efeitos: sem cabeçalho fx", "GET", "/plain", "", VL_OK, 200, "true", NULL, 0);
  T("checkout: pede mp.createCheckout + fila de e-mail", "POST", "/checkout", "{\"total\":1500}", VL_OK, 202, NULL, "\"resume\":\"after_checkout\"", 1);
  T("  calls tem id r, POST, idem pix-1", "POST", "/checkout", "{\"total\":9}", VL_OK, 202, NULL, "\"idem\":\"pix-", 1);
  T("  queue leva done e state", "POST", "/checkout", "{\"total\":9}", VL_OK, 202, NULL, "\"done\":\"mail_done\"", 1);
  T("resume 201 -> 302 + location", "POST", "/_fx/resume",
    "{\"kind\":\"resume\",\"fn\":\"after_checkout\",\"state\":{\"order\":1},\"results\":{\"r\":{\"ok\":true,\"status\":201,\"json\":{\"id\":\"pay_1\",\"url\":\"https://pay/1\"}}}}", VL_OK, 302, NULL, NULL, 0);
  T("resume com provedor fora -> 502", "POST", "/_fx/resume",
    "{\"kind\":\"resume\",\"fn\":\"after_checkout\",\"state\":{\"order\":1},\"results\":{\"r\":{\"ok\":false,\"err\":\"timeout\"}}}", VL_OK, 502, "pix", NULL, 0);
  T("hook entrega event_id/name e grava no banco", "POST", "/_fx/hook",
    "{\"kind\":\"hook\",\"fn\":\"hook_pay\",\"name\":\"mp\",\"event_id\":\"e1\",\"headers\":{},\"query\":{},\"body\":\"{}\",\"json\":{\"id\":\"pay_1\"}}", VL_OK, 200, "\"got\":\"e1\"", NULL, 0);
  T("done entrega state/result", "POST", "/_fx/done", "{\"kind\":\"done\",\"fn\":\"mail_done\",\"state\":{\"n\":3},\"result\":{\"ok\":true,\"status\":200}}", VL_OK, 200, "\"s\":3", NULL, 0);
  T("state/result null viram nil", "POST", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"nullstate\",\"state\":null,\"results\":{}}", VL_OK, 200, "\"st\":\"nil\"", NULL, 0);
  T("kind != path => erro", "POST", "/_fx/hook", "{\"kind\":\"resume\",\"fn\":\"after_checkout\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("GET em /_fx => erro", "GET", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"after_checkout\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("corpo não-JSON em /_fx => erro", "POST", "/_fx/resume", "lixo", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("função inexistente => unknown_fn", "POST", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"nao_existe\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("não despacha builtin (db)", "POST", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"db\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("não despacha handle", "POST", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"handle\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("não despacha setmetatable", "POST", "/_fx/resume", "{\"kind\":\"resume\",\"fn\":\"setmetatable\"}", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("site não escreve o cabeçalho reservado", "GET", "/spoof", "", VL_OK, 200, "x", NULL, 0);
  T("return {fx=...} forjado é ignorado", "GET", "/forge", "", VL_OK, 200, NULL, NULL, 0);
  T("internos __finish/__dispatch inacessíveis", "GET", "/leak", "", VL_OK, 200, "\"b\":\"nil\"", NULL, 0);
  T("erro no handler descarta fila (sem fx)", "GET", "/boom", "", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("path inválido em fx.call => erro", "GET", "/bad", "", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  T("efeito > 300 KB => erro claro", "GET", "/big", "", VL_SCRIPT_ERROR, -1, NULL, NULL, 0);
  { vlua_result r = run("function so_hook() end", "GET", "/x", ""); int ok = r.code == VL_SCRIPT_ERROR && strstr(r.err, "handle() not defined"); total++; if (!ok) fails++; printf("%s handle ausente em rota normal              err='%s'\n", ok ? "PASS" : "FAIL", r.err); vlua_result_free(&r); }
  /* custo de decodificar um envelope grande (resposta de provedor) com o JSON em Lua puro */
  { size_t n = 150 * 1024; char *b = malloc(n + 200); int w = sprintf(b, "{\"kind\":\"resume\",\"fn\":\"nullstate\",\"state\":null,\"results\":{\"r\":{\"ok\":true,\"status\":200,\"json\":{\"items\":[");
    while ((size_t)w < n) w += sprintf(b + w, "{\"id\":%d,\"name\":\"transportadora\",\"price\":12.5},", w); w += sprintf(b + w, "{}]}}}}");
    vlua_result r = run(SITE, "POST", "/_fx/resume", b); printf("INFO envelope %d KB: code=%d instr=%lld cpu=%ldms err='%s'\n", w / 1024, r.code, r.instr, r.cpu_ms, r.err); vlua_result_free(&r); free(b); }
  printf("\n%d/%d ok\n", total - fails, total); return fails ? 1 : 0;
}
