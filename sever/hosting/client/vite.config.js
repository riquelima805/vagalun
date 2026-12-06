import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Projeto único: home (builder de IA) em '/', painel de hospedagem em
// '/dashboard' + rotas irmãs, painel de CDN em '/cdn/*'. Tudo sob um único
// build (hosting/client/dist), servido na raiz pelo hosting/server.js —
// não existe mais /app nem um cdn-panel separado.
export default defineConfig({
  base: '/app/',
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    allowedHosts: ['vagalun.shop', 'www.vagalun.shop', 'novagalun.shop'],
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
      '/drafts': { target: 'http://localhost:3000', changeOrigin: true },
      '/p2p': { target: 'http://localhost:3000', changeOrigin: true },
      '/raw': { target: 'http://localhost:3000', changeOrigin: true }
    }
  }
})
