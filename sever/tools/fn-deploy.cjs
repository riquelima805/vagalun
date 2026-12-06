#!/usr/bin/env node
'use strict';
// Envia um projeto Vagalun Functions direto ao gateway (sem passar pela hospedagem) — para testar o app Android.
//   node sever/tools/fn-deploy.cjs <pasta> --domain vagalun-market.localhost [--gateway http://localhost:8080]
//        [--token ADMIN] [--with-static] [--nodes idDoNo1,idDoNo2]
const path = require('path');
const { packFunctions, postAdmin } = require('../hosting/gateway-client/functionsBundle.cjs');

const a = process.argv.slice(2);
const opt = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; };
const dir = a.find((x) => !x.startsWith('--') && a[a.indexOf(x) - 1] !== undefined && !a[a.indexOf(x) - 1].startsWith('--')) || a[0];
const gateway = opt('gateway', process.env.GATEWAY_URL || 'http://localhost:8080');
const token = opt('token', process.env.GATEWAY_ADMIN_TOKEN || '');
const domain = opt('domain');
if (!dir || dir.startsWith('--') || !domain) { console.error('Uso: node sever/tools/fn-deploy.cjs <pasta> --domain <dominio> [--gateway URL] [--token T] [--with-static] [--nodes id1,id2]'); process.exit(1); }

(async () => {
  const p = packFunctions(path.resolve(dir), { withStatic: a.includes('--with-static') });
  if (!p.ok) throw new Error(p.error);
  if (opt('nodes')) console.log('nós permitidos:', (await postAdmin(gateway, token, '/admin/functions/nodes', { add: opt('nodes').split(',').map((s) => s.trim()).filter(Boolean) })).nodes.join(', '));
  const r = await postAdmin(gateway, token, '/admin/functions/deploy', { domain, siteId: domain, manifest: p.manifest, files: p.files, static: p.static });
  const st = await (await fetch(gateway.replace(/\/$/, '') + '/admin/functions/status', { headers: { 'x-admin-token': token } })).json().catch(() => ({}));
  if (st.gatewayPubkey) console.log(`chave do gateway (cole em "Gateways autorizados" na tela Config do app): ${st.gatewayPubkey}`);
  console.log(`ok: ${r.domain} v${r.version} (hash ${r.hash.slice(0, 12)}…, ${Object.keys(p.files).length} arquivos${p.static ? ', com site estático' : ''})`);
})().catch((e) => { console.error('falhou:', e.message); process.exit(1); });
