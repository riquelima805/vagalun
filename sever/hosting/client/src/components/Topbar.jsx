import { Menu, Languages } from 'lucide-react'
import { useTranslation } from '../i18n/LanguageContext'
import './Topbar.css'

function Topbar({ user, onOpenMobile }) {
  const { t, lang, setLang } = useTranslation()

  return (
    <header className="topbar">
      <button type="button" className="mobile-toggle" onClick={onOpenMobile} aria-label="Menu">
        <Menu size={20} />
      </button>

      <div className="topbar-right">
        <button
          type="button"
          className="btn-lang"
          onClick={() => setLang(lang === 'pt' ? 'en' : 'pt')}
          title={t('nav.language')}
        >
          <Languages size={15} />
          {lang.toUpperCase()}
        </button>

        {user && (
          <div className="user-chip">
            <span className="avatar">{user.name?.[0]?.toUpperCase() || 'U'}</span>
            <span className="user-name">{user.name}</span>
          </div>
        )}
      </div>
    </header>
  )
}

export default Topbar
