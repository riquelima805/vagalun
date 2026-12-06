/* vwire.h — formato binário simples entre Lua (libvlua) e SQLite (libvdb). Little-endian.
 * Parâmetros: u32 n; n x { u8 tag; dados }   tag: 0 null | 1 i64 | 2 f64 | 3 texto(u32 len+bytes) | 4 blob(u32 len+bytes)
 * Resposta:   u8 status; se 0: i64 changes; i64 last_rowid; u32 ncols; ncols x str; u32 nrows; nrows*ncols x valor
 *             senão:   str(mensagem)       (str = u32 len + bytes)
 */
#ifndef VWIRE_H
#define VWIRE_H
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { VW_NULL = 0, VW_INT = 1, VW_REAL = 2, VW_TEXT = 3, VW_BLOB = 4 };
enum { VDB_OK = 0, VDB_ERR_SQL = 1, VDB_ERR_FORBIDDEN = 2, VDB_ERR_FULL = 3, VDB_ERR_LIMIT = 4, VDB_ERR_TIMEOUT = 5 };

typedef struct { unsigned char *p; size_t len, cap; int oom; } vbuf;

static inline void vb_init(vbuf *b) { b->p = NULL; b->len = b->cap = 0; b->oom = 0; }
static inline void vb_free(vbuf *b) { free(b->p); vb_init(b); }
static inline int vb_reserve(vbuf *b, size_t n) {
  if (b->oom) return 0;
  if (b->len + n <= b->cap) return 1;
  size_t nc = b->cap ? b->cap : 256;
  while (nc < b->len + n) nc *= 2;
  unsigned char *np = (unsigned char *)realloc(b->p, nc);
  if (!np) { b->oom = 1; return 0; }
  b->p = np; b->cap = nc; return 1;
}
static inline void vb_bytes(vbuf *b, const void *d, size_t n) { if (n && vb_reserve(b, n)) { memcpy(b->p + b->len, d, n); b->len += n; } }
static inline void vb_u8(vbuf *b, uint8_t v) { vb_bytes(b, &v, 1); }
static inline void vb_u32(vbuf *b, uint32_t v) { unsigned char t[4] = { (unsigned char)v, (unsigned char)(v >> 8), (unsigned char)(v >> 16), (unsigned char)(v >> 24) }; vb_bytes(b, t, 4); }
static inline void vb_i64(vbuf *b, int64_t v) { uint64_t u = (uint64_t)v; unsigned char t[8]; for (int i = 0; i < 8; i++) t[i] = (unsigned char)(u >> (8 * i)); vb_bytes(b, t, 8); }
static inline void vb_f64(vbuf *b, double d) { uint64_t u; memcpy(&u, &d, 8); vb_i64(b, (int64_t)u); }
static inline void vb_str(vbuf *b, const void *d, size_t n) { vb_u32(b, (uint32_t)n); vb_bytes(b, d, n); }

typedef struct { const unsigned char *p; size_t len, pos; int err; } vrd;
static inline void vr_init(vrd *r, const unsigned char *p, size_t len) { r->p = p; r->len = len; r->pos = 0; r->err = 0; }
static inline int vr_need(vrd *r, size_t n) { if (r->err || r->pos + n > r->len || r->pos + n < r->pos) { r->err = 1; return 0; } return 1; }
static inline uint8_t vr_u8(vrd *r) { if (!vr_need(r, 1)) return 0; return r->p[r->pos++]; }
static inline uint32_t vr_u32(vrd *r) { if (!vr_need(r, 4)) return 0; const unsigned char *t = r->p + r->pos; r->pos += 4; return (uint32_t)t[0] | ((uint32_t)t[1] << 8) | ((uint32_t)t[2] << 16) | ((uint32_t)t[3] << 24); }
static inline int64_t vr_i64(vrd *r) { if (!vr_need(r, 8)) return 0; uint64_t u = 0; for (int i = 0; i < 8; i++) u |= (uint64_t)r->p[r->pos + i] << (8 * i); r->pos += 8; return (int64_t)u; }
static inline double vr_f64(vrd *r) { int64_t i = vr_i64(r); uint64_t u = (uint64_t)i; double d; memcpy(&d, &u, 8); return d; }
/* devolve ponteiro para os bytes dentro do buffer (sem cópia) */
static inline const unsigned char *vr_str(vrd *r, size_t *n) { uint32_t l = vr_u32(r); if (!vr_need(r, l)) { *n = 0; return NULL; } const unsigned char *t = r->p + r->pos; r->pos += l; *n = l; return t; }
#endif
