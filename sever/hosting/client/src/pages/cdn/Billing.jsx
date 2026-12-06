import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import { useI18n } from '../../i18n/I18nContext'
import { api } from '../../lib/api'

// Recarga de saldo NÃO mora mais aqui: é a mesma conta/saldo da
// hospedagem, então tem um único lugar pra recarregar (/dashboard/billing,
// com Solana e cartão). Essa página fica só com o que é específico da
// CDN — quanto já foi consumido em entrega de vídeo e o histórico —
// que é diferente do consumo de hospedagem.
// Saldo da conta é em USD (hospedagem + CDN). SOL só existe na hora de PAGAR a recarga, nunca no saldo.
const usd = (n) => {
  const v = Number(n || 0)
  const small = v !== 0 && Math.abs(v) < 1
  return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: small ? 4 : 2, maximumFractionDigits: small ? 4 : 2 })
}

export default function Billing() {
  const { t } = useI18n()
  const b = t.billing
  const [balance, setBalance] = useState(null)
  const [history, setHistory] = useState([])
  const [error, setError] = useState('')

  useEffect(() => {
    Promise.all([api.billingBalance(), api.billingHistory()])
      .then(([bal, hist]) => { setBalance(bal.balance); setHistory(hist.history) })
      .catch(e => setError(e.message))
  }, [])

  return (
    <div>
      <h1 className="section-title">{b.title}</h1>
      <p className="section-sub">Consumo e histórico da CDN — o saldo é o mesmo da conta (hospedagem + CDN juntos).</p>

      {error && <div className="card" style={{ marginBottom: 20, color: 'var(--danger, #f87171)' }}>{error}</div>}

      <div className="stat-grid" style={{ marginBottom: 24 }}>
        <div className="stat-card">
          <div className="stat-label">{b.balance}</div>
          <div className="stat-value mono">{balance === null ? '—' : usd(balance)}</div>
          <div className="stat-sub">entrega $0,30/1000min (equivalente) + storage residual (só vídeo estático)</div>
        </div>
      </div>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ fontSize: 14.5 }}>{b.history}</h3>
          <button className="btn btn-secondary btn-sm"><Download size={13} /> {b.invoices}</button>
        </div>
        {history.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>sem lançamentos ainda.</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>{b.date}</th>
                <th>{b.method}</th>
                <th>{b.desc}</th>
                <th>{b.value}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h, i) => (
                <tr key={i}>
                  <td className="mono">{new Date(h.date).toLocaleString()}</td>
                  <td>{h.method}</td>
                  <td>{h.desc}</td>
                  <td className="mono" style={{ color: h.value.startsWith('+') ? 'var(--success)' : 'var(--text-primary)' }}>{h.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
