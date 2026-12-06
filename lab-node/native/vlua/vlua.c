/* vlua.c — sandbox Lua 5.4 por invocação.
 *
 * Princípios:
 *  - Estado novo a cada chamada, memória numa ARENA própria com teto. No fim a arena é liberada à força:
 *    NÃO usamos lua_close (ele rodaria finalizadores __gc do cliente sem limite).
 *  - Estouro de limite = longjmp para fora do Lua (vl_abort). O script NÃO consegue capturar isso com pcall,
 *    ao contrário de um luaL_error dentro do hook (um "while true do pcall(f) end" sobreviveria).
 *  - O hook de instruções só roda no laço da VM; funções C longas (padrões, rep) têm orçamento próprio (patch no lstrlib).
 */
#include "vlua.h"
#include "../vdb/vwire.h"
#include "lua.h"
#include "lauxlib.h"
#include "lualib.h"
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>
#if defined(__has_include)
#  if __has_include(<sys/random.h>)
#    include <sys/random.h>
#    define HAVE_GETRANDOM 1
#  endif
#endif

#include "prelude.inc"

/* Cabeçalho reservado que leva o JSON de efeitos (fx.call/fx.queue) do prelúdio até o Kotlin. Só o prelúdio o escreve. */
#define VL_FX_HEADER "x-vagalun-fx"
#define VL_FX_MAX (320u * 1024u)

typedef struct blk { struct blk *prev, *next; size_t size; size_t pad; } __attribute__((aligned(16))) blk;

typedef struct vl_ctx {
  jmp_buf jb;
  volatile int aborted;
  int code;
  char err[256];
  /* memória */
  size_t used, peak, max_mem;
  blk *head;
  /* limites */
  const vlua_limits *lim;
  long long instr;
  long long pat_budget;
  long long start_ns, deadline_ns;
  int db_calls;
  const vlua_host *host;
  long long now_ms;
  vbuf log;
  lua_State *L;
  void *tmp[2];     /* buffers do host em uso (liberados no fim mesmo após abort) */
} vl_ctx;

static __thread vl_ctx *g_ctx = NULL;
static volatile int g_abort_req = 0;

void vlua_request_abort(void) { g_abort_req = 1; }
static long long mono_ns(void) { struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec; }
static long long cpu_ns(void) { struct timespec ts; clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts); return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec; }

static void vl_abort(vl_ctx *c, int code, const char *msg) {
  if (!c->aborted) { c->aborted = 1; c->code = code; snprintf(c->err, sizeof c->err, "%s", msg); }
  longjmp(c->jb, 1);
}

void vlua_pattern_tick(void) { vl_ctx *c = g_ctx; if (c && --c->pat_budget < 0) vl_abort(c, VL_TIMEOUT, "pattern matching budget exceeded"); }
size_t vlua_max_str(void) { vl_ctx *c = g_ctx; return c ? c->lim->max_str : (size_t)1 << 20; }

/* ---------------- alocador em arena ---------------- */
static void *vl_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
  vl_ctx *c = (vl_ctx *)ud;
  blk *old = NULL;
  if (ptr) { old = (blk *)((char *)ptr - sizeof(blk)); osize = old->size; } else osize = 0;
  if (nsize == 0) {
    if (old) {
      if (old->prev) old->prev->next = old->next; else c->head = old->next;
      if (old->next) old->next->prev = old->prev;
      c->used -= old->size; free(old);
    }
    return NULL;
  }
  if (c->used - osize + nsize > c->max_mem) vl_abort(c, VL_OOM, "memory limit exceeded");
  blk *nb;
  if (old) {
    if (old->prev) old->prev->next = old->next; else c->head = old->next;
    if (old->next) old->next->prev = old->prev;
    nb = (blk *)realloc(old, sizeof(blk) + nsize);
    if (!nb) {  /* realloc falhou: o bloco antigo continua válido; religa para a arena liberá-lo */
      old->prev = NULL; old->next = c->head; if (c->head) c->head->prev = old; c->head = old;
      vl_abort(c, VL_OOM, "out of memory");
    }
  } else {
    nb = (blk *)malloc(sizeof(blk) + nsize);
    if (!nb) vl_abort(c, VL_OOM, "out of memory");
  }
  nb->size = nsize; nb->prev = NULL; nb->next = c->head;
  if (c->head) c->head->prev = nb;
  c->head = nb;
  c->used = c->used - osize + nsize;
  if (c->used > c->peak) c->peak = c->used;
  return (char *)nb + sizeof(blk);
}
static void arena_free_all(vl_ctx *c) { blk *b = c->head; while (b) { blk *n = b->next; free(b); b = n; } c->head = NULL; c->used = 0; }

