'use strict';
const fs = require('fs'), http = require('http');
const cfg = require('./config');
const { NodeKeys, NAME_RE } = require('./keys');
const { TenantStore } = require('./tenants');
const { FunctionsEngine } = require('./engine');
const { BackupManager } = require('./backup');
const { FunctionsRequestHandler } = require('./handler');
const { SignalingLink } = require('./signaling');
const { log } = require('./util');

async function main() {
  if (!fs.existsSync(cfg.vlhost)) { console.error(`vl-host não encontrado em ${cfg.vlhost}. Rode: make -C native   (ou scripts/install-vps.sh)`); process.exit(1); }
  if (cfg.nodeName && !NAME_RE.test(cfg.nodeName)) { console.error('NODE_NAME inválido: use "lab-" + letras minúsculas/números/hífen (ex.: lab-vps1). O prefixo "lab-" é obrigatório: é ele que tira o nó da rede de armazenamento.'); process.exit(1); }
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  let keys = new NodeKeys(cfg.dataDir, cfg.nodeName);
  const tenants = new TenantStore(cfg.dataDir), engine = new FunctionsEngine(cfg, tenants);
  let backups = new BackupManager(cfg, tenants, engine, keys);
  if (keys.isNew && await backups.recoverStateIfEmpty(true)) { keys = new NodeKeys(cfg.dataDir, cfg.nodeName); backups.keys = keys; }
  await backups.recoverOnBoot();
  const handler = new FunctionsRequestHandler(cfg, engine, tenants, keys, backups);
  const link = new SignalingLink(cfg, keys, async (_from, _id, header, payload) => handler.submit(header, payload));

  log(`[lab-node] nome: ${keys.nodeId} | pubkey: ${keys.pubB58} | clientes: ${tenants.list().length} | vl-host: ${cfg.vlhost}`);
  if (!cfg.gatewayPubkeys.length) log('[lab-node] AVISO: GATEWAY_PUBKEYS vazio — nenhum invoke será aceito (use a gatewayPubkey de GET /admin/functions/status do gateway).');
  log(`[lab-node] No gateway, libere este nó: FUNCTIONS_LAB_NODES=${keys.nodeId}  (ou POST /admin/functions/nodes {"add":["${keys.nodeId}"]})`);

  backups.start(); link.start();
  let srv = null;
  if (cfg.statusPort > 0) {   // opcional: GET /health (só em 127.0.0.1 por padrão)
    srv = http.createServer((req, res) => {
      const st = handler.status().header;
      res.writeHead(link.connected() ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: link.connected(), signaling: link.state, reconnects: link.reconnects, ...st, nodePubkey: undefined }));
    }).listen(cfg.statusPort, cfg.statusHost);
  }
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return; stopping = true; log(`[lab-node] ${sig}: encerrando (backup final)…`);
    link.stop(); srv?.close();
    const t = setTimeout(() => process.exit(1), 25_000);
    try { await backups.stop(); } catch (e) { log('[lab-node] backup final falhou:', e.message); }
    clearTimeout(t); process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (e) => log('[lab-node] unhandledRejection:', e && e.message));
  process.on('uncaughtException', (e) => log('[lab-node] uncaughtException:', e && e.stack));
}
main().catch((e) => { console.error(e); process.exit(1); });
