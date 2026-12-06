import { Routes, Route, useNavigate, useLocation } from 'react-router-dom'
import { LayoutGrid, KeyRound, CreditCard, Tags, BookOpen, Film } from 'lucide-react'
import { I18nProvider, useI18n } from '../../i18n/I18nContext'
import Overview from './Overview'
import Videos from './Videos'
import ApiKeys from './ApiKeys'
import Billing from './Billing'
import Pricing from './Pricing'
import Docs from './Docs'

const PAGES = { overview: Overview, videos: Videos, apiKeys: ApiKeys, billing: Billing, pricing: Pricing, docs: Docs }

const TABS = [
  { id: 'overview', icon: LayoutGrid },
  { id: 'videos', icon: Film },
  { id: 'apiKeys', icon: KeyRound },
  { id: 'billing', icon: CreditCard },
  { id: 'pricing', icon: Tags },
  { id: 'docs', icon: BookOpen },
]

function currentPageId(pathname) {
  const seg = pathname.replace(/^\/dashboard\/cdn\/?/, '').split('/')[0]
  return PAGES[seg] ? seg : 'overview'
}

// Navegação em abas do CDN. Sem container/padding próprio: já roda
// dentro do <Layout><div className="container">...</div></Layout> do
// resto do painel (App.jsx), então herda o mesmo Header, menu e largura
// de conteúdo do Dashboard/Sites/Billing — nada de shell duplicado.
function Shell() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const page = currentPageId(location.pathname)
  const Page = PAGES[page]

  return (
    <div>
      <nav className="subtabs">
        {TABS.map(tab => {
          const Icon = tab.icon
          const label = tab.id === 'videos' ? (t.nav.videos || 'Vídeos') : t.nav[tab.id]
          return (
            <button
              key={tab.id}
              className={`subtab ${page === tab.id ? 'active' : ''}`}
              onClick={() => navigate(`/dashboard/cdn/${tab.id === 'overview' ? '' : tab.id}`)}
            >
              <Icon size={15} />
              {label}
            </button>
          )
        })}
      </nav>
      <Page />
    </div>
  )
}

// Sem gate de auth nem sessão própria: a rota /dashboard/cdn/* já vem
// protegida pelo RequireAuth único, lá em App.jsx — não existe mais
// login separado pro CDN, é a mesma conta do resto do painel.
export default function CdnShell() {
  return (
    <I18nProvider>
      <Routes>
        <Route path="/*" element={<Shell />} />
      </Routes>
    </I18nProvider>
  )
}