static void hook(lua_State *L, lua_Debug *ar) {
  (void)L; (void)ar;
  vl_ctx *c = g_ctx;
  c->instr += 1000;
  if (c->instr > c->lim->max_instr) vl_abort(c, VL_TIMEOUT, "instruction limit exceeded");
  if (g_abort_req) vl_abort(c, VL_TIMEOUT, "aborted by watchdog");
  if (mono_ns() > c->deadline_ns) vl_abort(c, VL_TIMEOUT, "time limit exceeded");
}
static int l_panic(lua_State *L) { (void)L; vl_abort(g_ctx, VL_SCRIPT_ERROR, "lua panic"); return 0; }

/* ---------------- SHA-256 / HMAC ---------------- */
typedef struct { uint32_t h[8]; uint64_t len; unsigned char buf[64]; size_t n; } sha_t;
static const uint32_t K256[64] = {
 0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
 0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
 0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
 0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2 };
#define ROR(x,n) (((x) >> (n)) | ((x) << (32 - (n))))
static void sha_block(sha_t *s, const unsigned char *p) {
  uint32_t w[64], a, b, c, d, e, f, g, h;
  for (int i = 0; i < 16; i++) w[i] = ((uint32_t)p[4*i] << 24) | ((uint32_t)p[4*i+1] << 16) | ((uint32_t)p[4*i+2] << 8) | p[4*i+3];
  for (int i = 16; i < 64; i++) { uint32_t s0 = ROR(w[i-15],7) ^ ROR(w[i-15],18) ^ (w[i-15] >> 3), s1 = ROR(w[i-2],17) ^ ROR(w[i-2],19) ^ (w[i-2] >> 10); w[i] = w[i-16] + s0 + w[i-7] + s1; }
  a=s->h[0]; b=s->h[1]; c=s->h[2]; d=s->h[3]; e=s->h[4]; f=s->h[5]; g=s->h[6]; h=s->h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = h + (ROR(e,6) ^ ROR(e,11) ^ ROR(e,25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i];
    uint32_t t2 = (ROR(a,2) ^ ROR(a,13) ^ ROR(a,22)) + ((a & b) ^ (a & c) ^ (b & c));
    h=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
  }
  s->h[0]+=a; s->h[1]+=b; s->h[2]+=c; s->h[3]+=d; s->h[4]+=e; s->h[5]+=f; s->h[6]+=g; s->h[7]+=h;
}
static void sha_init(sha_t *s) { static const uint32_t i[8] = {0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19}; memcpy(s->h, i, 32); s->len = 0; s->n = 0; }
static void sha_update(sha_t *s, const unsigned char *d, size_t n) {
  s->len += n;
  while (n) { size_t k = 64 - s->n; if (k > n) k = n; memcpy(s->buf + s->n, d, k); s->n += k; d += k; n -= k; if (s->n == 64) { sha_block(s, s->buf); s->n = 0; } }
}
static void sha_final(sha_t *s, unsigned char out[32]) {
  uint64_t bits = s->len * 8; unsigned char pad = 0x80; sha_update(s, &pad, 1);
  unsigned char z = 0; while (s->n != 56) sha_update(s, &z, 1);
  unsigned char l[8]; for (int i = 0; i < 8; i++) l[i] = (unsigned char)(bits >> (56 - 8*i));
  sha_update(s, l, 8);
  for (int i = 0; i < 8; i++) { out[4*i]=(unsigned char)(s->h[i]>>24); out[4*i+1]=(unsigned char)(s->h[i]>>16); out[4*i+2]=(unsigned char)(s->h[i]>>8); out[4*i+3]=(unsigned char)s->h[i]; }
}
static void sha256(const unsigned char *d, size_t n, unsigned char out[32]) { sha_t s; sha_init(&s); sha_update(&s, d, n); sha_final(&s, out); }
static void hmac256(const unsigned char *k, size_t kl, const unsigned char *d, size_t n, unsigned char out[32]) {
  unsigned char kb[64] = {0}, ip[64], op[64], in[32];
  if (kl > 64) sha256(k, kl, kb); else memcpy(kb, k, kl);
  for (int i = 0; i < 64; i++) { ip[i] = kb[i] ^ 0x36; op[i] = kb[i] ^ 0x5c; }
  sha_t s; sha_init(&s); sha_update(&s, ip, 64); sha_update(&s, d, n); sha_final(&s, in);
  sha_init(&s); sha_update(&s, op, 64); sha_update(&s, in, 32); sha_final(&s, out);
}
static void push_hex(lua_State *L, const unsigned char *d, size_t n) {
  static const char *H = "0123456789abcdef"; luaL_Buffer b; luaL_buffinit(L, &b);
  for (size_t i = 0; i < n; i++) { luaL_addchar(&b, H[d[i] >> 4]); luaL_addchar(&b, H[d[i] & 15]); }
  luaL_pushresult(&b);
}
static int l_sha256(lua_State *L) { size_t n; const char *s = luaL_checklstring(L, 1, &n); unsigned char o[32]; sha256((const unsigned char *)s, n, o); push_hex(L, o, 32); return 1; }
static int l_sha256_raw(lua_State *L) { size_t n; const char *s = luaL_checklstring(L, 1, &n); unsigned char o[32]; sha256((const unsigned char *)s, n, o); lua_pushlstring(L, (const char *)o, 32); return 1; }
static int l_hmac(lua_State *L) { size_t kl, n; const char *k = luaL_checklstring(L, 1, &kl), *s = luaL_checklstring(L, 2, &n); unsigned char o[32]; hmac256((const unsigned char *)k, kl, (const unsigned char *)s, n, o); push_hex(L, o, 32); return 1; }
static int l_hex(lua_State *L) { size_t n; const char *s = luaL_checklstring(L, 1, &n); push_hex(L, (const unsigned char *)s, n); return 1; }
/* ---------------- PBKDF2-HMAC-SHA256 (senhas) ---------------- */
static void pbkdf2_sha256(const unsigned char *pw, size_t pwl, const unsigned char *salt, size_t sl, uint32_t iter, unsigned char *out, size_t dklen) {
  /* estados do HMAC pré-computados (ipad/opad) UMA vez: 2 compressões por iteração em vez de 4 */
  unsigned char kb[64] = {0}, ip[64], op[64];
  if (pwl > 64) sha256(pw, pwl, kb); else memcpy(kb, pw, pwl);
  for (int i = 0; i < 64; i++) { ip[i] = kb[i] ^ 0x36; op[i] = kb[i] ^ 0x5c; }
  sha_t ic, oc; sha_init(&ic); sha_update(&ic, ip, 64); sha_init(&oc); sha_update(&oc, op, 64);
  unsigned char sb[260], u[32], t[32], in[32]; size_t done = 0; uint32_t blk = 1;
  memcpy(sb, salt, sl);
  while (done < dklen) {
    sb[sl] = (unsigned char)(blk >> 24); sb[sl + 1] = (unsigned char)(blk >> 16); sb[sl + 2] = (unsigned char)(blk >> 8); sb[sl + 3] = (unsigned char)blk;
    sha_t x = ic; sha_update(&x, sb, sl + 4); sha_final(&x, in); x = oc; sha_update(&x, in, 32); sha_final(&x, u); memcpy(t, u, 32);
    for (uint32_t i = 1; i < iter; i++) {
      x = ic; sha_update(&x, u, 32); sha_final(&x, in);
      x = oc; sha_update(&x, in, 32); sha_final(&x, u);
      for (int k = 0; k < 32; k++) t[k] ^= u[k];
    }
    size_t n = dklen - done < 32 ? dklen - done : 32; memcpy(out + done, t, n); done += n; blk++;
  }
}
static int l_pbkdf2(lua_State *L) {
  size_t pl, sl; const char *pw = luaL_checklstring(L, 1, &pl), *salt = luaL_checklstring(L, 2, &sl);
  lua_Integer it = luaL_checkinteger(L, 3), len = luaL_optinteger(L, 4, 32);
  luaL_argcheck(L, sl <= 256, 2, "salt too long"); luaL_argcheck(L, it >= 1 && it <= 200000, 3, "iterations 1..200000"); luaL_argcheck(L, len >= 1 && len <= 64, 4, "length 1..64");
  unsigned char dk[64]; pbkdf2_sha256((const unsigned char *)pw, pl, (const unsigned char *)salt, sl, (uint32_t)it, dk, (size_t)len); push_hex(L, dk, (size_t)len); return 1;
}
#define PW_ITER 20000
static int fill_random(unsigned char *p, size_t n);
static int l_hash_password(lua_State *L) {
  size_t pl; const char *pw = luaL_checklstring(L, 1, &pl); unsigned char salt[16], dk[32];
  if (!fill_random(salt, 16)) return luaL_error(L, "random unavailable");
  pbkdf2_sha256((const unsigned char *)pw, pl, salt, 16, PW_ITER, dk, 32);
  static const char *H = "0123456789abcdef"; char out[160]; int n = snprintf(out, sizeof out, "pbkdf2-sha256$%d$", PW_ITER);
  for (int i = 0; i < 16; i++) { out[n++] = H[salt[i] >> 4]; out[n++] = H[salt[i] & 15]; } out[n++] = '$';
  for (int i = 0; i < 32; i++) { out[n++] = H[dk[i] >> 4]; out[n++] = H[dk[i] & 15]; }
  lua_pushlstring(L, out, (size_t)n); return 1;
}
static int hexval(int c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }
static int l_verify_password(lua_State *L) {
  size_t pl, sl; const char *pw = luaL_checklstring(L, 1, &pl), *st = luaL_checklstring(L, 2, &sl);
  /* formato: pbkdf2-sha256$<iter>$<salt hex>$<hash hex>; qualquer desvio => false (nunca erro) */
  const char *pre = "pbkdf2-sha256$"; size_t prl = strlen(pre);
  if (sl < prl + 6 || sl > 300 || memcmp(st, pre, prl) != 0) { lua_pushboolean(L, 0); return 1; }
  const char *p = st + prl, *end = st + sl; char *e1; long it = strtol(p, &e1, 10);
  if (e1 == p || *e1 != '$' || it < 1 || it > 100000) { lua_pushboolean(L, 0); return 1; }
  p = e1 + 1; const char *d2 = memchr(p, '$', (size_t)(end - p)); if (!d2) { lua_pushboolean(L, 0); return 1; }
  size_t shex = (size_t)(d2 - p), hhex = (size_t)(end - d2 - 1);
  if (shex == 0 || (shex & 1) || shex > 128 || hhex != 64) { lua_pushboolean(L, 0); return 1; }
  unsigned char salt[64], want[32], got[32];
  for (size_t i = 0; i < shex / 2; i++) { int a = hexval(p[2 * i]), b = hexval(p[2 * i + 1]); if (a < 0 || b < 0) { lua_pushboolean(L, 0); return 1; } salt[i] = (unsigned char)(a * 16 + b); }
  for (int i = 0; i < 32; i++) { int a = hexval(d2[1 + 2 * i]), b = hexval(d2[2 + 2 * i]); if (a < 0 || b < 0) { lua_pushboolean(L, 0); return 1; } want[i] = (unsigned char)(a * 16 + b); }
  pbkdf2_sha256((const unsigned char *)pw, pl, salt, shex / 2, (uint32_t)it, got, 32);
  unsigned char diff = 0; for (int i = 0; i < 32; i++) diff |= (unsigned char)(got[i] ^ want[i]);   /* tempo constante */
  lua_pushboolean(L, diff == 0); return 1;
}

