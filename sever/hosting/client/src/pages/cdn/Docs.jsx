import { useI18n } from '../../i18n/I18nContext'

export default function Docs() {
  const { t } = useI18n()
  const d = t.docs
  return (
    <div>
      <h1 className="section-title">{d.title}</h1>
      <p className="section-sub">{d.subtitle}</p>

      <div className="card" style={{ marginBottom: 20 }}>
        <h3 style={{ fontSize: 14.5, marginBottom: 10 }}>Endpoints</h3>
        <div className="code-panel">
          <span className="dim">POST</span> /api/directory/heartbeat  <span className="dim">{'// bytes relay -> pontos (points.js)'}</span><br />
          <span className="dim">GET</span>  /api/billing/balance      <span className="dim">// saldo de créditos</span><br />
          <span className="dim">POST</span> /api/billing/stripe/checkout<br />
          <span className="dim">POST</span> /api/billing/sol/deposit-address
        </div>
      </div>
    </div>
  )
}
