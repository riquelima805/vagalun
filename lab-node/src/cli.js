#!/usr/bin/env node
'use strict';
// Ferramentas de operação:  node src/cli.js <comando>
const fs = require('fs'), path = require('path');
const cfg = require('./config');
const { NodeKeys } = require('./keys');
const { TenantStore } = require('./tenants');
const { FunctionsEngine } = require('./engine');
const { BackupManager } = require('./backup');
const keys = new NodeKeys(cfg.dataDir, cfg.nodeName), tenants = new TenantStore(cfg.dataDir), engine = new FunctionsEngine(cfg, tenants), backups = new BackupManager(cfg, tenants, engine, keys);
const [cmd, a, b] = process.argv.slice(2);
(async () => {
  switch (cmd) {
    case 'info': console.log(JSON.stringify({ nodeId: keys.nodeId, pubkey: keys.pubB58, tenants: tenants.list().map((m) => m.tenantId), dataDir: cfg.dataDir, backupDir: cfg.backupDir }, null, 2)); break;
    case 'backup-all': await backups.runAll(true); break;                                   // backup agora de tudo
    case 'export': { const out = b || `${a}.vlbak`; await backups.exportTenant(a, out); console.log('gerado', out); break; }   // export <tenant> [arquivo]  (importável no app Android)
    case 'import': { const e = await backups.importTenant(a, b); console.log(e || 'restaurado'); process.exit(e ? 1 : 0); break; }   // import <tenant> <arquivo.vlbak>
    case 'restore-latest': { const l = backups.tenantBackups(a)[0]; if (!l) { console.log('sem backup'); process.exit(1); } const e = await backups.importTenant(a, l); console.log(e || 'restaurado de ' + path.basename(l)); process.exit(e ? 1 : 0); break; }
    case 'restore-state': { const e = await backups.restoreState(a); console.log(e || 'identidade e clientes restaurados (rode restore-latest <tenant> para cada banco, ou reinicie o nó: ele recupera sozinho)'); process.exit(e ? 1 : 0); break; }
    case 'list-backups': for (const m of [...tenants.list().map((x) => x.tenantId), '_node']) for (const f of backups.tenantBackups(m)) console.log(f, fs.statSync(f).size); break;
    default: console.log('comandos: info | backup-all | export <tenant> [arq] | import <tenant> <arq.vlbak> | restore-latest <tenant> | restore-state <arq> | list-backups');
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