static int fill_random(unsigned char *p, size_t n) {
#ifdef HAVE_GETRANDOM
  { size_t g = 0; while (g < n) { ssize_t r = getrandom(p + g, n - g, 0); if (r <= 0) break; g += (size_t)r; } if (g == n) return 1; }
#endif
  int fd = open("/dev/urandom", O_RDONLY); if (fd < 0) return 0;
  size_t got = 0; while (got < n) { ssize_t r = read(fd, p + got, n - got); if (r <= 0) break; got += (size_t)r; }
  close(fd); return got == n;
}
static int l_random(lua_State *L) {
  lua_Integer n = luaL_checkinteger(L, 1); luaL_argcheck(L, n >= 1 && n <= 4096, 1, "1..4096");
  unsigned char b[4096]; if (!fill_random(b, (size_t)n)) return luaL_error(L, "random unavailable");
  lua_pushlstring(L, (const char *)b, (size_t)n); return 1;
}
static int l_random_hex(lua_State *L) {
  lua_Integer n = luaL_checkinteger(L, 1); luaL_argcheck(L, n >= 1 && n <= 4096, 1, "1..4096");
  unsigned char b[4096]; if (!fill_random(b, (size_t)n)) return luaL_error(L, "random unavailable");
  push_hex(L, b, (size_t)n); return 1;
}

