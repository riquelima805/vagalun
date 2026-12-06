import { createContext, useContext, useEffect, useState, useCallback } from 'react'
import axios from 'axios'
import { SESSION_MARKER, SESSION_EXPIRED_EVENT, installSessionInterceptors } from '../lib/session'

// Login único pra tudo: '/', '/dashboard/*' e '/cdn/*'.
//
// A sessão vive em cookies httpOnly definidos pelo servidor (ver lib/session.js e hosting/sessions.js): o token NÃO é
// mais guardado em localStorage, então um XSS não consegue levá-lo embora. Aqui só existe "estou logado?" (+ o usuário).
// `token` continua sendo exposto para não mexer nas ~25 telas que o repassam; vale SESSION_MARKER quando logado, null quando não.
installSessionInterceptors()

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [authed, setAuthed] = useState(false)
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)

  const fetchUser = useCallback(async () => {
    try {
      const { data } = await axios.get('/api/auth/me')
      setUser(data)
      setAuthed(true)
    } catch {
      setUser(null)
      setAuthed(false)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // Migração única: quem entrou na versão antiga ainda tem o JWT de 7 dias no localStorage.
      // Troca por sessão em cookie e APAGA o token do localStorage (falhando ou não, ele não fica lá).
      const legacy = localStorage.getItem('token')
      if (legacy) {
        try { await axios.post('/api/auth/exchange', null, { headers: { Authorization: `Bearer ${legacy}` } }) } catch { /* vencido: segue deslogado */ }
        localStorage.removeItem('token')
      }
      if (!cancelled) await fetchUser()
    })()
    return () => { cancelled = true }
  }, [fetchUser])

  // O servidor já respondeu 401 ao refresh: sessão acabou (expirou, logout em outro lugar, revogada).
  useEffect(() => {
    const onExpired = () => { setUser(null); setAuthed(false) }
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired)
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired)
  }, [])

  // Login/Register/VerifyEmail chamam onLogin(response.data.token) depois que o POST já definiu os cookies.
  // O valor recebido é IGNORADO de propósito (nunca é guardado); só importa "logou" ou "deslogou".
  function setToken(tok) {
    if (tok) {
      setLoading(true)
      setAuthed(true)
      fetchUser()
    } else {
      setUser(null)
      setAuthed(false)
    }
  }

  async function login(email, password) {
    const { data } = await axios.post('/api/auth/login', { email, password })
    setToken(data.token)
    return data
  }

  async function register(email, password, name) {
    const { data } = await axios.post('/api/auth/register', { email, password, name })
    if (data.token) setToken(data.token)
    return data
  }

  // Revoga a sessão no servidor (não só esquece no navegador). Mesmo que a chamada falhe, sai da tela.
  async function logout() {
    try { await axios.post('/api/auth/logout') } catch { /* sem rede: o cookie de acesso vence sozinho em 15 min */ }
    localStorage.removeItem('token')
    setToken(null)
  }

  const token = authed ? SESSION_MARKER : null
  return (
    <AuthContext.Provider value={{ token, user, loading, login, register, logout, setUser, setToken, refreshUser: () => authed && fetchUser() }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth precisa estar dentro de <AuthProvider>')
  return ctx
}
