# Patches no Lua 5.4.7 (cópia vendorizada, MIT)

Fonte: https://github.com/lua/lua tag v5.4.7. Arquivos removidos de propósito (a sandbox não os pode ter):
`liolib`, `loslib`, `ldblib`, `loadlib`, `lcorolib`, `linit`, `lua.c`, `luac.c`.

1. `lstrlib.c` / `match()`: chama `vlua_pattern_tick()`; o hook de instruções não roda dentro de funções C,
   então find/match/gmatch/gsub têm um orçamento global de passos de backtracking por invocação.
2. `lstrlib.c` / `str_rep`: teto de tamanho vindo de `vlua_max_str()` (configurável) em vez de MAXSIZE.
3. `luaconf.h`: `LUAI_MAXSTACK` 1000000 -> 200000 (recursão profunda estoura mais cedo e mais barato).

SQLite: amalgamation 3.54.1 (domínio público), vindo do pacote npm better-sqlite3 13.1.1.