/* ---------------- tempo e log ---------------- */
static long long now_ms_inj(vl_ctx *c) { return c->now_ms + (mono_ns() - c->start_ns) / 1000000LL; }
static int l_time_now(lua_State *L) { lua_pushinteger(L, now_ms_inj(g_ctx)); return 1; }
static int l_os_time(lua_State *L) { lua_pushinteger(L, now_ms_inj(g_ctx) / 1000); return 1; }
static int l_log(lua_State *L) {
  vl_ctx *c = g_ctx; int n = lua_gettop(L);
  for (int i = 1; i <= n; i++) {
    size_t l; const char *s = luaL_tolstring(L, i, &l);
    if (c->log.len < c->lim->max_log) { size_t room = c->lim->max_log - c->log.len; vb_bytes(&c->log, s, l < room ? l : room); }
    if (i < n && c->log.len < c->lim->max_log) vb_u8(&c->log, '\t');
    lua_pop(L, 1);
  }
  if (c->log.len < c->lim->max_log) vb_u8(&c->log, '\n');
  return 0;
}

/* ---------------- banco ---------------- */
static int utf8_ok(const unsigned char *s, size_t n) {
  size_t i = 0;
  while (i < n) {
    unsigned char c = s[i];
    if (c == 0) return 0;
    if (c < 0x80) { i++; continue; }
    size_t k;
    if (c >= 0xC2 && c <= 0xDF) k = 1; else if (c >= 0xE0 && c <= 0xEF) k = 2; else if (c >= 0xF0 && c <= 0xF4) k = 3; else return 0;
    if (i + k >= n) return 0;
    for (size_t j = 1; j <= k; j++) if ((s[i + j] & 0xC0) != 0x80) return 0;
    if (c == 0xE0 && s[i + 1] < 0xA0) return 0;   /* overlong */
    if (c == 0xED && s[i + 1] >= 0xA0) return 0;  /* surrogate */
    if (c == 0xF0 && s[i + 1] < 0x90) return 0;
    if (c == 0xF4 && s[i + 1] >= 0x90) return 0;
    i += k + 1;
  }
  return 1;
}

