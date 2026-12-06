'use strict';
// Espera o gateway subir, lê a chave pública dele (/admin/functions/status) e autoriza no nó,
// sem nenhuma chave fixa na imagem. Depois entrega o controle ao nó de verdade.
const GATEWAY_URL = (process.env.GATEWAY_URL || 'http://gateway:8788').replace(/\/+$/, '');
const TOKEN = process.env.GATEWAY_ADMIN_TOKEN || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (let i = 1; i <= 90; i++) {
    try {
      const r = await fetch(`${GATEWAY_URL}/admin/functions/status`, { headers: { 'x-admin-token': TOKEN } });
      const j = await r.json();
      if (r.ok && j.gatewayPubkey) {
        process.env.GATEWAY_PUBKEYS = [process.env.GATEWAY_PUBKEYS, j.gatewayPubkey].filter(Boolean).join(',');
        console.log('[entrypoint] gateway autorizado:', j.gatewayPubkey);
        return require('./src/index.js');
      }
      console.log(`[entrypoint] gateway respondeu ${r.status} sem gatewayPubkey (tentativa ${i})`);
    } catch (e) { console.log(`[entrypoint] esperando o gateway (${i}/90): ${e.message}`); }
    await sleep(2000);
  }
  console.error('[entrypoint] gateway não ficou pronto a tempo'); process.exit(1);
})();
