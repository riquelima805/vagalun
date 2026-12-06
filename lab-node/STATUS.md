# STATUS — Lab Node (Node.js)

## Feito (testado: `npm test` = 15/15 aqui, Linux x64, Node 22)
- Protocolo igual ao do app: `register` assinado, `relay`/`relay_response`, `invoke`, `fn_deploy` (pacote do gateway e single-file do dono), `fn_backup_info/get`,
  `fn_restore_put`, `fn_delete`, `fn_status`; anti-replay, janela de tempo, época (`stale_epoch`), `unknown_bundle`, FX (`x-vagalun-fx` → `fx`), resposta assinada pelo nó.
- Núcleo nativo `vl-host` (mesmo Lua/SQLite do app) compilado e funcionando; OOM, recursão, laço infinito e `io/os` ausentes verificados.
- Reconexão com backoff + failover entre vários signalings + aprendizado de `signalers`; ping/pong de 20 s que derruba conexão meio-morta.
- **Nome do nó** (`NODE_NAME`, prefixo `lab-`).
- Backup automático, cifra, espelho, hook, rotação, backup no shutdown, recuperação no boot (banco e disco inteiro), CLI.
- Otimização p/ 1 GB: processo curto por pedido, limites de SO, admissão por RAM livre, fila, systemd com `MemoryMax`.
- Instalador (`scripts/install-vps.sh`) e `.env.example`.

## Falta / não verificado
1. **Não rodei contra o seu signaling e gateway reais** (só um signaling falso com o mesmo roteamento). Primeiro teste real: subir o nó, liberar `lab-vps1` no gateway, fazer deploy e invoke de um site.
2. **Testes de segurança do sandbox só em parte**: rodei OOM/recursão/laço/`io`. Falta rodar `host_test.c`/`fx_test.c` do projeto contra o `vl-host` e um teste de carga longo (soak) na VPS.
3. **Isolamento**: processos `vl-host` rodam com o mesmo usuário do nó (limitados por RLIMIT, systemd e pelo sandbox Lua). Sem seccomp/namespaces — recomendável adicionar se for hospedar código de terceiros desconhecidos.
4. **Desempenho**: 1 processo novo por pedido (~4 ms). Se precisar de mais, trocar por processos quentes por cliente (como o app) — não feito.
5. `maxPerSite > 1` usa SQLite WAL com `busy_timeout`; não é a serialização de transação do `DbService.kt` (o padrão 1 = serial, igual ao app).
6. Backup remoto fora da VPS depende de você configurar `BACKUP_MIRROR_DIR`/`BACKUP_HOOK`. O `.vlbak` é lido inteiro na memória ao importar (limite = cota, 32 MB).
7. Compilar o SQLite na VPS de 1 GB: o instalador cria swap temporária; alternativa é compilar em outra máquina de mesma arquitetura e copiar `native/vl-host`.
8. Não há métricas/dashboard (só `STATUS_PORT` com `/health`) nem a telemetria/Limits Lab do app.