static int do_db(lua_State *L, int want_rows) {
  vl_ctx *c = g_ctx;
  size_t sl; const char *sql = luaL_checklstring(L, 1, &sl);
  if (++c->db_calls > c->lim->max_db_calls) vl_abort(c, VL_QUOTA, "database call limit exceeded");
  int np = 0;
  if (!lua_isnoneornil(L, 2)) { luaL_checktype(L, 2, LUA_TTABLE); np = (int)lua_rawlen(L, 2); }
  vbuf pb; vb_init(&pb); vb_u32(&pb, (uint32_t)np);
  for (int i = 1; i <= np; i++) {
    lua_rawgeti(L, 2, i);
    switch (lua_type(L, -1)) {
      case LUA_TNIL: vb_u8(&pb, VW_NULL); break;
      case LUA_TBOOLEAN: vb_u8(&pb, VW_INT); vb_i64(&pb, lua_toboolean(L, -1)); break;
      case LUA_TNUMBER: if (lua_isinteger(L, -1)) { vb_u8(&pb, VW_INT); vb_i64(&pb, lua_tointeger(L, -1)); } else { vb_u8(&pb, VW_REAL); vb_f64(&pb, lua_tonumber(L, -1)); } break;
      case LUA_TSTRING: { size_t n; const char *s = lua_tolstring(L, -1, &n); vb_u8(&pb, utf8_ok((const unsigned char *)s, n) ? VW_TEXT : VW_BLOB); vb_str(&pb, s, n); break; }
      default: vb_free(&pb); return luaL_error(L, "db: unsupported parameter type at %d", i);
    }
    lua_pop(L, 1);
  }
  if (pb.oom) { vb_free(&pb); vl_abort(c, VL_OOM, "out of memory"); }
  unsigned char *res = NULL; size_t rl = 0;
  int hr = c->host->db_exec(c->host->ud, (const unsigned char *)sql, sl, pb.p, pb.len, &res, &rl);
  vb_free(&pb);
  c->tmp[0] = res;
  if (hr != 0 || !res) vl_abort(c, VL_HOST_FAIL, "database host unavailable");
  vrd r; vr_init(&r, res, rl);
  int status = vr_u8(&r);
  if (status != 0) {
    size_t ml; const unsigned char *m = vr_str(&r, &ml);
    char msg[200]; size_t k = ml < sizeof msg - 1 ? ml : sizeof msg - 1; if (m) memcpy(msg, m, k); else k = 0; msg[k] = 0;
    free(res); c->tmp[0] = NULL;
    switch (status) {
      case VDB_ERR_FORBIDDEN: vl_abort(c, VL_SANDBOX, msg);
      case VDB_ERR_FULL:      vl_abort(c, VL_QUOTA, msg);
      case VDB_ERR_LIMIT:     vl_abort(c, VL_QUOTA, msg);
      case VDB_ERR_TIMEOUT:   vl_abort(c, VL_TIMEOUT, msg);
      default: return luaL_error(L, "db: %s", msg);
    }
  }
  int64_t changes = vr_i64(&r), rowid = vr_i64(&r);
  uint32_t ncols = vr_u32(&r);
  if (r.err || ncols > 1024) { free(res); c->tmp[0] = NULL; return luaL_error(L, "db: corrupt reply"); }
  struct colname { const unsigned char *p; size_t n; } *cols = (struct colname *)calloc(ncols ? ncols : 1, sizeof *cols);
  if (!cols) vl_abort(c, VL_OOM, "out of memory");
  c->tmp[1] = cols;
  for (uint32_t i = 0; i < ncols; i++) cols[i].p = vr_str(&r, &cols[i].n);
  uint32_t nrows = vr_u32(&r);
  if (want_rows) {
    lua_createtable(L, (int)(nrows > 4096 ? 4096 : nrows), 0);
    for (uint32_t i = 0; i < nrows && !r.err; i++) {
      lua_createtable(L, 0, (int)ncols);
      for (uint32_t j = 0; j < ncols; j++) {
        lua_pushlstring(L, (const char *)cols[j].p, cols[j].n);
        int tag = vr_u8(&r); size_t n; const unsigned char *b;
        switch (tag) {
          case VW_INT: lua_pushinteger(L, vr_i64(&r)); break;
          case VW_REAL: lua_pushnumber(L, vr_f64(&r)); break;
          case VW_TEXT: case VW_BLOB: b = vr_str(&r, &n); lua_pushlstring(L, (const char *)b, n); break;
          default: lua_pushnil(L); break;
        }
        lua_rawset(L, -3);
      }
      lua_rawseti(L, -2, (lua_Integer)i + 1);
    }
  } else {
    lua_createtable(L, 0, 2);
    lua_pushinteger(L, changes); lua_setfield(L, -2, "changes");
    lua_pushinteger(L, rowid); lua_setfield(L, -2, "last_insert_rowid");
  }
  int bad = r.err;
  free(cols); c->tmp[1] = NULL; free(res); c->tmp[0] = NULL;
  if (bad) return luaL_error(L, "db: corrupt reply");
  return 1;
}
static int l_db_query(lua_State *L) { return do_db(L, 1); }
static int l_db_exec(lua_State *L) { return do_db(L, 0); }

