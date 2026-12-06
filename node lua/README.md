# Vagalun Functions Lab (APK de teste fechado)

Nó Android que executa backends de clientes em **Lua 5.4 (sandbox)** com **SQLite por cliente**. Projeto Gradle **independente**
(`com.vagalun.functionslab`): não altera o app principal nem o `settings.gradle.kts`/CI da raiz.

## Compilar
Abra `functions-lab/` no Android Studio (baixa NDK e CMake 3.22.1) ou `./gradlew :app:assembleDebug`. minSdk 29, targetSdk 34.
Testes: `./gradlew :app:testDebugUnitTest` (JVM) e, sem Android, o núcleo nativo: `make -C app/src/main/cpp/test` (precisa de gcc).
CI de exemplo em `ci/functions-lab.yml` (copie para `.github/workflows/` se quiser).

## Arquitetura
```
gateway -> relay do signaling -> FunctionsService (fg, specialUse) -> FunctionsRequestHandler (assina/admite) -> FunctionsEngine
   -> Binder -> processo ISOLADO por cliente (Lua)  --IDbSession (capability de 1 cliente)-->  processo :db (SQLite, 1 arquivo por cliente)
```
O processo isolado não abre arquivos do app, por isso o SQLite fica em `:db`. Se o SQLite tiver um bug, o estrago fica nesse processo.

## Segurança (resumo)
- `invoke` e `fn_deploy` são **assinados (Ed25519) pelo gateway**; o `from` do relay NÃO é confiável. Chaves em **Config**: `Gateways autorizados`
  e `Donos de site autorizados` (pubkey base58). O gateway mostra a dele em `GET /admin/functions/status` (`gatewayPubkey`).
- Anti-replay (reqId + janela de ±120 s), época antiga recusada em escrita, hash do pacote conferido, SQL proibido barrado pelo authorizer.
- `__gc` é recusado (o Lua desliga o hook de instruções em finalizadores).

## Protocolo (cabeçalho JSON + corpo; no relay: `{type:relay,to,requestId,header,payloadBase64}`)
Textos canônicos assinados (iguais em `protocol/Protocol.kt` e `sever/gateway/functionsSign.js`; testados com vetores cruzados Node↔Kotlin):
```
invoke : vagalun-invoke-v1 \n tenantId \n siteId \n epoch \n reqId \n method \n path \n qs \n maxMs \n ts \n sha256(corpo)
deploy : vagalun-fn-deploy-v2 \n tenantId \n siteId \n version \n bundleHash \n sha256(corpo) \n ts          (pacote do gateway)
deploy : vagalun-fn-v1 \n tenantId \n siteId \n version \n sha256(código) \n main.lua \n ownerPubkey          (single-file, do dono)
ops    : vagalun-fn-op-v1 \n op \n tenantId \n ts \n args...        (backup_info, backup_get, restore_put, delete)
```
Resposta: `ok, status, headers, cpuMs, instr, dbReads, dbWrites, bytesOut, wallMs, peakMemKb, err (CÓDIGO), detail (texto), reqId, bodySha256, nodePubkey, nodeSig`.
Códigos: busy, low_battery, thermal, timeout, oom, quota, sandbox_violation, bad_signature, stale_epoch (+ unknown_bundle, script_error, not_found, bad_request, forbidden, network_not_allowed, host_fail).

## Host API (Lua)
`req{method,path,query(tabela),qs,headers,body,json()}`, retorno `{status,headers,json|body}` ou string; `db.query/exec/tx`, `kv.get/set/del`,
`json.encode/decode (+parse/stringify)`, `crypto.sha256/sha256_raw/hmac_sha256/hex/random/random_hex/pbkdf2/hash_password/verify_password`,
`time.now`, `os.time`, `log`. Sem io/os/debug/load/require/coroutine/http. **Pacote = 1 arquivo Lua de entrada** (`fn/main.lua`) + migrações `fn/migrations/NNN_*.sql`;
`require` de outros arquivos Lua NÃO funciona.

## Backup (dono do site)
Snapshot consistente (API de backup online do SQLite). Pelo app: aba **Clientes → Backup/Restaurar** (`.vlbak`, cifrável com senha, AES-256-GCM).
Remoto: `fn_backup_info/get` e `fn_restore_put` assinados (CLI `tools/invoke-cli.js` ou `/admin/functions/backup|restore` do gateway).
A restauração valida com `integrity_check` antes de trocar o banco e mantém o anterior se falhar.

## Limits Lab
Aba **Limits Lab**: ~45 testes pelo caminho real. Rode primeiro o grupo **Diagnóstico do ambiente**. Testes de horas (Doze, troca de rede, app morto) são
coletados pelo monitor enquanto o nó está ligado e aparecem no fim do relatório.

