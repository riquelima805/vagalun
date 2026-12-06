# Teste completo em Docker

Sobe uma rede inteira numa máquina só: **signaling + gateway + nó semente + nó Lua (Node)**, e roda um teste de ponta a ponta.

## Pré-requisitos
- Docker com Compose.
- Na raiz do repositório: `sever/`, `vagalun-node.js` e a pasta `lab-node/` (o nó Lua em Node).
- Este conteúdo copiado para a raiz: `.dockerignore` e `docker/`.

## Rodar (PowerShell, na raiz do repositório)
```powershell
docker compose -f docker/compose.yml up -d --build      # a 1ª vez compila o SQLite do nó Lua (1 a 2 min)
docker compose -f docker/compose.yml run --rm smoke     # teste de ponta a ponta
docker compose -f docker/compose.yml logs -f lab-node   # acompanhar o nó Lua
docker compose -f docker/compose.yml down -v            # apagar tudo (inclusive dados)
```

## O que o teste confere
1. O signaling lista o nó Lua (`lab-docker1`) e o nó semente (`seed-1`).
2. O gateway responde.
3. Deploy do site de exemplo (`docker/sample-site`) com backend em Lua.
4. `GET /api/ping` passa pelo gateway, pelo relay e chega ao nó Lua.
5. `POST /api/count` grava no SQLite do nó e incrementa.

Saída esperada no fim: `TUDO OK`.

## Portas
| Porta | Serviço |
|---|---|
| 8787 | signaling |
| 8788 | gateway (use `curl -H "Host: lab.localhost" http://localhost:8788/api/ping`) |

## Segurança
- O token de admin padrão (`lab-admin-token`) é só para teste local. Para trocar: copie `docker/.env.example` para `docker/.env`.
- O `.dockerignore` impede que `.env`, chaves, `data/`, backups e ledgers entrem na imagem. Não remova.
- Nada aqui é para produção.

## Se algo falhar
- `smoke` diz que o nó Lua não apareceu: `docker compose -f docker/compose.yml logs lab-node signaling`.
- O nó Lua só foi testado contra um signaling falso. Se o registro for recusado pelo signaling real, o erro aparece nesse log.