/* ---------------- montagem do ambiente ---------------- */
static void kill_global(lua_State *L, const char *name) { lua_pushnil(L); lua_setglobal(L, name); }
static void reg(lua_State *L, const char *tbl, const char *name, lua_CFunction f) {
  lua_getglobal(L, tbl); lua_pushcfunction(L, f); lua_setfield(L, -2, name); lua_pop(L, 1);
}
static void new_table_global(lua_State *L, const char *name) { lua_newtable(L); lua_setglobal(L, name); }

static void build_env(vl_ctx *c) {
  lua_State *L = c->L;
  luaL_requiref(L, "_G", luaopen_base, 1); lua_pop(L, 1);
  luaL_requiref(L, "string", luaopen_string, 1); lua_pop(L, 1);
  luaL_requiref(L, "table", luaopen_table, 1); lua_pop(L, 1);
  luaL_requiref(L, "math", luaopen_math, 1); lua_pop(L, 1);
  luaL_requiref(L, "utf8", luaopen_utf8, 1); lua_pop(L, 1);
  static const char *banned[] = { "dofile", "loadfile", "load", "collectgarbage", "print", "warn", "require", "package", "io", "debug", "coroutine", NULL };
  for (int i = 0; banned[i]; i++) kill_global(L, banned[i]);
  lua_getglobal(L, "string"); lua_pushnil(L); lua_setfield(L, -2, "dump"); lua_pop(L, 1);
  /* os: só os.time (valor injetado) */
  new_table_global(L, "os"); reg(L, "os", "time", l_os_time);
  new_table_global(L, "time"); reg(L, "time", "now", l_time_now);
  new_table_global(L, "crypto");
  reg(L, "crypto", "sha256", l_sha256); reg(L, "crypto", "sha256_raw", l_sha256_raw); reg(L, "crypto", "hmac_sha256", l_hmac);
  reg(L, "crypto", "hex", l_hex); reg(L, "crypto", "pbkdf2", l_pbkdf2); reg(L, "crypto", "hash_password", l_hash_password); reg(L, "crypto", "verify_password", l_verify_password); reg(L, "crypto", "random", l_random); reg(L, "crypto", "random_hex", l_random_hex);
  new_table_global(L, "db"); reg(L, "db", "query", l_db_query); reg(L, "db", "exec", l_db_exec);
  lua_pushcfunction(L, l_log); lua_setglobal(L, "log");
  /* 'http' fica desligado de propósito: não existe. */
}