## O que NÃO foi validado fora de um aparelho
`bindIsolatedService` + `libvlua.so` no processo isolado em todas as versões do Android; reinício automático do `:db` após ser morto; Compose (UI).

## Resultados medidos em aparelho real
Moto One Fusion (Android 11, API 30), APK `0.2-lab`, 51 testes automáticos: **50/51** (a falha era um teste calibrado errado; corrigido na 0.3).
Validado no aparelho: processo isolado carrega `libvlua.so` e roda Lua; Lua→Binder→`:db`→SQLite; ATTACH/DETACH/PRAGMA barrados; migrações e `hash_password`;
cota de banco com `integrity_check` ok; **processo `:db` morto no meio de 272 lotes de escrita: banco íntegro, 0 lotes pela metade, `:db` reiniciou sozinho**;
isolamento entre clientes (processo isolado por cliente, schema do vizinho invisível); admissão (bateria/calor/rede); assinatura, replay, janela de tempo, época.
Números: invocação a quente 6–16 ms; Lua ≈ 29 Minstr/s (PC: ≈ 150); 1000 requisições com janela deslizante ≈ 30 req/s num único cliente (um escritor por banco);
PBKDF2 (20 000 it.) ≈ 35–70 ms por hash. **Partida a frio do processo isolado**: ~1,5 s na 1ª execução medida (por isso o prazo da requisição só começa com o processo pronto
e há pré-aquecimento após o deploy; ver `FunctionsEngine.invoke`).
Ainda sem medição: Doze por horas, troca Wi-Fi→4G, app morto pelo fabricante, bateria/hora com carga real (use o monitor "Soak").
Observação: no PC, o Lua compilado em -O0 ficou só ~8% mais lento que em -O2; o build debug provavelmente NÃO explica a velocidade do aparelho. O relatório mostra a velocidade e se o nativo está otimizado.

## Telemetria / aba "Dados" (0.4-lab)
Caixa-preta em `files/telemetry/` + exportação para **Download/VagalunLab/** (um `.json`). Aba **Dados**: memória ao vivo de cada processo (nó, `:db`, cada Lua isolado), RAM do sistema,
bateria/corrente, calor, rede, Doze, pool; botões Exportar TUDO / Resumo / Compartilhar. Cada rodada do Limits Lab é salva sozinha (JSON + texto). Resumo automático
(`…-checkpoint.json`) a cada 180 min e ao parar o nó.
Campos do export (`vagalun-lab-export-v1`): `summary` (picos de RSS/PSS por papel, RAM livre mínima, calor, bateria %/h e mW, lacunas/sono profundo, latência p50/p95/p99, erros, partidas a frio),
`now` (aparelho, SoC, RAM, props, processos completos, tenants), `samples[]` (60 s parado / 15 s com tráfego), `events[]`, `requestsNotable[]`, `labRuns[]`, `soakLog`, `exitReasons` (por que o Android matou processos, API 30+).
Processos isolados se medem sozinhos (`IRunner.procInfo`), pois o principal não lê /proc de outro UID. Config nova: processos Lua quentes (`maxWarm`) e segundos ociosos.
NÃO compilado fora de aparelho: rode `./gradlew :app:assembleDebug` e confira o primeiro build.

## Pedidos simultâneos por site (0.5-lab)
Config → "Pedidos simultâneos POR SITE" (`maxPerSite`, padrão 1 = serial como antes). Com N>1, até N pedidos do mesmo site rodam juntos, **cada um em seu próprio processo Lua isolado**
(slot 0..N-1; N× a RAM do site) — um timeout/OOM derruba só o processo daquele pedido. "Execuções simultâneas" (pool de threads, vale ao reiniciar o nó) deve ser ≥ N.
Banco: uma conexão por site continua; um pedido que abre transação (`BEGIN`) vira dono dela e os outros pedidos do site esperam o COMMIT/ROLLBACK/fim (dentro do prazo deles),
então transações nunca se misturam e continua 1 escritor por vez. Ganho esperado: sobrepõe CPU do Lua e leituras; escritas seguem em série. Contadores de leituras/escritas por pedido ficam aproximados com N>1.
Não coberto: SAVEPOINT fora de BEGIN.

## 0.6-lab (desempenho)
Cache de chaves Ed25519, `CachedProbe` (TTL 2 s) e `stageMs` no cabeçalho do invoke. Detalhes e próximos passos em `HANDOFF.md`. Não compilado fora de aparelho.

## Força bruta (tools/stress.js)
Teste de carga em degraus pelo caminho real (relay), com pedidos assinados. Veja o cabeçalho do arquivo e `HANDOFF.md`. Site de teste: `tools/stress-main.lua`.
