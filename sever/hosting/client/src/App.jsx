import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from './auth/AuthContext'
import Layout from './components/Layout'
import Login from './pages/Login'
import Register from './pages/Register'
import VerifyEmail from './pages/VerifyEmail'
import Dashboard from './pages/Dashboard'
import Sites from './pages/Sites'
import SiteDetail from './pages/SiteDetail'
import Billing from './pages/Billing'
import Consumption from './pages/Consumption'
import NodeMonitor from './pages/NodeMonitor'
import CdnShell from './pages/cdn/CdnShell'
import Home from './pages/Home'
import './App.css'

// Wrapper fino: adapta o AuthContext (token/setToken) pro formato
// onLogin(token) que Login/Register/VerifyEmail já usam, e volta pra rota
// de onde o usuário veio (ex: clicou "Publicar" no builder de IA sem estar
// logado -> /login?from=/ -> volta pro '/').
function AuthPage({ Comp }) {
  const { setToken } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const from = location.state?.from?.pathname || '/dashboard'
  return <Comp onLogin={(token) => { setToken(token); navigate(from, { replace: true }) }} />
}

function RequireAuth({ children }) {
  const { token, loading } = useAuth()
  const location = useLocation()
  if (loading) {
    return <div className="loading-screen"><div className="spinner"></div><p>Carregando...</p></div>
  }
  if (!token) return <Navigate to="/login" state={{ from: location }} replace />
  return children
}

// Link antigo /cdn/xxx -> /dashboard/cdn/xxx, preservando a sub-rota
// (ex: /cdn/billing continua abrindo direto na aba de billing do CDN).
function RedirectToDashboardCdn() {
  const location = useLocation()
  const rest = location.pathname.replace(/^\/cdn/, '')
  return <Navigate to={`/dashboard/cdn${rest}${location.search}`} replace />
}

function DashboardArea() {
  const { user, token, logout, refreshUser } = useAuth()
  return (
    <Layout user={user} onLogout={logout}>
      <Routes>
        <Route path="/" element={<Dashboard user={user} token={token} />} />
        <Route path="sites" element={<Sites token={token} />} />
        <Route path="sites/:siteId" element={<SiteDetail token={token} />} />
        <Route path="billing" element={<Billing user={user} token={token} onPlanChange={refreshUser} />} />
        <Route path="consumo" element={<Consumption token={token} />} />
        <Route path="nos" element={<NodeMonitor />} />
        {/* CDN: mesmo painel, mesmo Header, mesma conta/saldo — só uma
            aba a mais aqui dentro, não um app à parte com login/tema
            próprios (ver CdnShell.jsx). */}
        <Route path="cdn/*" element={<CdnShell />} />
      </Routes>
    </Layout>
  )
}

function App() {
  const { loading } = useAuth()

  if (loading) {
    return <div className="loading-screen"><div className="spinner"></div><p>Carregando...</p></div>
  }

  return (
    <Router basename="/app">
      <Routes>
        {/* Nova home: builder de IA. Gerar/editar preview não pede login;
            publicar de verdade (dentro do componente) exige, via useAuth. */}
        <Route path="/" element={<Home />} />

        <Route path="/login" element={<AuthPage Comp={Login} />} />
        <Route path="/register" element={<AuthPage Comp={Register} />} />
        <Route path="/verify-email" element={<AuthPage Comp={VerifyEmail} />} />

        <Route
          path="/dashboard/*"
          element={<RequireAuth><DashboardArea /></RequireAuth>}
        />
        {/* Rotas antigas do painel (sem prefixo /dashboard) continuam
            funcionando, redirecionando pro novo caminho. */}
        <Route path="/sites" element={<Navigate to="/dashboard/sites" replace />} />
        <Route path="/sites/:siteId" element={<Navigate to="/dashboard/sites" replace />} />
        <Route path="/billing" element={<Navigate to="/dashboard/billing" replace />} />
        <Route path="/consumo" element={<Navigate to="/dashboard/consumo" replace />} />
        <Route path="/nos" element={<Navigate to="/dashboard/nos" replace />} />
        {/* CDN morava numa rota própria (/cdn/*, sem Header/menu do
            painel) — agora é só mais uma aba dentro de /dashboard.
            Isso aqui mantém link antigo (ex: /cdn/billing) funcionando. */}
        <Route path="/cdn/*" element={<RedirectToDashboardCdn />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Router>
  )
}

export default App
