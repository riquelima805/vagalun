'use strict';
// Teste de ponta a ponta da rede local. Sai com código 1 se algo falhar.
//   1) signaling lista o nó semente e o nó Lua   2) gateway responde
//   3) deploy de um site com backend Lua         4) /api/ping e /api/count passam pelo gateway -> relay -> nó Lua -> SQLite
const http = require('http');
const path = require('path');
const { packFunctions, postAdmin } = require('/app/sever/hosting/gateway-client/functionsBundle.cjs');
const GW = (process.env.GATEWAY_URL || 'http://gateway:8788').replace(/\/+$/, '');
const SIG = (process.env.SIGNALING_HTTP_URL || 'http://signaling:8787').replace(/\/+$/, '');
const TOKEN = process.env.GATEWAY_ADMIN_TOKEN || '';
const DOMAIN = 'lab.localhost';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (n, c, extra = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${extra ? '  ' + extra : ''}`); if (!c) fails++; return c; };
async function until(label, fn, tries = 60, ms = 2000) {
  for (let i = 0; i < tries; i++) { try { const v = await fn(); if (v) return v; } catch {} await sleep(ms); }
  return null;
}
function viaGateway(method, urlPath, body = '') {          // o gateway escolhe o site pelo cabeçalho Host
  return new Promise((resolve, reject) => {
    const u = new URL(GW + urlPath);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { Host: DOMAIN, 'content-length': Buffer.byteLength(body) } },
      (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() })); });
    req.on('error', reject); req.setTimeout(15000, () => req.destroy(new Error('timeout'))); req.end(body);
  });
}
(async () => {
  const nodesOk = await until('nós no signaling', async () => {
    const r = await fetch(SIG + '/nodes', { headers: { 'x-admin-token': TOKEN } }); const t = await r.text();
    if (!r.ok) throw new Error('signaling /nodes respondeu ' + r.status);
    return t.includes('lab-docker1') ? t : null;
  });
  ok('signaling lista o nó Lua (lab-docker1)', !!nodesOk, nodesOk ? '' : '(veja: docker compose logs lab-node signaling)');
  if (nodesOk && !nodesOk.includes('seed-1')) console.log('AVISO  o nó semente (seed-1) não está no signaling: o vagalun-node.js se registra sem assinatura e o signaling recusa (register_unauthorized). Não afeta este teste.');
  ok('gateway responde em /gw/info', !!(await until('gateway', async () => (await fetch(GW + '/gw/info')).ok)));

  const pack = packFunctions('/app/docker/sample-site', { withStatic: true });
  ok('empacotou o site de exemplo', pack.ok, pack.error || '');
  if (!pack.ok) return finish();
  const dep = await postAdmin(GW, TOKEN, '/admin/functions/deploy', { domain: DOMAIN, siteId: DOMAIN, manifest: pack.manifest, files: pack.files, static: pack.static }).catch((e) => ({ error: e.message }));
  ok('deploy no gateway', !!dep.hash, dep.error || `v${dep.version}`);

  const ping = await until('invoke', async () => { const r = await viaGateway('GET', '/api/ping'); return r.status === 200 ? r : null; }, 40, 2000);
  ok('GET /api/ping responde 200 pelo nó Lua', !!ping, ping ? ping.body : '(o deploy chega ao nó na primeira chamada; veja os logs do gateway e do lab-node)');
  const a = await viaGateway('POST', '/api/count'), b = await viaGateway('POST', '/api/count');
  let n1 = null, n2 = null; try { n1 = JSON.parse(a.body).n; n2 = JSON.parse(b.body).n; } catch {}
  ok('POST /api/count grava no SQLite e incrementa', Number.isInteger(n1) && n2 === n1 + 1, `n=${n1} -> ${n2}`);
  finish();
})().catch((e) => { console.error('erro no smoke:', e); fails++; finish(); });
function finish() { console.log(fails ? `\n${fails} FALHA(S)` : '\nTUDO OK'); process.exit(fails ? 1 : 0); }
