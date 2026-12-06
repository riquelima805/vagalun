'use strict';

/**
 * nodeId (ex.: "node-175151") -> pubkey da carteira dona dele, lido do signaling (GET /directory/owners).
 * O signaling já guarda esse vínculo (o celular assina o nodeId com a carteira ao se registrar); aqui só
 * trazemos pro gateway pra que o crédito de entrega P2P caia na carteira certa em vez de ficar "unclaimed".
 *
 * Sem GATEWAY_OWNERS_TOKEN (= SIGNALING_OWNERS_TOKEN do signaling) o resolvedor só aceita nodeId que já seja
 * uma pubkey; o resto continua indo pra "unclaimed" (comportamento anterior).
 */

const http = require('http');
const https = require('https');
const { isPubkeyB58 } = require('../receipts/receipt');

function signalingHttpBase(env) {
  if (env.GATEWAY_SIGNALING_HTTP_URL) return env.GATEWAY_SIGNALING_HTTP_URL.replace(/\/+$/, '');
  const ws = env.GATEWAY_SIGNALING_URL || 'ws://localhost:8787';
  return ws.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/+$/, '');
}

function getJson(urlStr, headers, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: timeoutMs, headers: { Accept: 'application/json', ...headers } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function createOwnersDirectory({ env = process.env, fetchJson = getJson, now = () => Date.now() } = {}) {
  const token = env.GATEWAY_OWNERS_TOKEN || '';
  const url = `${signalingHttpBase(env)}/directory/owners`;
  const minGapMs = Number(env.GATEWAY_OWNERS_REFRESH_MS || 60_000);
  let map = new Map();
  let lastTry = -Infinity; // a 1ª consulta nunca é pulada pelo intervalo

  return {
    enabled: !!token,
    /** Atualiza o mapa (no máx. 1x por minuto). Nunca lança: se o signaling cair, segue com o mapa anterior. */
    async refresh({ force = false } = {}) {
      if (!token) return false;
      if (!force && now() - lastTry < minGapMs) return false;
      lastTry = now();
      try {
        const j = await fetchJson(url, { 'X-Owners-Token': token });
        if (!j || !j.ok || typeof j.owners !== 'object' || j.owners === null) return false;
        const next = new Map();
        for (const [id, pk] of Object.entries(j.owners)) if (isPubkeyB58(pk)) next.set(id, pk);
        map = next;
        return true;
      } catch (e) {
        return false;
      }
    },
    /** Síncrono (é o que service.js espera em resolvePayoutKey). null = sem carteira conhecida -> unclaimed. */
    resolve(node) {
      if (isPubkeyB58(node)) return node;
      return map.get(node) || null;
    },
    size: () => map.size,
  };
}

module.exports = { createOwnersDirectory };
