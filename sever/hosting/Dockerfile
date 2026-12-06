# syntax=docker/dockerfile:1.7
# Imagem única para o web (server.js) e o worker (worker.js): só muda o comando.
#   docker build -t vagalun-hosting .
#   docker compose up -d            (ver docker-compose.yml: web + worker + volumes)

# ---------- 1) painel React ----------
FROM node:20-bookworm-slim AS client
WORKDIR /build/client
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

# ---------- 2) dependências de produção (módulos nativos: better-sqlite3, bcrypt, sharp) ----------
FROM node:20-bookworm-slim AS deps
WORKDIR /app
# Normalmente os binários pré-compilados bastam; as ferramentas de compilação são o plano B se algum não existir pra esta plataforma.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------- 3) imagem final ----------
FROM node:20-bookworm-slim AS runtime
# ffmpeg: o upload de vídeo fragmenta com ele. tini: PID 1 que repassa SIGTERM (o server.js faz shutdown limpo) e recolhe zumbis.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    LOG_FORMAT=json \
    PORT=3000 \
    # Estado que PRECISA sobreviver a deploy fica em volume (/app/data). As chaves Ed25519 dos sites moravam dentro do
    # código (gateway-client/site-keys.json): num container isso se perderia a cada deploy.
    PUBLISHER_KEYS_FILE=/app/data/site-keys.json
WORKDIR /app
COPY --chown=node:node . .
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=client --chown=node:node /build/client/dist ./client/dist
RUN mkdir -p data sites uploads drafts && chown node:node data sites uploads drafts
USER node
# SQLite (+ -wal/-shm, backups locais, site-keys.json), sites publicados, uploads e rascunhos.
VOLUME ["/app/data", "/app/sites", "/app/uploads", "/app/drafts"]
EXPOSE 3000
# Sem curl na imagem: o próprio Node (v20 tem fetch) faz o healthcheck. O worker não fala HTTP: o compose desliga o check dele.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