static size_t url_decode(const char *s, size_t n, char *out) {
  size_t o = 0;
  for (size_t i = 0; i < n; i++) {
    if (s[i] == '+') out[o++] = ' ';
    else if (s[i] == '%' && i + 2 < n) { int a = hexval((unsigned char)s[i + 1]), b = hexval((unsigned char)s[i + 2]); if (a >= 0 && b >= 0) { out[o++] = (char)(a * 16 + b); i += 2; } else out[o++] = '%'; }
    else out[o++] = s[i];
  }
  return o;
}
static void push_req(vl_ctx *c, const vlua_request *rq) {
  lua_State *L = c->L;
  lua_createtable(L, 0, 6);
  lua_pushstring(L, rq->method ? rq->method : "GET"); lua_setfield(L, -2, "method");
  lua_pushstring(L, rq->path ? rq->path : "/"); lua_setfield(L, -2, "path");
  { const char *q = rq->query ? rq->query : ""; size_t ql = strlen(q); if (ql > 4096) ql = 4096;
    lua_pushlstring(L, q, ql); lua_setfield(L, -2, "qs");               /* string crua (a que o gateway assina) */
    lua_newtable(L);                                                      /* req.query = tabela, como no FUNCTIONS.md */
    size_t i = 0;
    while (i < ql) {
      size_t j = i; while (j < ql && q[j] != '&') j++;
      if (j > i) {
        size_t eq = i; while (eq < j && q[eq] != '=') eq++;
        char kb[4096], vb[4096]; size_t kn = url_decode(q + i, eq - i, kb), vn = eq < j ? url_decode(q + eq + 1, j - eq - 1, vb) : 0;
        if (kn) { lua_pushlstring(L, kb, kn); lua_pushlstring(L, vb, vn); lua_rawset(L, -3); }
      }
      i = j + 1;
    }
    lua_setfield(L, -2, "query"); }
  lua_pushlstring(L, (const char *)rq->body, rq->body_len); lua_setfield(L, -2, "body");
  lua_newtable(L);
  const char *h = rq->headers;
  while (h && *h) {
    const char *k = h, *ke = strchr(k, '\n'); if (!ke) break;
    const char *v = ke + 1, *ve = strchr(v, '\n'); if (!ve) break;
    lua_pushlstring(L, k, (size_t)(ke - k)); lua_pushlstring(L, v, (size_t)(ve - v)); lua_rawset(L, -3);
    h = ve + 1;
  }
  lua_setfield(L, -2, "headers");
}

static void script_fail(vl_ctx *c, vlua_result *out, const char *prefix, const char *msg) {
  (void)c;
  out->code = VL_SCRIPT_ERROR; out->status = 500;
  snprintf(out->err, sizeof out->err, "%s%s", prefix, msg ? msg : "?");
}

