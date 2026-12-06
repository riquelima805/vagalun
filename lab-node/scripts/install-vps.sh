#!/usr/bin/env bash
# Instala o nó em /opt/vagalun-lab-node (Debian/Ubuntu). Rode como root dentro da pasta do projeto: sudo bash scripts/install-vps.sh
set -euo pipefail
DEST=/opt/vagalun-lab-node
[ "$(id -u)" = 0 ] || { echo "rode como root (sudo)"; exit 1; }
command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "precisa de Node.js >= 18 (ex.: curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs)"; exit 1; }
apt-get install -y build-essential make >/dev/null
id vlab >/dev/null 2>&1 || useradd --system --home "$DEST" --shell /usr/sbin/nologin vlab
mkdir -p "$DEST"; cp -r package.json package-lock.json src native scripts deploy test .env.example "$DEST"/ 2>/dev/null || cp -r package.json src native scripts deploy test .env.example "$DEST"/
cd "$DEST"
npm install --omit=dev --no-audit --no-fund
# compilar o SQLite com 1 GB de RAM pode estourar a memória: cria swap TEMPORÁRIA só durante o build
TMPSWAP=""
if [ "$(free -m | awk '/^Swap:/{print $2}')" -lt 512 ] && [ ! -f /swapfile-vlab-build ]; then
  fallocate -l 1G /swapfile-vlab-build && chmod 600 /swapfile-vlab-build && mkswap /swapfile-vlab-build >/dev/null && swapon /swapfile-vlab-build && TMPSWAP=1
fi
make -C native -j1
if [ -n "$TMPSWAP" ]; then swapoff /swapfile-vlab-build; rm -f /swapfile-vlab-build; fi
native/vl-host selftest
[ -f .env ] || { cp .env.example .env; chmod 600 .env; echo ">> edite $DEST/.env (NODE_NAME, SIGNALING_URLS, GATEWAY_PUBKEYS, BACKUP_PASSPHRASE)"; }
mkdir -p data; chown -R vlab:vlab data; chown root:vlab .env; chmod 640 .env
cp deploy/vagalun-lab-node.service /etc/systemd/system/; systemctl daemon-reload; systemctl enable vagalun-lab-node
echo "Pronto. Depois de editar o .env:  systemctl restart vagalun-lab-node && journalctl -u vagalun-lab-node -f"
