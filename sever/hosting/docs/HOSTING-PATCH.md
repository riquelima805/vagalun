# Patch do hosting: segurança, SQLite e worker de cobrança

## Como rodar
```bash
cd sever/hosting && npm install
npm test                 # 53 testes (ZIP malicioso, cobrança em dobro, race web x worker, CORS, rate limit)
npm start                # servidor web
npm run worker           # worker de cobrança (processo separado, 1 instância)
# produção: pm2 start ../ecosystem.config.js  (já inclui vagalun-hosting-worker)
```
`data/db.json` é ignorado (só avisa no log). O banco novo é `data/hosting.sqlite` (cai fora do Git: ver .gitignore).

## 1. Hosting seguro
- **ZIP** (`safeZip.js`): rejeita `..`, caminho absoluto, `C:\`, `\`, symlink, arquivo com senha, duplicado; limita nº de arquivos, profundidade, tamanho por arquivo e **soma descompactada** (teto = o que ainda cabe no plano); detecta zip bomb; conta os **bytes reais** ao descompactar (cabeçalho mentiroso é abortado); grava com `wx`/0644. Vale para `/upload` e `/files/extract`.
- **Rate limit** (`security.js`): login (IP + por e-mail), cadastro, e-mail, upload (por usuário, *antes* do multer), pagamento, consulta de pagamento (evita abuso do RPC), webhook, geração com IA (custa dinheiro) e `/api` geral.
- **CORS** com lista (`CORS_ORIGINS`); entrega pública (`/p2p`, `/raw`, `/_m`) segue aberta. **helmet** só na plataforma — sites de clientes não recebem CSP/X-Frame-Options.

## 2. SQLite
`store.js` + `migrations/`. `users/sites/videos` continuam Maps (resto do código intocado), mas `set/delete` gravam na hora e `saveDB()` grava só o que mudou, numa transação. Saldo, plano e status de congelamento são **espelhos do banco** (`user.balance` é somente leitura: use `store.credit()`). Novo esquema = novo arquivo `00N_*.sql`; editar migração aplicada derruba o boot.

## 3. Worker
`worker.js` roda cobrança diária e reconciliação Solana. Idempotente por (usuário, dia) e por `ref` no livro-razão; trava `job_leases` impede dois workers no mesmo job. O web só apaga arquivos de sites `expired`.

## 4. Tudo em USD + free tier usável
- **Moeda única:** preço dos planos, saldo, recarga e débito diário são USD (`plans.js`). Basic US$ 1, Pro US$ 2, Business US$ 6 por mês; cobrança diária = preço ÷ 30. O saldo é inteiro em nano-USD.
- **Recarga em SOL:** a pessoa escolhe o valor em US$; `solPrice.js` converte pela cotação ao vivo (CoinGecko → Coinbase, cache de 1 min) e **trava a cotação no pedido**. Confirmado on-chain, credita exatamente o USD pedido (não o SOL bruto). Sem cotação e sem `SOL_USD_FALLBACK`, o pedido é recusado com 503.
- **Plano pelo saldo:** novo `POST /api/billing/plan` (o painel chamava um `/stripe/plan-checkout` que nunca existiu). Exige saldo de 1 dia e não deixa entrar num plano menor que o uso atual.
- **Free:** 1 site / 1 MB / 30 MB → **2 sites / 100 MB / 2 GB de tráfego por mês**. Ajuste em um lugar só: `plans.js`.
- **Tráfego agora zera todo mês** (antes o contador nunca zerava: o free acabava para sempre).
- Recarga mín. US$ 1 e máx. US$ 5000 (Solana e Stripe).
- Painel (`client/`): rótulos em US$, `amountUsd` na recarga (o painel mandava `amountBRL` e o servidor lia `amountUsd`: a recarga em SOL falhava), botão "Ativar com meu saldo".

## Bugs que isso corrigiu pelo caminho
- Cada **reinício** do servidor cobrava de novo (`setTimeout(runDailyBilling)` no boot).
- Webhook do Stripe reenviado creditava **duas vezes**.
- Web + poller Solana podiam confirmar o mesmo pagamento duas vezes (await entre checar e marcar).
- `/health` nunca respondia (o catch-all `/:siteId` vinha antes).
- Cadastro simultâneo do mesmo e-mail sobrescrevia a conta; e-mail com maiúscula criava conta duplicada.

## Atenção
- `TRUST_PROXY`: atrás de nginx/Cloudflare deixe `1`; errado = todos viram o mesmo IP ou o limite é burlável.
- Rate limit em memória serve a **uma** instância web; com várias, use store Redis.
- Mudança de comportamento: senha mínima de 8 caracteres; e-mail normalizado em minúsculas.
- Site congelado é bloqueado em `sendSiteFile`, mas o proxy `/p2p` e `/raw` não checa congelamento.
