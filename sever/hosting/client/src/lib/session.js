// Sessão do painel = cookies httpOnly (o JavaScript NÃO lê o token; nada em localStorage).
//
// Os ~25 pontos do painel que ainda escrevem `Authorization: Bearer ${token}` continuam funcionando sem edição:
// `token` agora vale SESSION_MARKER (só "estou logado") e o interceptor abaixo descarta esse cabeçalho; quem autentica
// é o cookie, que o navegador manda sozinho (mesma origem). Dá pra apagar esses cabeçalhos aos poucos.
//
// Quando o access token (15 min) vence, a API responde 401: o interceptor chama POST /api/auth/refresh UMA vez
// (mesmo com várias requisições falhando juntas) e repete a requisição. Se o refresh também falhar, dispara
// 'vagalun:session-expired' e o AuthContext leva o usuário ao login.
import axios from 'axios'

export const SESSION_MARKER = 'cookie-session'
export const SESSION_EXPIRED_EVENT = 'vagalun:session-expired'

// Rotas de autenticação nunca entram no ciclo "401 -> refresh -> repete".
const AUTH_PATH = /\/api\/auth\/(login|register|refresh|logout|logout-all|exchange|verify-email|resend-verification)(\?|$)/

let refreshing = null
export function refreshSession() {
  if (!refreshing) {
    refreshing = axios.post('/api/auth/refresh', null, { _skipRefresh: true })
      .then(() => true)
      .catch(() => false)
      .finally(() => { refreshing = null })
  }
  return refreshing
}

let installed = false
export function installSessionInterceptors() {
  if (installed) return
  installed = true

  axios.interceptors.request.use((config) => {
    const h = config.headers
    const auth = h && (typeof h.get === 'function' ? h.get('Authorization') : h.Authorization)
    if (auth === `Bearer ${SESSION_MARKER}`) {
      if (typeof h.delete === 'function') h.delete('Authorization')
      else delete h.Authorization
    }
    return config
  })

  axios.interceptors.response.use(
    (res) => res,
    async (error) => {
      const { response, config } = error
      const url = config?.url || ''
      if (response?.status !== 401 || !config || config._retried || config._skipRefresh || !url.startsWith('/api/') || AUTH_PATH.test(url)) {
        return Promise.reject(error)
      }
      config._retried = true
      if (await refreshSession()) return axios(config)
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))
      return Promise.reject(error)
    },
  )
}
