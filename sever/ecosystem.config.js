// pm2 — uso:   pm2 start ecosystem.config.js && pm2 save
// Depois de MUDAR qualquer .env:  pm2 restart ecosystem.config.js --update-env
// (sem --update-env o pm2 reaproveita o ambiente antigo guardado no primeiro start)
//
// Os serviços carregam o próprio .env por caminho absoluto (loadEnv.js), então o
// cwd/ambiente do pm2 não importa. Segredos ficam nos .env (nunca neste arquivo).
// Para tirar os .env da pasta do código, aponte ENV_FILE para outro lugar, ex.:
//   ENV_FILE=/etc/vagalun/signaling.env
const path = require('path');
const R = __dirname;

module.exports = {
  apps: [
    {
      name: 'vagalun-signaling',
      script: 'server.js',
      cwd: R,
      env: { NODE_ENV: 'production' },
      max_restarts: 10,
      restart_delay: 3000,
    },
    {
      name: 'vagalun-gateway',
      script: 'gateway/gateway.js',
      cwd: R,
      env: { NODE_ENV: 'production' },
      max_restarts: 10,
      restart_delay: 3000,
    },
    {
      name: 'vagalun-hosting',
      script: 'server.js',
      cwd: path.join(R, 'hosting'),
      env: { NODE_ENV: 'production' },
      max_restarts: 10,
      restart_delay: 3000,
    },
    {
      // Cobrança diária + reconciliação Solana. UMA instância só (instances: 1); a trava no SQLite protege se subir outra.
      name: 'vagalun-hosting-worker',
      script: 'worker.js',
      cwd: path.join(R, 'hosting'),
      instances: 1,
      env: { NODE_ENV: 'production' },
      max_restarts: 10,
      restart_delay: 3000,
    },
  ],
};
