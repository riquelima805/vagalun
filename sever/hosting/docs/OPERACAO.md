# Operação: backup off-site, Docker, logs JSON e sessão segura

Este patch NÃO divide o `server.js` em módulos (ficou de fora de propósito). Mexe em quatro frentes.

## 1. Backup do SQLite fora da máquina

O **worker** faz sozinho, a cada `BACKUP_INTERVAL_HOURS` (padrão 6 h):

1. snapshot consistente (`db.backup`, seguro com web e worker escrevendo em WAL);
2. `PRAGMA integrity_check` no snapshot, e banco corrompido nunca é enviado;
3. gzip + **AES-256-GCM** (o banco tem hash de senha, e-mail e saldo de todos);
4. upload para um bucket S3-compatível (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO) + conferência de tamanho com `HEAD`;
5. apaga o snapshot em claro (e `-wal`/`-shm`); guarda só os `BACKUP_LOCAL_KEEP` últimos arquivos (já criptografados) em `data/backups/`;
6. pinga `BACKUP_HEARTBEAT_URL` (opcional).

Não repete a cada reinício do worker (o estado fica na tabela `job_state`), e depois de uma falha espera `BACKUP_RETRY_MINUTES` antes de tentar de novo. O `/health` mostra `lastBackupAt`, que só informa e **não** derruba o servidor se o backup falhar.

### Configurar (no `.env`)

```
BACKUP_S3_BUCKET=meu-bucket-de-backup
BACKUP_S3_ENDPOINT=https://<conta>.r2.cloudflarestorage.com   # vazio = AWS
BACKUP_S3_REGION=auto
BACKUP_S3_ACCESS_KEY_ID=...
BACKUP_S3_SECRET_ACCESS_KEY=...
BACKUP_ENCRYPTION_KEY=...   # node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
BACKUP_HEARTBEAT_URL=https://hc-ping.com/<uuid>
```

* **Guarde `BACKUP_ENCRYPTION_KEY` fora do servidor** (gerenciador de senhas). Sem ela o backup não abre. O código se recusa a enviar sem a chave, a menos que `BACKUP_ALLOW_UNENCRYPTED=true`.
* Crie a credencial do servidor **sem permissão de apagar** (sem `DeleteObject`; precisa de `PutObject`, `GetObject` e `ListBucket`). Os nomes têm carimbo de data/hora, então nada é sobrescrito, e um servidor invadido não consegue destruir os backups. Ligue também o versionamento do bucket.
* **Retenção remota:** configure uma regra de ciclo de vida no bucket (ex.: apagar após 30 dias). O código nunca apaga nada remoto.
* **Heartbeat:** use healthchecks.io / Cronitor / Uptime Kuma (push) com período de ~8 h. Backup que falha em silêncio é o pior caso, e o aviso por *ausência* de ping cobre inclusive o worker parado.

### Testar agora / rodar à mão

```
npm run backup                 # snapshot + criptografa + envia
npm run backup -- --local-only # só o arquivo local
```

### Restaurar (ensaie isto uma vez, antes de precisar)

```
docker compose stop web worker                      # os dois mantêm o arquivo aberto
node scripts/restore-sqlite.js --latest --force     # ou --key <objeto> | --file <arquivo baixado>
docker compose start web worker
```

Ele baixa, **autentica** (chave errada/adulteração = erro, nada é tocado), descompacta, roda `integrity_check` e só então troca o arquivo. O banco antigo (com `-wal`/`-shm`) vai para `hosting.sqlite.pre-restore-<carimbo>`. Sem `--force` ele recusa sobrescrever.

### O que o backup NÃO cobre (importante)

* **`site-keys.json`**: as chaves Ed25519 dos sites **não estão no SQLite**. No Docker ficam em `/app/data/site-keys.json` (volume). Sem elas você não assina mais os sites já publicados. Faça cópia dessa pasta por outro meio (snapshot do volume, ou `docker cp` para um cofre) até este arquivo entrar no backup.
* `sites/`, `uploads/`, `drafts/` (conteúdo dos clientes), e o `.env` (segredos).
* RPO = `BACKUP_INTERVAL_HOURS`: no pior caso você perde esse intervalo de cadastros/pagamentos. Para menos, baixe o intervalo (o custo é pequeno) ou considere Litestream.

## 2. Docker e logs em JSON

```
cp .env.example .env   # preencha
docker compose up -d --build
```

