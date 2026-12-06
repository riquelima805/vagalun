import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import axios from 'axios'
import {
  Globe,
  ArrowRight,
  Rocket,
  CreditCard,
  Sparkles,
  Upload,
  Settings2,
  BarChart3,
  Radio,
  Plus
} from 'lucide-react'
import { useTranslation } from '../i18n/LanguageContext'
import './Dashboard.css'

// Paleta de fundo pros thumbnails "placeholder" dos sites recentes —
// não é screenshot real (a gente não guarda print do site), só uma
// identidade visual estável por site (mesmo hash -> mesma cor sempre).
const THUMB_GRADIENTS = [
  'linear-gradient(135deg,#3a1620,#7c2035)',
  'linear-gradient(135deg,#1b1730,#3d2b63)',
  'linear-gradient(135deg,#1c2a22,#2f5240)',
  'linear-gradient(135deg,#2a1c33,#5a2a55)',
  'linear-gradient(135deg,#231a14,#5c3a1e)',
]

function thumbFor(id) {
  let hash = 0
  for (let i = 0; i < (id || '').length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return THUMB_GRADIENTS[hash % THUMB_GRADIENTS.length]
}

function Dashboard({ user, token }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [usage, setUsage] = useState(null)
  const [sites, setSites] = useState([])
  const [loading, setLoading] = useState(true)
  const [aiPrompt, setAiPrompt] = useState('')
  const aiInputRef = useRef(null)

  useEffect(() => {
    fetchData()
  }, [])

  const fetchData = async () => {
    try {
      const [usageRes, sitesRes] = await Promise.all([
        axios.get('/api/usage', {
          headers: { Authorization: `Bearer ${token}` }
        }),
        axios.get('/api/sites', {
          headers: { Authorization: `Bearer ${token}` }
        })
      ])

      setUsage(usageRes.data)
      setSites(sitesRes.data)
    } catch (error) {
      console.error('Erro ao carregar dados:', error)

      setUsage({
        plan: 'free',
        storage: { used: '0', limit: 100, unit: 'MB' },
        traffic: { used: '0', limit: 2000, unit: 'MB' },
        balance: 0,
        status: 'ok'
      })
    } finally {
      setLoading(false)
    }
  }

  if (loading) {
    return (
      <main className="dashboard">
        <div className="loading">
          <div className="loading-spinner"></div>
          <span>{t('dashboard.loading')}</span>
        </div>
      </main>
    )
  }

  // A API (/api/usage) sempre manda os números em MB (usage.storage.unit ===
  // 'MB'), pra bater exatamente com storageMB/trafficMB de PLANS no server.
  // Formatamos pra GB só na exibição quando o valor for grande.
  const formatStorage = (value) => {
    const n = parseFloat(value || 0)
    if (n >= 1024) return `${(n / 1024).toFixed(1)} GB`
    return `${n.toFixed(n < 10 ? 2 : 0)} MB`
  }

  const hour = new Date().getHours()
  const greetingKey = hour < 12 ? 'dashboard.greeting.morning' : hour < 18 ? 'dashboard.greeting.afternoon' : 'dashboard.greeting.evening'

  function focusAiCard() {
    aiInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    aiInputRef.current?.focus()
  }

  function handleAiSubmit(e) {
    e.preventDefault()
    const text = aiPrompt.trim()
    if (!text) { focusAiCard(); return }
    // Reaproveita o builder de IA de verdade que já existe na Home —
    // não duplica a lógica de geração aqui, só entrega o prompt pronto
    // e pede pra já começar (autostart=1).
    navigate(`/?prompt=${encodeURIComponent(text)}&autostart=1`)
  }

  return (
    <main className="dashboard">
      <div className="dashboard-container">

        {/* HEADER */}
        <div className="dashboard-header">
          <div>
            <h1>{t(greetingKey)}, {user?.name || t('dashboard.defaultUser')}!</h1>
            <p>{t('dashboard.heroSubtitle')}</p>
          </div>
        </div>

        <div className="dashboard-grid">

          {/* MAIN COLUMN */}
          <div className="dashboard-main">

            {/* CREATE WITH AI */}
            <form className="ai-card" onSubmit={handleAiSubmit}>
              <div className="ai-card-title">
                <Sparkles size={17} />
                {t('dashboard.ai.title')}
              </div>
              <div className="ai-card-row">
                <input
                  ref={aiInputRef}
                  type="text"
                  value={aiPrompt}
                  onChange={(e) => setAiPrompt(e.target.value)}
                  placeholder={t('dashboard.ai.placeholder')}
                />
                <button type="submit" className="btn-primary ai-generate-btn">
                  {t('dashboard.ai.generate')}
                  <ArrowRight size={16} />
                </button>
              </div>
            </form>

            {/* QUICK ACTIONS */}
            <div className="quick-actions-block">
              <span className="quick-actions-label">{t('dashboard.quickActions')}</span>
              <div className="quick-actions-grid">
                <button type="button" className="quick-action" onClick={focusAiCard}>
                  <span className="quick-action-icon"><Sparkles size={17} /></span>
                  {t('dashboard.quickActions.create')}
                </button>
                <Link to="/dashboard/sites" className="quick-action">
                  <span className="quick-action-icon"><Upload size={17} /></span>
                  {t('dashboard.quickActions.upload')}
                </Link>
                <Link to="/dashboard/sites" className="quick-action">
                  <span className="quick-action-icon"><Settings2 size={17} /></span>
                  {t('dashboard.quickActions.manage')}
                </Link>
                <Link to="/dashboard/consumo" className="quick-action">
                  <span className="quick-action-icon"><BarChart3 size={17} /></span>
                  {t('dashboard.quickActions.analytics')}
                </Link>
              </div>
            </div>

            {/* RECENT SITES */}
            <div className="card recent-sites-card">
              <div className="card-header">
                <div className="card-title">
                  <div className="card-title-icon">
                    <Globe size={19} />
                  </div>
                  <div>
                    <h2>{t('dashboard.recentSites')}</h2>
                    <span>
                      {sites.length}{' '}
                      {sites.length === 1 ? t('dashboard.sitePublished') : t('dashboard.sitesPublished')}
                    </span>
                  </div>
                </div>
                <Link to="/dashboard/sites" className="view-all">
                  {t('dashboard.viewAll')}
                  <ArrowRight size={16} />
                </Link>
              </div>

              {sites.length === 0 ? (
                <div className="empty-state">
                  <div className="empty-icon">
                    <Globe size={30} />
                  </div>
                  <h3>{t('dashboard.noSites')}</h3>
                  <p>{t('dashboard.noSitesHelper')}</p>
                  <Link to="/dashboard/sites" className="btn-primary">
                    <Plus size={17} />
                    {t('dashboard.createFirstSite')}
                  </Link>
                </div>
              ) : (
                <div className="recent-sites-grid">
                  {sites.slice(0, 3).map(site => (
                    <Link
                      key={site.siteId}
                      to={`/dashboard/sites/${site.siteId}`}
                      className="site-thumb-card"
                    >
                      <div className="site-thumb" style={{ background: thumbFor(site.siteId) }}>
                        <span className="site-thumb-initial">{(site.name || '?')[0]?.toUpperCase()}</span>
                      </div>
                      <div className="site-thumb-body">
                        <strong>{site.domain || site.name}</strong>
                        <div className="site-thumb-meta">
                          <span className="site-status">
                            <span></span>
                            {t('dashboard.online')}
                          </span>
                          <span className="site-thumb-link">
                            {t('dashboard.manage')} <ArrowRight size={12} />
                          </span>
                        </div>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </div>

            {/* CTA */}
            <div className="cta-card">
              <div className="cta-icon">
                <Rocket size={28} />
              </div>
              <div className="cta-content">
                <h3>{t('dashboard.cta.title')}</h3>
                <p>{t('dashboard.cta.subtitle')}</p>
              </div>
              <Link to="/dashboard/billing" className="btn-primary btn-large">
                {t('dashboard.cta.viewPlans')}
                <ArrowRight size={18} />
              </Link>
            </div>

          </div>

          {/* SIDE COLUMN */}
          <div className="dashboard-side">

            <div className="infra-card">
              <div className="infra-card-header">
                <span>{t('dashboard.infrastructure')}</span>
                <span className={`badge ${usage?.status === 'ok' ? 'badge-success' : 'badge-warning'}`}>
                  <span className="badge-dot"></span>
                  {usage?.status === 'ok' ? t('dashboard.statusActive') : t('dashboard.statusLimited')}
                </span>
              </div>

              <div className="infra-stats">
                <div className="infra-stat">
                  <span className="infra-stat-label">{t('dashboard.infrastructure.sites')}</span>
                  <span className="infra-stat-value">{sites.length}</span>
                </div>
                <div className="infra-stat">
                  <span className="infra-stat-label">{t('dashboard.storage')}</span>
                  <span className="infra-stat-value">{formatStorage(usage?.storage?.used)}</span>
                  <span className="infra-stat-sub">/ {formatStorage(usage?.storage?.limit)}</span>
                </div>
                <div className="infra-stat">
                  <span className="infra-stat-label">{t('dashboard.traffic')}</span>
                  <span className="infra-stat-value">{formatStorage(usage?.traffic?.used)}</span>
                  <span className="infra-stat-sub">/ {formatStorage(usage?.traffic?.limit)}</span>
                </div>
                <div className="infra-stat">
                  <span className="infra-stat-label">{t('dashboard.currentPlan')}</span>
                  <span className="infra-stat-value plan-value">{usage?.plan?.toUpperCase() || 'FREE'}</span>
                </div>
              </div>

              <div className="infra-balance">
                <CreditCard size={14} />
                {t('dashboard.availableBalance')}
                <strong>${(usage?.balance ?? 0).toFixed(2)}</strong>
              </div>
            </div>

            <Link to="/dashboard/cdn" className="cdn-card">
              <div className="cdn-card-header">
                <span className="cdn-card-icon"><Radio size={16} /></span>
                {t('dashboard.cdn.title')}
              </div>
              <p>{t('dashboard.cdn.tagline')}</p>
              <div className="cdn-dots" aria-hidden="true">
                {Array.from({ length: 36 }).map((_, i) => <span key={i}></span>)}
              </div>
            </Link>

          </div>

        </div>

      </div>
    </main>
  )
}

export default Dashboard