static void run_inner(vl_ctx *c, const vlua_request *rq, vlua_result *out) {
  lua_State *L = lua_newstate(vl_alloc, c);
  if (!L) vl_abort(c, VL_OOM, "cannot create state");
  c->L = L;
  lua_atpanic(L, l_panic);
  build_env(c);
  lua_sethook(L, hook, LUA_MASKCOUNT, 1000);

  /* prelúdio */
  if (luaL_loadbufferx(L, (const char *)VL_PRELUDE, VL_PRELUDE_LEN, "=prelude", "t") != LUA_OK || lua_pcall(L, 0, 1, 0) != LUA_OK) {
    script_fail(c, out, "prelude: ", lua_tostring(L, -1)); return;
  }
  int run_ref = luaL_ref(L, LUA_REGISTRYINDEX);

  /* código do cliente (texto apenas; bytecode é recusado pelo modo "t") */
  if (luaL_loadbufferx(L, rq->code, rq->code_len, "=fn", "t") != LUA_OK) { script_fail(c, out, "compile: ", lua_tostring(L, -1)); return; }
  if (lua_pcall(L, 0, 0, 0) != LUA_OK) { script_fail(c, out, "init: ", lua_tostring(L, -1)); return; }
  lua_getglobal(L, "handle");                   /* pode ser nil: o prelúdio decide (rotas de efeitos não usam handle) */
  lua_rawgeti(L, LUA_REGISTRYINDEX, run_ref);   /* run */
  lua_insert(L, -2);                            /* run, handle */
  push_req(c, rq);                              /* run, handle, req */
  if (lua_pcall(L, 2, 3, 0) != LUA_OK) { script_fail(c, out, "", lua_tostring(L, -1)); return; }
  /* pilha: status, headers, body */
  int ok; lua_Integer st = lua_tointegerx(L, -3, &ok);
  if (!ok || st < 100 || st > 599) { script_fail(c, out, "", "invalid status code"); return; }
  size_t bl; const char *body = lua_tolstring(L, -1, &bl);
  if (!body) { script_fail(c, out, "", "invalid body"); return; }
  if (bl > c->lim->max_resp_body) { out->code = VL_QUOTA; snprintf(out->err, sizeof out->err, "response body too large (%zu bytes)", bl); return; }
  out->status = (int)st;
  out->body = (unsigned char *)malloc(bl ? bl : 1); if (bl) memcpy(out->body, body, bl); out->body_len = bl;
  vbuf hb; vb_init(&hb);
  size_t fxb = 0;                               /* bytes do cabeçalho reservado de efeitos (não contam no teto de 8 KB dos demais) */
  if (lua_istable(L, -2)) {
    lua_pushnil(L);
    while (lua_next(L, -3)) {
      if ((lua_type(L, -2) == LUA_TSTRING) && (lua_type(L, -1) == LUA_TSTRING || lua_type(L, -1) == LUA_TNUMBER)) {
        size_t kl, vl; const char *k = lua_tolstring(L, -2, &kl); lua_pushvalue(L, -1); const char *v = lua_tolstring(L, -1, &vl);
        int is_fx = (kl == sizeof(VL_FX_HEADER) - 1 && memcmp(k, VL_FX_HEADER, kl) == 0);
        if (is_fx && vl > VL_FX_MAX) { script_fail(c, out, "", "fx effects header too large"); vb_free(&hb); return; }
        if ((is_fx || hb.len - fxb + kl + vl + 2 <= 8192) && !memchr(k, '\n', kl) && !memchr(k, '\r', kl)) {
          size_t before = hb.len;
          vb_bytes(&hb, k, kl); vb_u8(&hb, '\n');
          for (size_t i = 0; i < vl; i++) vb_u8(&hb, (v[i] == '\n' || v[i] == '\r') ? ' ' : (unsigned char)v[i]);
          vb_u8(&hb, '\n');
          if (is_fx) fxb = hb.len - before;
        }
        lua_pop(L, 1);
      }
      lua_pop(L, 1);
    }
  }
  out->headers = (char *)malloc(hb.len + 1); if (hb.len) memcpy(out->headers, hb.p, hb.len); out->headers[hb.len] = 0;
  vb_free(&hb);
  out->code = VL_OK;
}

void vlua_run(const vlua_request *rq, const vlua_limits *lim, const vlua_host *host, vlua_result *out) {
  memset(out, 0, sizeof *out);
  vl_ctx *c = (vl_ctx *)calloc(1, sizeof *c);
  if (!c) { out->code = VL_OOM; snprintf(out->err, sizeof out->err, "no memory"); return; }
  c->lim = lim; c->host = host; c->max_mem = lim->max_mem; c->pat_budget = lim->pattern_budget; c->now_ms = rq->now_ms;
  vb_init(&c->log);
  g_abort_req = 0;
  c->start_ns = mono_ns(); c->deadline_ns = c->start_ns + (long long)lim->max_ms * 1000000LL;
  long long cpu0 = cpu_ns();
  g_ctx = c;
  if (setjmp(c->jb) == 0) run_inner(c, rq, out);
  else { out->code = c->code; snprintf(out->err, sizeof out->err, "%s", c->err); out->status = 0; free(out->body); out->body = NULL; out->body_len = 0; free(out->headers); out->headers = NULL; }
  g_ctx = NULL;
  out->cpu_ms = (long)((cpu_ns() - cpu0) / 1000000LL);
  out->instr = c->instr; out->peak_mem = c->peak; out->db_calls = c->db_calls;
  if (c->log.len) { out->log = (char *)malloc(c->log.len + 1); memcpy(out->log, c->log.p, c->log.len); out->log[c->log.len] = 0; out->log_len = c->log.len; }
  vb_free(&c->log);
  free(c->tmp[0]); free(c->tmp[1]);
  arena_free_all(c);
  free(c);
}

void vlua_result_free(vlua_result *r) { free(r->headers); free(r->body); free(r->log); memset(r, 0, sizeof *r); }