* `Dockerfile` multi-stage (build do React → deps de produção → imagem final com `ffmpeg` e `tini`), roda como usuário `node`, com `HEALTHCHECK` em `/health`. Os segredos **não** entram na imagem (`.dockerignore` exclui `.env`).
* `docker-compose.yml`: `web` e `worker` com a mesma imagem e **o mesmo volume** de dados. O volume tem que ser disco local do host (WAL do SQLite não funciona em NFS/SMB).
* Atrás de um proxy com TLS (Caddy/nginx/Traefik), com `TRUST_PROXY=1`.

**Logs:** uma linha JSON por evento no stdout (`time`, `level`, `svc`, `msg`, campos). O `console.*` do código existente também sai em JSON, sem reescrever as ~70 chamadas. Há um *access log* por requisição com `reqId` (devolvido no cabeçalho `X-Request-Id`), `method`, `path`, `status`, `durationMs`, `userId`. Decisões de segurança:

* só o **path** é registrado, nunca a query string (ela carrega o token de verificação de e-mail), nem cabeçalhos, nem corpo;
* campos com nome de segredo (`password`, `token`, `authorization`, `cookie`, `secret`, `apiKey`, `seed`…) viram `[REDACTED]`; JWT e `Bearer …` em texto são mascarados;
* `LOG_LEVEL` (`debug|info|warn|error`) e `LOG_FORMAT=pretty` para ler no terminal.

> Um caso a conhecer: em desenvolvimento, sem SMTP, o link de verificação de e-mail é impresso no log de propósito (é como você verifica contas locais). Em produção, configure o SMTP.

## 3. Sessão: fim do JWT de 7 dias no `localStorage`

Antes: JWT de 7 dias no `localStorage`; qualquer XSS o levava e não havia como revogar.

Agora:

| | |
|---|---|
| access token | JWT de 15 min, cookie **httpOnly** |
| refresh token | opaco, 7 dias de inatividade (teto 30), cookie **httpOnly**, **gira a cada uso**; no banco só o SHA-256 |
| cookies | `__Host-` + `Secure` + `SameSite=Lax` (em produção) |
| logout / logout-all | revogam **no banco**; o access que sobrou deixa de valer na hora |
| refresh roubado | reapresentar um refresh já trocado (fora de 30 s) revoga a sessão inteira |

Endpoints novos: `POST /api/auth/refresh`, `/logout`, `/logout-all`, `/exchange`. O painel renova sozinho quando recebe 401 (uma única renovação, mesmo com várias requisições juntas).

**CSRF:** como os sites dos clientes são subdomínios (*same-site*), `SameSite` sozinho não basta. Com cookie de sessão, todo `POST/PUT/PATCH/DELETE` exige `Origin` da própria plataforma (`PUBLIC_BASE_DOMAIN`, `CLIENT_URL`, `CORS_ORIGINS`); o CORS continua sem `credentials`, então cookie só funciona na mesma origem.

**Código do cliente nunca vê o cookie de sessão:** os proxies para as funções Lua (`proxyToGatewayFull` e o `vl-upload-auth`) removem os cookies da plataforma antes de repassar; os cookies do próprio site do cliente continuam passando.

**Migração sem deslogar ninguém:** o painel novo troca o JWT antigo do `localStorage` por sessão em cookie (`/api/auth/exchange`) e apaga o `localStorage`. A sessão migrada **nunca vive além** do vencimento do token antigo. Tokens `Authorization: Bearer` antigos valem até vencer (máx. 7 dias); depois disso defina `ALLOW_LEGACY_TOKENS=false`.

Scripts/clientes sem navegador continuam usando `Authorization: Bearer <token>`: o `token` devolvido por login/registro agora é o **access de 15 min**.

## Ordem de rollout sugerida

1. Faça um backup manual do `hosting.sqlite` (a migração 002 só **adiciona** tabelas; voltar o código à versão antiga é seguro).
2. Suba com o backup configurado, rode `npm run backup`, confira o objeto no bucket e **ensaie o restore** em outra pasta (`--out /tmp/teste.sqlite`).
3. Configure o heartbeat.
4. Deploy do web + painel. Usuários logados são migrados sozinhos no primeiro acesso.
5. Uma semana depois: `ALLOW_LEGACY_TOKENS=false`.

## Variáveis novas

`LOG_LEVEL`, `LOG_FORMAT`, `COOKIE_SECURE`, `ACCESS_TOKEN_MINUTES`, `SESSION_IDLE_DAYS`, `SESSION_MAX_DAYS`, `REFRESH_GRACE_SECONDS`, `ALLOW_LEGACY_TOKENS`, `BACKUP_*` (ver `.env.example`).
