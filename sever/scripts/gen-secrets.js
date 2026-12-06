#!/usr/bin/env node
'use strict';
// Gera valores aleatórios fortes para os segredos. Só imprime; não grava nada.
// Uso:  node scripts/gen-secrets.js            (imprime tudo)
//       node scripts/gen-secrets.js >> .env    (anexa ao .env local — confira antes)
const c = require('crypto');
const hex = (n) => c.randomBytes(n).toString('hex');
console.log('# Gerado em ' + new Date().toISOString() + ' — cole no .env certo de cada serviço');
console.log('JWT_SECRET=' + hex(48));                       // hosting
console.log('SIGNALING_ADMIN_TOKEN=' + hex(32));            // signaling (e quem chama o signaling)
console.log('GATEWAY_ADMIN_TOKEN=' + hex(32));              // gateway (e o hosting que chama o gateway)
console.log('FUNCTIONS_SECRET_KEY=' + hex(32));             // gateway: cofre de segredos (mín. 32 chars)
console.log('FUNCTIONS_GATEWAY_SEED_HEX=' + hex(32));       // gateway: seed Ed25519 (64 hex). Alternativa ao arquivo de chave
console.log('REGISTRY_BACKUP_KEY=' + c.randomBytes(32).toString('base64')); // gateway: AES-256 (32 bytes em base64)
