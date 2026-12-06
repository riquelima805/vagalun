// Fala com o MESMO backend do hosting (hosting/server.js), pelo mesmo
// caminho relativo '/api', usando a mesma sessão (cookie) do AuthContext — nada de
// BASE_URL nem chave de token própria (substitui o antigo
// cdn-panel/src/api/client.js, que apontava pra um vod-api que nunca existiu).
import axios from 'axios'

// A sessão é cookie httpOnly: o navegador anexa sozinho, não há token pra ler/mandar (ver lib/session.js).
function authHeaders() {
  return {}
}

export const api = {
  overview: () => axios.get('/api/overview', { headers: authHeaders() }).then((r) => r.data),
  videos: () => axios.get('/api/videos', { headers: authHeaders() }).then((r) => r.data),
  uploadVideos: (files, durationsSeconds) => {
    const form = new FormData()
    files.forEach((f) => form.append('video', f))
    form.append('durationsSeconds', JSON.stringify(durationsSeconds))
    return axios.post('/api/videos/upload', form, { headers: authHeaders() }).then((r) => r.data)
  },
  deleteVideo: (fileId) =>
    axios.delete(`/api/videos/${encodeURIComponent(fileId)}`, { headers: authHeaders() }).then((r) => r.data),
  // Recarga de saldo (Solana, sempre em SOL) mora só em pages/Billing.jsx
  // agora — é a mesma conta/saldo da CDN, então não tem um segundo fluxo
  // de pagamento aqui. billingBalance/billingHistory continuam pois a
  // CDN ainda mostra o saldo e o extrato (pages/cdn/Billing.jsx).
  billingBalance: () => axios.get('/api/billing/balance', { headers: authHeaders() }).then((r) => r.data),
  billingHistory: () => axios.get('/api/billing/history', { headers: authHeaders() }).then((r) => r.data),
}
