import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import axios from 'axios'
import { useTranslation } from '../i18n/LanguageContext'
import './Billing.css'

import {
  Zap,
  Loader,
  CheckCircle,
  XCircle,
  Receipt,
  BadgeCheck,
  Star,
  Gift,
  Rocket,
  Globe,
  HardDrive,
  Gauge,
  ShieldCheck,
  Wallet,
  QrCode,
  CreditCard,
  ArrowRight,
  TrendingDown,
  ArrowUpRight
} from 'lucide-react'

function statusLabel(status, t) {
  switch (status) {
    case 'ok': return { text: t('consumption.statusOk'), tone: 'ok' }
    case 'insufficient_partial': return { text: t('consumption.statusInsufficient'), tone: 'warning' }
    case 'frozen': return { text: t('consumption.statusFrozen'), tone: 'danger' }
    default: return { text: status || '—', tone: 'ok' }
  }
}

function Billing({ user, token, onPlanChange }) {
  const { t, lang } = useTranslation()
  const [tab, setTab] = useState('overview')

  const [plans, setPlans] = useState(null)
  const [solUsd, setSolUsd] = useState(null) // cotação SOL/USD (só informativa; o QR traz o valor exato)
  const [selectedPlan, setSelectedPlan] = useState(null)
  const [loading, setLoading] = useState(false)
  const [solanaPayment, setSolanaPayment] = useState(null)
  const [confirmMsg, setConfirmMsg] = useState(null)
  const [methods, setMethods] = useState({ stripe: true, solana: true })

  const [rechargeAmount, setRechargeAmount] = useState(20)
  const [rechargePayment, setRechargePayment] = useState(null)
  const [rechargeLoading, setRechargeLoading] = useState(false)

  const [stripeAmount, setStripeAmount] = useState(10)
  const [stripePlanLoading, setStripePlanLoading] = useState(false)
  const [stripeLoading, setStripeLoading] = useState(false)

  const [history, setHistory] = useState(null)
  const [historyLoading, setHistoryLoading] = useState(true)

  const currentPlan = user?.plan || 'free'

  // Tudo é USD. Valores pequenos (custo por dia) mostram 4 casas.
  const usd = (n) => {
    const v = Number(n || 0)
    const small = v !== 0 && Math.abs(v) < 1
    return '$' + v.toLocaleString('en-US', { minimumFractionDigits: small ? 4 : 2, maximumFractionDigits: small ? 4 : 2 })
  }

  useEffect(() => {
    fetchPlans()
    fetchMethods()
    fetchHistory()

    // Volta do Stripe Checkout: /dashboard/billing?billing=success|cancel
    const params = new URLSearchParams(window.location.search)
    const billingResult = params.get('billing')
    if (billingResult === 'success') {
      setConfirmMsg({ ok: true, text: `✅ ${t('billing.confirm.stripeDone')}` })
      onPlanChange?.()
    } else if (billingResult === 'cancel') {
      setConfirmMsg({ ok: false, text: t('billing.confirm.stripeCancelled') })
    }
    if (billingResult) {
      params.delete('billing')
      const rest = params.toString()
      window.history.replaceState({}, '', window.location.pathname + (rest ? `?${rest}` : ''))
    }
  }, [])

  // Pré-seleciona um plano pago diferente do atual assim que os planos chegam
  useEffect(() => {
    if (plans && !selectedPlan) {
      const firstUpgrade = Object.keys(plans).find(k => k !== currentPlan && k !== 'free')
      setSelectedPlan(firstUpgrade || currentPlan)
    }
  }, [plans])

  // Se trocar de plano selecionado, descarta um QR pendente de outro plano
  useEffect(() => {
    setSolanaPayment(null)
  }, [selectedPlan])

  const fetchPlans = async () => {
    try {
      const response = await axios.get('/api/billing/plans')
      setPlans(response.data.plans)
      setSolUsd(response.data.solUsd)
    } catch (error) {
      console.error('Erro ao carregar planos:', error)
    }
  }

  const fetchMethods = async () => {
    try {
      const response = await axios.get('/api/billing/methods', {
        headers: { Authorization: `Bearer ${token}` }
      })
      setMethods(response.data)
    } catch {
      // Se a rota não existir/falhar, mantém os métodos visíveis por padrão.
    }
  }

  const fetchHistory = async () => {
    setHistoryLoading(true)
    try {
      const response = await axios.get('/api/billing/history?days=30', {
        headers: { Authorization: `Bearer ${token}` }
      })
      setHistory(response.data)
    } catch (error) {
      console.error('Erro ao carregar histórico:', error)
    } finally {
      setHistoryLoading(false)
    }
  }

  const handleSolanaPayment = async () => {
    setLoading(true)
    setConfirmMsg(null)
    try {
      const response = await axios.post('/api/billing/solana',
        { plan: selectedPlan },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      setSolanaPayment(response.data)
      pollSolanaStatus(response.data.paymentId)
    } catch (error) {
      alert(t('billing.error.generic') + ': ' + (error.response?.data?.error || error.message))
    } finally {
      setLoading(false)
    }
  }

  // Confirmação é 100% on-chain: o backend procura, pela reference key, uma
  // transação confirmada na devnet que pagou o valor certo pro treasury
  // wallet. Sem isso o plano nunca é ativado.
  const pollSolanaStatus = (paymentId) => {
    const interval = setInterval(async () => {
      try {
        const response = await axios.get(`/api/billing/solana/${paymentId}`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        if (response.data.confirmed) {
          clearInterval(interval)
          setConfirmMsg({ ok: true, text: `✅ ${t('billing.confirm.planActivated', { plan: response.data.plan })}` })
          setSolanaPayment(null)
          onPlanChange?.()
          fetchHistory()
        }
      } catch {
        clearInterval(interval)
      }
    }, 3000)
  }

  const handleRecharge = async () => {
    if (!rechargeAmount || rechargeAmount <= 0) {
      alert(t('billing.error.invalidRecharge'))
      return
    }
    setRechargeLoading(true)
    setConfirmMsg(null)
    try {
      // Saldo é todo em USD: manda o valor em dólar, o backend converte em SOL pela cotação do
      // momento (travada no pedido) e, confirmado on-chain, credita exatamente esse USD.
      const response = await axios.post('/api/billing/solana/recharge',
        { amountUsd: Number(rechargeAmount) },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      setRechargePayment(response.data)
      pollRechargeStatus(response.data.paymentId)
    } catch (error) {
      alert(t('billing.error.generic') + ': ' + (error.response?.data?.error || error.message))
    } finally {
      setRechargeLoading(false)
    }
  }

  const pollRechargeStatus = (paymentId) => {
    const interval = setInterval(async () => {
      try {
        const response = await axios.get(`/api/billing/solana/${paymentId}`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        if (response.data.confirmed) {
          clearInterval(interval)
          setConfirmMsg({ ok: true, text: `✅ ${t('billing.confirm.rechargeDone', { amount: response.data.amountUsd })}` })
          setRechargePayment(null)
          onPlanChange?.()
          fetchHistory()
        }
      } catch {
        clearInterval(interval)
      }
    }, 3000)
  }

  // Troca de plano usando o saldo em USD (cobrança diária = preço ÷ 30).
  const handleUseBalance = async () => {
    setStripePlanLoading(true)
    setConfirmMsg(null)
    try {
      const response = await axios.post('/api/billing/plan',
        { plan: selectedPlan },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      setConfirmMsg({ ok: true, text: `✅ ${t('billing.confirm.planSwitched', { plan: response.data.plan })}` })
      onPlanChange?.()
      fetchHistory()
    } catch (error) {
      setConfirmMsg({ ok: false, text: error.response?.data?.error || t('billing.error.generic') })
    } finally {
      setStripePlanLoading(false)
    }
  }

  const handleStripeRecharge = async () => {
    if (!stripeAmount || stripeAmount <= 0) {
      alert(t('billing.error.invalidRecharge'))
      return
    }
    setStripeLoading(true)
    try {
      const response = await axios.post('/api/billing/stripe/checkout',
        {
          amountUsd: Number(stripeAmount),
          successUrl: `${window.location.origin}/dashboard/billing?billing=success`,
          cancelUrl: `${window.location.origin}/dashboard/billing?billing=cancel`
        },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      window.location.href = response.data.checkoutUrl
    } catch (error) {
      alert((error.response?.data?.error) || t('billing.stripe.unavailable'))
      setStripeLoading(false)
    }
  }

  if (!plans || !selectedPlan) {
    return <div className="loading">{t('billing.loadingPlans')}</div>
  }

  const recentHistory = [...(history?.history || [])].reverse().slice(0, 5)

  return (
    <div>
      <div className="billing-header">
        <h1><Receipt size={22} /> {t('billing.title')}</h1>
        <p>{t('billing.subtitle')}</p>
      </div>

      {confirmMsg && (
        <div className={`confirm-banner ${confirmMsg.ok ? 'ok' : 'warn'}`}>
          {confirmMsg.ok ? <CheckCircle size={18} /> : <XCircle size={18} />}
          <span>{confirmMsg.text}</span>
        </div>
      )}

      <div className="subtabs">
        <button className={`subtab ${tab === 'overview' ? 'active' : ''}`} onClick={() => setTab('overview')}>{t('billing.tab.overview')}</button>
        <button className={`subtab ${tab === 'plans' ? 'active' : ''}`} onClick={() => setTab('plans')}>{t('billing.tab.plans')}</button>
        <button className={`subtab ${tab === 'methods' ? 'active' : ''}`} onClick={() => setTab('methods')}>{t('billing.tab.methods')}</button>
        <button className={`subtab ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>{t('billing.tab.history')}</button>
      </div>

      {/* =========== OVERVIEW =========== */}
      {tab === 'overview' && (
        <>
          <div className="overview-grid">
            <div className="plan-summary-card">
              <h3>{t('billing.overview.currentPlan')}</h3>
              <span className="badge-plan">{plans[currentPlan]?.name || currentPlan}</span>
              <div className="plan-summary-price">
                {plans[currentPlan]?.priceUsd ? (
                  <>$<span>{plans[currentPlan].priceUsd}</span><small>{t('billing.plan.perMonth')}</small></>
                ) : (
                  <span>{t('billing.plan.free.price')}</span>
                )}
              </div>
              <div className="plan-summary-stats">
                <div>
                  <span>{t('billing.overview.balance')}</span>
                  <strong>{usd(history?.balance ?? user?.balance ?? 0)}</strong>
                </div>
                <div>
                  <span>{t('billing.overview.dailyCost')}</span>
                  <strong>{usd(history?.costPerDayUsd ?? 0)}</strong>
                </div>
              </div>
              <button className="btn-outline" onClick={() => setTab('plans')}>
                {t('billing.overview.managePlan')} <ArrowRight size={14} />
              </button>
            </div>

            <div className="solana-promo-card">
              <img src={`${import.meta.env.BASE_URL}solana-banner.png`} alt="Pay with Solana — Lower fees, Faster, Decentralized" />
              <div className="solana-promo-overlay">
                <button className="btn-primary" onClick={() => setTab('methods')}>
                  {t('billing.overview.solanaCta')} <ArrowUpRight size={14} />
                </button>
              </div>
            </div>
          </div>

          <div className="overview-grid overview-grid-2">
            <div className="card methods-summary-card">
              <div className="card-heading">
                <div>
                  <h3>{t('billing.overview.methodsTitle')}</h3>
                  <p>{t('billing.overview.methodsDesc')}</p>
                </div>
                <button className="btn-outline btn-sm" onClick={() => setTab('methods')}>{t('billing.overview.manage')}</button>
              </div>
              <div className="method-row">
                <span className="method-chip"><Zap size={14} /> Solana</span>
                <span className="method-status ok">{t('billing.overview.solanaConnected')}</span>
              </div>
              <div className="method-row">
                <span className="method-chip"><CreditCard size={14} /> Stripe</span>
                <span className={`method-status ${methods.stripe ? 'ok' : 'off'}`}>
                  {methods.stripe ? t('billing.overview.stripeAvailable') : t('billing.overview.stripeOff')}
                </span>
              </div>
            </div>

            <div className="card history-summary-card">
              <div className="card-heading">
                <div><h3>{t('billing.overview.recentHistory')}</h3></div>
                <button className="btn-outline btn-sm" onClick={() => setTab('history')}>{t('billing.overview.viewAll')}</button>
              </div>
              {historyLoading ? (
                <p className="consumption-empty">{t('consumption.loading')}</p>
              ) : recentHistory.length === 0 ? (
                <p className="consumption-empty">{t('consumption.noRecords')}</p>
              ) : (
                <table className="mini-history-table">
                  <tbody>
                    {recentHistory.map(h => (
                      <tr key={h.date}>
                        <td>{new Date(h.date + 'T00:00:00').toLocaleDateString(lang === 'en' ? 'en-US' : 'pt-BR')}</td>
                        <td className="cell-plan">{h.plan}</td>
                        <td className="cell-right">{h.costUsd > 0 ? usd(h.costUsd) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}

      {/* =========== PLANS =========== */}
      {tab === 'plans' && (
        <>
          <div className="plans-grid">
            {Object.entries(plans).map(([key, plan]) => (
              <div
                key={key}
                className={`plan-card ${selectedPlan === key ? 'selected' : ''} ${currentPlan === key ? 'current' : ''}`}
                onClick={() => setSelectedPlan(key)}
              >
                <div className="plan-badge">
                  {currentPlan === key && (<><BadgeCheck size={12} /> {t('billing.plan.current')}</>)}
                  {currentPlan !== key && key === 'pro' && (<><Star size={12} /> {t('billing.plan.popular')}</>)}
                  {currentPlan !== key && key === 'free' && (<><Gift size={12} /> {t('billing.plan.free')}</>)}
                  {currentPlan !== key && key === 'basic' && (<><Rocket size={12} /> {t('billing.plan.recommended')}</>)}
                </div>

                <h3>{plan.name}</h3>

                <div className="plan-price">
                  {plan.priceUsd === 0 ? (
                    <span>{t('billing.plan.free.price')}</span>
                  ) : (
                    <>
                      $<span>{plan.priceUsd}</span>
                      <span className="plan-period">{t('billing.plan.perMonth')}</span>
                    </>
                  )}
                </div>

                <div className="plan-features">
                  <div className="feature">
                    <span className="check"><Globe size={11} /></span>
                    <span>{plan.maxSites} {t('billing.plan.sites')}{plan.maxSites > 1 ? 's' : ''}</span>
                  </div>
                  <div className="feature">
                    <span className="check"><HardDrive size={11} /></span>
                    <span>
                      {plan.storageMB >= 1024 ? `${(plan.storageMB / 1024).toFixed(1)} GB` : `${plan.storageMB} MB`}
                      {' '}{t('billing.plan.storage')}
                    </span>
                  </div>
                  <div className="feature">
                    <span className="check"><Gauge size={11} /></span>
                    <span>
                      {plan.trafficMB >= 1024 ? `${(plan.trafficMB / 1024).toFixed(1)} GB` : `${plan.trafficMB} MB`}
                      {' '}{t('billing.plan.traffic')}
                    </span>
                  </div>
                  <div className="feature">
                    <span className="check"><ShieldCheck size={11} /></span>
                    <span>{t('billing.plan.ssl')}</span>
                  </div>
                </div>

                <button className={`btn-select ${selectedPlan === key ? 'active' : ''}`} disabled={currentPlan === key}>
                  {currentPlan === key ? (<><BadgeCheck size={14} /> {t('billing.plan.selectCurrent')}</>) : selectedPlan === key ? (<><CheckCircle size={14} /> {t('billing.plan.selected')}</>) : (<>{t('billing.plan.select')} <Rocket size={13} /></>)}
                </button>
              </div>
            ))}
          </div>

          {selectedPlan === 'free' ? (
            <div className="payment-section">
              <div className="payment-notice free-notice">
                <Gift size={18} />
                <p>{t('billing.payment.free.notice')}</p>
              </div>
            </div>
          ) : currentPlan === selectedPlan ? (
            <div className="payment-section">
              <div className="payment-notice">
                <BadgeCheck size={18} />
                <p>{t('billing.payment.current.notice')}</p>
              </div>
            </div>
          ) : (
            <div className="payment-section">
              <h2><Wallet size={19} /> {t('billing.payment.title')}</h2>

              <div className="plan-pay-grid">
              <div className="payment-method-group solana-highlight">
                <div className="method-header">
                  <span className="payment-title solana-title"><Zap size={17} /> SOLANA</span>
                  <p className="method-desc">{t('billing.payment.methodDesc')}</p>
                </div>

                <div className="method-form solana-form">
                  <div className="solana-info">
                    <div className="info-box">
                      <span className="info-label">{t('billing.payment.youPay')}</span>
                      <span className="info-value">{usd(plans[selectedPlan].priceUsd)}</span>
                      <span className="exchange-rate">
                        {solUsd ? `≈ ${(plans[selectedPlan].priceUsd / solUsd).toFixed(6)} SOL` : ''}
                      </span>
                    </div>
                  </div>

                  {solanaPayment && (
                    <div className="payment-qr">
                      <h4><QrCode size={16} /> {t('billing.payment.scanQr')}</h4>
                      <div className="qr-code-box">
                        <img src={solanaPayment.qrCodeImage} alt="Solana Pay QR" />
                      </div>
                      <p className="small-text" style={{ fontWeight: 600 }}>
                        {t('billing.payment.walletTip')}
                      </p>

                      <div className="solana-address-box">
                        <span className="info-label">{t('billing.payment.sendAddress')}</span>
                        <p><code>{solanaPayment.recipientWallet}</code></p>
                        <p><code>{solanaPayment.solanaAmount} SOL</code></p>
                      </div>

                      <div className="solana-address-box warn">
                        <span className="info-label">{t('billing.payment.notAnAddressWarning')}</span>
                        <p>
                          {t('billing.payment.reference')}: <code>{solanaPayment.reference}</code>
                        </p>
                        <p className="small-text">
                          {t('billing.payment.referenceExplain')}
                        </p>
                      </div>
                      <p className="small-text">
                        {t('billing.payment.supportedWallets')}
                      </p>
                    </div>
                  )}

                  <button
                    className="btn-primary btn-pay"
                    onClick={handleSolanaPayment}
                    disabled={loading}
                  >
                    {loading ? (
                      <><Loader size={17} className="spin" /> {t('billing.payment.generating')}</>
                    ) : (
                      <><Zap size={17} /> {solanaPayment ? t('billing.payment.newQr') : t('billing.payment.pay')}</>
                    )}
                  </button>
                </div>
              </div>

              <div className="payment-method-group">
                <div className="method-header">
                  <span className="payment-title card-title"><Zap size={17} /> {t('billing.plan.useBalance')}</span>
                  <p className="method-desc">{t('billing.plan.useBalance.desc')}</p>
                </div>

                <div className="method-form solana-form">
                  <div className="solana-info">
                    <div className="info-box">
                      <span className="info-label">{t('billing.overview.balance')}</span>
                      <span className="info-value">{usd(history?.balance ?? user?.balance ?? 0)}</span>
                      <span className="exchange-rate">{usd(plans[selectedPlan].priceUsd / 30)} / {lang === 'en' ? 'day' : 'dia'}</span>
                    </div>
                  </div>

                  <button
                    className="btn-primary btn-pay"
                    onClick={handleUseBalance}
                    disabled={stripePlanLoading || selectedPlan === currentPlan}
                  >
                    {stripePlanLoading ? (
                      <><Loader size={17} className="spin" /> {t('billing.payment.generating')}</>
                    ) : (
                      <><Zap size={17} /> {t('billing.plan.useBalance')}</>
                    )}
                  </button>
                </div>
              </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* =========== PAYMENT METHODS =========== */}
      {tab === 'methods' && (
        <>
          <div className="methods-layout">
          <div className="methods-grid">
            <div className="payment-section">
              <h2><Zap size={19} /> {t('billing.recharge.title')}</h2>
              <p className="method-desc">
                {t('billing.recharge.balanceLabel')}: <strong>{usd(user?.balance || 0)}</strong>
                {' '}— {t('billing.recharge.helper')}
              </p>
              <p className="method-desc" style={{ marginTop: -4 }}>
                {t('billing.recharge.sharedNote')}
              </p>

              <div className="method-form solana-form">
                <div className="recharge-input-row">
                  <label>
                    {t('billing.recharge.amount')}
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={rechargeAmount}
                      onChange={(e) => { setRechargeAmount(e.target.value); setRechargePayment(null) }}
                    />
                  </label>
                  {solUsd && rechargeAmount > 0 && (
                    <span className="exchange-rate">≈ {(Number(rechargeAmount) / solUsd).toFixed(6)} SOL</span>
                  )}
                </div>

                {rechargePayment && (
                  <div className="payment-qr">
                    <h4><QrCode size={16} /> {t('billing.recharge.scanQr')}</h4>
                    <div className="qr-code-box">
                      <img src={rechargePayment.qrCodeImage} alt="Solana Pay QR" />
                    </div>
                    <div className="solana-address-box">
                      <span className="info-label">{t('billing.recharge.sendAddress')}</span>
                      <p><code>{rechargePayment.recipientWallet}</code></p>
                      <p><code>{rechargePayment.solanaAmount} SOL</code></p>
                    </div>
                    <div className="solana-address-box warn">
                      <span className="info-label">{t('billing.recharge.noSendWarning')}</span>
                      <p>{t('billing.recharge.reference')}: <code>{rechargePayment.reference}</code></p>
                    </div>
                  </div>
                )}

                <button
                  className="btn-primary btn-pay"
                  onClick={handleRecharge}
                  disabled={rechargeLoading}
                >
                  {rechargeLoading ? (
                    <><Loader size={17} className="spin" /> {t('billing.recharge.generating')}</>
                  ) : (
                    <><Zap size={17} /> {rechargePayment ? t('billing.recharge.newQr') : t('billing.recharge.submit')}</>
                  )}
                </button>
              </div>
            </div>

            {methods.stripe && (
              <div className="payment-section">
                <h2><CreditCard size={19} /> {t('billing.stripe.title')}</h2>
                <p className="method-desc">{t('billing.stripe.desc')}</p>

                <div className="method-form stripe-form">
                  <div className="recharge-input-row">
                    <label>
                      {t('billing.stripe.amount')}
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={stripeAmount}
                        onChange={(e) => setStripeAmount(e.target.value)}
                      />
                    </label>
                  </div>

                  <button
                    className="btn-primary btn-pay btn-stripe"
                    onClick={handleStripeRecharge}
                    disabled={stripeLoading}
                  >
                    {stripeLoading ? (
                      <><Loader size={17} className="spin" /> {t('billing.stripe.redirecting')}</>
                    ) : (
                      <><CreditCard size={17} /> {t('billing.stripe.pay')}</>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>

          <aside className="methods-side">
            <div className="solana-promo-card side">
              <img src={`${import.meta.env.BASE_URL}solana-banner.png`} alt="Pay with Solana — Lower fees, Faster, Decentralized" />
            </div>
          </aside>
          </div>
        </>
      )}

      {/* =========== HISTORY =========== */}
      {tab === 'history' && (
        <div className="card full-width">
          <div className="card-heading">
            <div>
              <h3>{t('consumption.details')}</h3>
              <p>{t('consumption.detailsDesc')}</p>
            </div>
            <Link to="/dashboard/consumo" className="btn-outline btn-sm">
              {t('consumption.title')} <TrendingDown size={14} />
            </Link>
          </div>

          {historyLoading ? (
            <p className="consumption-empty">{t('consumption.loading')}</p>
          ) : !history || history.history.length === 0 ? (
            <p className="consumption-empty">{t('consumption.noRecords')}</p>
          ) : (
            <div className="consumption-table-wrapper">
              <table className="consumption-table">
                <thead>
                  <tr>
                    <th>{t('consumption.table.date')}</th>
                    <th>{t('consumption.table.plan')}</th>
                    <th>{t('consumption.table.sites')}</th>
                    <th>{t('consumption.table.debited')}</th>
                    <th>{t('consumption.table.balanceAfter')}</th>
                    <th>{t('consumption.table.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {[...history.history].reverse().map((h) => {
                    const st = statusLabel(h.status, t)
                    return (
                      <tr key={h.date}>
                        <td>{new Date(h.date + 'T00:00:00').toLocaleDateString(lang === 'en' ? 'en-US' : 'pt-BR')}</td>
                        <td className="cell-plan">{h.plan}</td>
                        <td>{h.sitesCount}</td>
                        <td>{h.costUsd > 0 ? usd(h.costUsd) : '—'}</td>
                        <td>{usd(h.balanceAfter)}</td>
                        <td>
                          <span className={`consumption-badge tone-${st.tone}`}>{st.text}</span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab !== 'history' && (
        <div className="billing-info">
          <div className="info-box">
            <h3><Receipt size={16} /> {t('billing.info.billing.title')}</h3>
            <ul>
              <li><CheckCircle size={13} /> {t('billing.info.billing.item1')}</li>
              <li><CheckCircle size={13} /> {t('billing.info.billing.item2')}</li>
              <li><CheckCircle size={13} /> {t('billing.info.billing.item3')}</li>
              <li><CheckCircle size={13} /> {t('billing.info.billing.item4')}</li>
            </ul>
          </div>
          <div className="info-box">
            <h3><Zap size={16} /> {t('billing.info.solana.title')}</h3>
            <ul>
              <li><CheckCircle size={13} /> {t('billing.info.solana.item1')}</li>
              <li><CheckCircle size={13} /> {t('billing.info.solana.item2')}</li>
              <li><CheckCircle size={13} /> {t('billing.info.solana.item3')}</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}
export default Billing