# Vagalun Lab Node (Node.js) — nó de backend Lua para VPS

Versão em Node.js do nó **Functions Lab** do Android: executa o backend dos clientes (Lua 5.4 em sandbox + um SQLite por cliente),
fala o **mesmo protocolo** (assinaturas Ed25519 idênticas às de `Protocol.kt` / `functionsSign.js`) pelo **signaling**, e tem **backup automático**.
Pensado para uma VPS de **1 GB de RAM**, ligado 24 h, para sempre haver pelo menos um nó de backend online.

## Como funciona
```
gateway -> signaling (relay) -> src/signaling.js -> handler.js (confia só no gateway, verifica assinatura, anti-replay, época, admissão)
        -> engine.js -> spawn de native/vl-host (Lua + SQLite, 1 processo curto por pedido, com RLIMIT de memória/CPU/arquivo e relógio)
```
`native/vl-host` reaproveita **o mesmo núcleo C do app** (`vlua`, `vdb`, Lua 5.4.7 patchado, SQLite 3.54): mesmos limites (instruções, memória, tempo,
chamadas de banco, regex), mesmo authorizer de SQL, mesmo prelúdio (`json`, `crypto`, `kv`, `db`, `fx`...). Só o transporte mudou (processo + pipe, em vez de Binder).

## Nome do nó no signaling
`NODE_NAME=lab-vps1` no `.env` (precisa começar com `lab-`). Sem isso o nome é `lab-<12 hex da chave>`, como no app.
**Libere o nome no gateway:** `FUNCTIONS_LAB_NODES=lab-vps1` (ou `POST /admin/functions/nodes {"add":["lab-vps1"]}`) e ponha a `gatewayPubkey` do gateway em `GATEWAY_PUBKEYS`.
O signaling trava o nome na chave do nó (`data/identity.json`): por isso essa chave entra no backup.

## Instalar na VPS
```bash
# Node >= 18 já instalado
sudo bash scripts/install-vps.sh        # cria usuário, compila o vl-host (swap temporária no build), instala o systemd
sudo nano /opt/vagalun-lab-node/.env    # NODE_NAME, SIGNALING_URLS, GATEWAY_PUBKEYS, BACKUP_PASSPHRASE
sudo systemctl restart vagalun-lab-node && journalctl -u vagalun-lab-node -f
```
Manual: `npm install && make -C native && cp .env.example .env && node src/index.js`.

## Backup (não perder dados)
| O quê | Como |
|---|---|
| Bancos dos clientes | A cada `BACKUP_INTERVAL_MIN` (30), **só se mudou**: snapshot online do SQLite (consistente com o banco em uso) → `.vlbak` em `BACKUP_DIR/<cliente>/`, mantém `BACKUP_KEEP` (12) |
| Estado do nó | Chave/identidade + meta (versão, `leaseEpoch`) + código de todos os clientes → `BACKUP_DIR/_node/` |
| Cifra | `BACKUP_PASSPHRASE` → AES-256-GCM (PBKDF2 200k). **Mesmo formato `.vlbak` do app**: o app importa o que o nó gera e vice-versa |
| Fora da VPS | `BACKUP_MIRROR_DIR` (outro disco) e/ou `BACKUP_HOOK` (ex.: `rclone copy "$VL_BACKUP_FILE" remoto:`) |
| Desligar | `SIGTERM`/`systemctl stop` faz um backup final |
| Boot: banco sumiu/corrompido | Guarda o corrompido (`.corrupt-<ts>`) e restaura o backup válido mais recente (local, depois espelho) |
| Boot: disco novo/zerado | Se há backup de estado, restaura identidade (mesmo nome e chave), clientes e bancos |
| `fn_delete` | Faz um último `.vlbak` antes de apagar |
| Remoto (gateway) | `fn_backup_info/get` e `fn_restore_put` assinados, com `integrity_check` antes de trocar e mantendo o banco anterior se falhar |

CLI: `node src/cli.js info | backup-all | export <cliente> [arq] | import <cliente> <arq.vlbak> | restore-latest <cliente> | restore-state <arq> | list-backups`.
**Guarde a `BACKUP_PASSPHRASE` fora da VPS.** Sem ela os `.vlbak` cifrados não abrem; sem cifra, a chave do nó fica em claro no backup.

## Memória (1 GB)
Node ~60 MB (`--max-old-space-size=128`); cada `vl-host` vive só durante o pedido (Lua ≤ 16 MB, SQLite heap ≤ 64 MB, `RLIMIT_AS` 256 MB). `MAX_CONCURRENT=3`,
recusa `busy` se a RAM livre < `MIN_FREE_MB` (80). systemd limita o serviço a 450 MB. Medido aqui: ~4 ms por pedido, ~250 req/s num site, Node ~59 MB RSS.

## Testes
`npm test` — 15 cenários de ponta a ponta com signaling falso e o `functionsSign.js` real do gateway: deploy (+migração), invoke, replay, assinatura
adulterada, `unknown_bundle`, timeout de laço infinito, backup/restore remotos, restauração automática (banco apagado, corrompido, **disco inteiro perdido**), export `.vlbak`.
