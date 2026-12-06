import { NavLink, Link } from 'react-router-dom'
import {
  LayoutDashboard, Globe, Radio, Activity, Server, CreditCard,
  LogOut, ArrowLeft
} from 'lucide-react'
import { useTranslation } from '../i18n/LanguageContext'
import './Sidebar.css'

const NAV_ITEMS = [
  { to: '/dashboard', end: true, icon: LayoutDashboard, key: 'nav.dashboard' },
  { to: '/dashboard/sites', icon: Globe, key: 'nav.sites' },
  { to: '/dashboard/cdn', icon: Radio, key: 'nav.cdn' },
  { to: '/dashboard/consumo', icon: Activity, key: 'nav.consumption' },
  { to: '/dashboard/nos', icon: Server, key: 'nav.nodes', adminOnly: true },
  { to: '/dashboard/billing', icon: CreditCard, key: 'nav.billing' },
]

function Sidebar({ user, onLogout, mobileOpen, onCloseMobile }) {
  const { t } = useTranslation()

  return (
    <>
      {mobileOpen && <div className="sidebar-backdrop" onClick={onCloseMobile} />}
      <aside className={`sidebar ${mobileOpen ? 'open' : ''}`}>
        <Link to="/" className="brand" onClick={onCloseMobile}>
          <span className="mark"><img src={`${import.meta.env.BASE_URL}logo.png`} alt="Vagalun" /></span>
          <span>Vagalun</span>
        </Link>

        <nav className="nav">
          {NAV_ITEMS.filter(item => !item.adminOnly || user?.isAdmin).map(item => {
            const Icon = item.icon
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                onClick={onCloseMobile}
              >
                <Icon size={16} />
                <span>{t(item.key)}</span>
              </NavLink>
            )
          })}
        </nav>

        <div className="sidebar-foot">
          <Link to="/" className="item" onClick={onCloseMobile}>
            <ArrowLeft size={16} />
            <span>Vagalun AI</span>
          </Link>
          <button type="button" className="item logout-item" onClick={onLogout}>
            <LogOut size={16} />
            <span>{t('nav.logout')}</span>
          </button>
        </div>
      </aside>
    </>
  )
}

export default Sidebar
