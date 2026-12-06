import { useState } from 'react'
import Sidebar from './Sidebar'
import Topbar from './Topbar'
import './Layout.css'

/**
 * Layout principal da área logada (/dashboard/*). Sidebar fixa à esquerda
 * + topbar + conteúdo, no mesmo padrão dos protótipos HTML de referência.
 * A Home pública (builder de IA em "/") tem seu próprio layout e não passa
 * por aqui.
 */
function Layout({ user, onLogout, children }) {
  const [mobileOpen, setMobileOpen] = useState(false)

  return (
    <div className="app">
      <Sidebar
        user={user}
        onLogout={onLogout}
        mobileOpen={mobileOpen}
        onCloseMobile={() => setMobileOpen(false)}
      />
      <div className="main">
        <Topbar user={user} onOpenMobile={() => setMobileOpen(true)} />
        <div className="content">{children}</div>
      </div>
    </div>
  )
}

export default Layout
