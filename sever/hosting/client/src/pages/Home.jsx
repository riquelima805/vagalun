import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import axios from 'axios'
import { useAuth } from '../auth/AuthContext'
import homeCss from '../assets/home.css?raw'
import homeSprite from '../assets/home-sprite.svg?raw'

// Prompts prontos (chips + cards de template) — mesmos da index estática.
const PRESETS = {
  kpop: 'Build a site for a K-pop fan community with forums, weekly voting for favorite idols, a photo gallery and a live-stream schedule. Dark theme with red accents.',
  store: 'Build an online store for streetwear with a product grid, category filters, a shopping cart drawer and a checkout form. Clean, bold look.',
  portfolio: 'Build a portfolio site for a freelance illustrator with a project gallery, an about section and a contact form. Minimal dark design.',
  blog: 'Build a blog with a featured post, an article list, categories, an about section and a newsletter signup. Readable, editorial layout.',
  community: 'Build a community site with discussion forums, member profiles, upcoming events and a join button. Friendly, modern design.',
  stream: 'Build a landing page for a live streaming channel with a stream schedule, chat preview, clips section and a subscribe button. Purple and red neon style.',
}

export default function Home() {
  const { token } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const [prompt, setPrompt] = useState('')
  const [flash, setFlash] = useState(false)
  const [pressedChip, setPressedChip] = useState(null)
  const [studioOpen, setStudioOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msgs, setMsgs] = useState([]) // {kind:'user'|'ai'|'err'|'typing', text}
  const [draftId, setDraftId] = useState(null)
  const [previewUrl, setPreviewUrl] = useState(null) // draft preview (/drafts/:id/)
  const [publishedSite, setPublishedSite] = useState(null) // real published site, once publish succeeds
  const [subdomain, setSubdomain] = useState('') // endereço escolhido (opcional): pato -> pato.vagalun.shop
  const [chatInput, setChatInput] = useState('')
  const promptRef = useRef(null)
  const msgsEndRef = useRef(null)

  useEffect(() => {
    msgsEndRef.current?.scrollIntoView({ block: 'end' })
  }, [msgs])

  function usePreset(key) {
    const text = key === 'custom' ? '' : PRESETS[key] || ''
    setPrompt(text)
    setPressedChip(key !== 'custom' ? key : null)
    focusPrompt(true)
  }

  function focusPrompt(doFlash) {
    promptRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    promptRef.current?.focus()
    if (doFlash) {
      setFlash(false)
      requestAnimationFrame(() => setFlash(true))
      setTimeout(() => setFlash(false), 900)
    }
  }

  function openStudio() { setStudioOpen(true); document.body.style.overflow = 'hidden' }
  function closeStudio() { setStudioOpen(false); document.body.style.overflow = ''; promptRef.current?.focus() }

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape' && studioOpen) closeStudio() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [studioOpen])

  // Chegando aqui vindo do card "Criar com IA" do dashboard (?prompt=...),
  // preenche e, com &autostart=1, já dispara a geração — sem duplicar a
  // lógica do builder em outro lugar.
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const incoming = params.get('prompt')
    if (!incoming) return
    setPrompt(incoming)
    if (params.get('autostart') === '1') {
      openStudio()
      setDraftId(null)
      setPublishedSite(null)
      setMsgs([])
      setPreviewUrl(null)
      run(incoming)
    } else {
      focusPrompt(true)
    }
    navigate('/', { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function run(text) {
    if (busy) return
    const isUpdate = !!draftId
    setBusy(true)
    setMsgs((m) => [...m, { kind: 'user', text }])
    if (!isUpdate) setMsgs((m) => [...m, { kind: 'ai', text: 'Got it! I\u2019ll build that now.' }])
    setMsgs((m) => [...m, { kind: 'typing', text: isUpdate ? 'Updating your site\u2026' : 'Building your site\u2026' }])

    try {
      const { data } = await axios.post('/api/generate', { prompt: text, siteId: draftId }, { timeout: 170000 })
      setDraftId(data.id)
      setMsgs((m) => m.filter((x) => x.kind !== 'typing'))
      setMsgs((m) => [...m, { kind: 'ai', text: data.updated ? 'Done! I updated the site.' : 'Done! Your site is ready.' }, { kind: 'ready', data }])
      setPreviewUrl(data.url + '?v=' + Date.now())
      setPublishedSite(null)
    } catch (err) {
      setMsgs((m) => m.filter((x) => x.kind !== 'typing'))
      const message = err.code === 'ECONNABORTED'
        ? 'The AI took too long to answer. Try a shorter description.'
        : (err.response?.data?.error || err.message)
      setMsgs((m) => [...m, { kind: 'err', text: message }])
    } finally {
      setBusy(false)
    }
  }

  function handleBuilderSubmit(e) {
    e.preventDefault()
    const text = prompt.trim()
    if (!text) { focusPrompt(true); return }
    openStudio()
    if (busy) return
    setDraftId(null)
    setPublishedSite(null)
    setMsgs([])
    setPreviewUrl(null)
    run(text)
  }

  function handleComposerSubmit(e) {
    e.preventDefault()
    const text = chatInput.trim()
    if (!text) return
    setChatInput('')
    run(text)
  }

  // Publicar de verdade: exige login (o site passa a contar no plano do
  // usuário e é publicado nos nós via Reed-Solomon/gateway, não fica só em
  // memória como o preview). Sem sessão, manda pro login e guarda a
  // intenção de voltar aqui.
  async function handlePublish() {
    if (!draftId) return
    if (!token) {
      navigate('/login', { state: { from: { pathname: '/' } } })
      return
    }
    setBusy(true)
    setMsgs((m) => [...m, { kind: 'typing', text: 'Publicando na rede\u2026' }])
    try {
      const { data } = await axios.post(
        '/api/generate/publish',
        { draftId, subdomain: subdomain.trim() || undefined },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      setMsgs((m) => m.filter((x) => x.kind !== 'typing'))
      setMsgs((m) => [...m, { kind: 'ai', text: 'Publicado! Seu site já está no ar na rede Vagalun.' }])
      setPublishedSite(data.site)
    } catch (err) {
      setMsgs((m) => m.filter((x) => x.kind !== 'typing'))
      setMsgs((m) => [...m, { kind: 'err', text: err.response?.data?.error || err.message }])
    } finally {
      setBusy(false)
    }
  }

  const displayLink = publishedSite ? publishedSite.url : (previewUrl ? window.location.origin + previewUrl.split('?')[0] : '')

  return (
    <>
      <style>{homeCss}</style>
      <div dangerouslySetInnerHTML={{ __html: homeSprite }} />

      <header className="topbar">
        <a className="brand" href="/app/" aria-label="Vagalun home">
          <span className="logo"><img src={`${import.meta.env.BASE_URL}logo.png`} alt="Vagalun logo" /></span>
          Vagalun
        </a>
        <nav className="nav" aria-label="Main">
          <a href="#" aria-current="page">Sites</a>
          <a href="#templates">Templates</a>
          <a href="/app/cdn">CDN</a>
          <a href="#">Domains</a>
          <a href="#">Analytics</a>
        </nav>
        <div className="top-right">
          <button className="lang" type="button" aria-label="Language: English">
            <svg className="i"><use href="#i-globe" /></svg><span>EN</span>
            <svg className="i" style={{ fontSize: 14 }}><use href="#i-chev" /></svg>
          </button>
          {token ? (
            <a className="btn btn-red" href="/app/dashboard"><svg className="i"><use href="#i-user" /></svg>Dashboard</a>
          ) : (
            <a className="btn btn-red" href="/app/login"><svg className="i"><use href="#i-user" /></svg>Sign in</a>
          )}
        </div>
      </header>

      <div className="shell">
        <aside className="side" aria-label="Dashboard">
          <a href="#" aria-current="page"><svg className="i"><use href="#i-home" /></svg>Home</a>
          <a href="/app/dashboard/sites"><svg className="i"><use href="#i-globe" /></svg>My Sites</a>
          <a href="#templates"><svg className="i"><use href="#i-grid" /></svg>Templates</a>
          <a href="/app/cdn"><svg className="i"><use href="#i-globe" /></svg>CDN</a>
          <a href="/app/dashboard/consumo"><svg className="i"><use href="#i-chart" /></svg>Analytics</a>
          <a href="/app/dashboard"><svg className="i"><use href="#i-user" /></svg>Account</a>

          <div className="side-card">
            <span className="logo"><img src={`${import.meta.env.BASE_URL}logo.png`} alt="Vagalun logo" /></span>
            <strong>Your site,<br />anywhere.</strong>
            <p>Fast. Secure. On Vagalun CDN.</p>
            <span className="go"><svg className="i"><use href="#i-arrow" /></svg></span>
          </div>
        </aside>

        <main className="main">
          <section className="hero" aria-labelledby="h1">
            <div className="hero-copy">
              <span className="badge"><svg className="i"><use href="#i-dot" /></svg>AI Website Builder</span>
              <h1 id="h1">Create your website without <em>limits.</em></h1>
              <p className="lead">No code. No setup. No servers.<br />Just describe your idea and our AI builds it for you — <b>free, fast and with no arbitrary bans.</b></p>

              <form className={`prompt${flash ? ' flash' : ''}`} id="builder" autoComplete="off" onSubmit={handleBuilderSubmit}>
                <div className="prompt-row">
                  <span className="spark"><svg className="i"><use href="#i-dot" /></svg></span>
                  <textarea
                    ref={promptRef}
                    id="prompt"
                    rows={2}
                    maxLength={4000}
                    aria-label="Describe your website"
                    placeholder="Build a site for a K-pop community with forums, voting, and live updates..."
                    value={prompt}
                    onChange={(e) => { setPrompt(e.target.value); setPressedChip(null) }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleBuilderSubmit(e) }
                    }}
                  />
                </div>
                <div className="prompt-foot">
                  <button className="btn btn-red" type="submit" id="generate">
                    <svg className="i"><use href="#i-dot" /></svg>Generate site<svg className="i"><use href="#i-arrow" /></svg>
                  </button>
                </div>
              </form>

              <div className="chips" role="group" aria-label="Ready-made prompts">
                {[
                  ['kpop', 'i-music', 'K-pop fan site'],
                  ['store', 'i-cart', 'Online store'],
                  ['portfolio', 'i-image', 'Portfolio'],
                  ['blog', 'i-pen', 'Blog'],
                  ['community', 'i-users', 'Community'],
                  ['custom', 'i-sliders', 'Custom'],
                ].map(([key, icon, label]) => (
                  <button key={key} type="button" className="chip" data-preset={key} aria-pressed={pressedChip === key} onClick={() => usePreset(key)}>
                    <svg className="i"><use href={`#${icon}`} /></svg>{label}
                  </button>
                ))}
              </div>

              <div className="perks">
                <span><svg className="i warm"><use href="#i-bolt" /></svg>Deploy in seconds</span>
                <span><svg className="i"><use href="#i-globe" /></svg>Free SSL</span>
                <span><svg className="i"><use href="#i-shield" /></svg>Powered by Vagalun CDN</span>
              </div>
            </div>

            <div className="hero-art">
              <img src={`${import.meta.env.BASE_URL}goost.png`} width="1200" height="896" alt="Preview of a community site generated by Vagalun, next to the Vagalun AI chat" fetchPriority="high" decoding="async" />
            </div>
          </section>

          <section className="why" aria-labelledby="why-h">
            <div className="why-head">
              <div className="kicker"><svg className="i"><use href="#i-dot" /></svg><span id="why-h">Why choose Vagalun?</span></div>
              <h2>Freedom to create.<br />Power to share.</h2>
              <p>We give you the tools to build, host and grow your ideas. Clear rules, no central gatekeeper. Just your content, your way.</p>
            </div>
            <div className="feat"><div className="ic"><svg className="i"><use href="#i-eye" /></svg></div><h3>No arbitrary bans</h3><p>Your content, your freedom. Clear and fair rules.</p></div>
            <div className="feat"><div className="ic"><svg className="i"><use href="#i-bolt" /></svg></div><h3>Lightning Fast</h3><p>Global CDN for the best performance.</p></div>
            <div className="feat"><div className="ic"><svg className="i"><use href="#i-shield" /></svg></div><h3>Secure &amp; Private</h3><p>SSL by default. Your data, your control.</p></div>
            <div className="feat"><div className="ic"><svg className="i"><use href="#i-code" /></svg></div><h3>No Code Needed</h3><p>Built with AI. No technical skills required.</p></div>
          </section>

          <section className="tpl-row" id="templates" aria-labelledby="tpl-h">
            <div className="tpl">
              <div className="tpl-head">
                <div>
                  <h2 id="tpl-h">Popular Templates</h2>
                  <p>Get started with a design or describe your own idea.</p>
                </div>
                <a href="#templates">View all templates <svg className="i"><use href="#i-arrow" /></svg></a>
              </div>
              <div className="tpl-grid">
                <button type="button" className="card t-kpop" onClick={() => usePreset('kpop')}><strong>K-pop<br />Community</strong><small>Fans. Voting. Gallery.</small><span className="go"><svg className="i"><use href="#i-arrow" /></svg></span></button>
                <button type="button" className="card t-blog plain" onClick={() => usePreset('blog')}><strong>Open Blog</strong><small>Write. Share. Be Free.</small><span className="go"><svg className="i"><use href="#i-arrow" /></svg></span></button>
                <button type="button" className="card t-live plain" onClick={() => usePreset('stream')}><strong>Streaming Channel</strong><small>Live. Chat. Grow.</small><span className="go"><svg className="i"><use href="#i-arrow" /></svg></span></button>
                <button type="button" className="card t-store plain" onClick={() => usePreset('store')}><strong>Online Store</strong><small>Sell without limits.</small><span className="go"><svg className="i"><use href="#i-arrow" /></svg></span></button>
                <button type="button" className="card t-port plain" onClick={() => usePreset('portfolio')}><strong>Portfolio</strong><small>Showcase your work.</small><span className="go"><svg className="i"><use href="#i-arrow" /></svg></span></button>
              </div>
            </div>
            <div className="cta">
              <span className="logo"><img src={`${import.meta.env.BASE_URL}logo.png`} alt="Vagalun logo" /></span>
              <h3>Ready to build<br />your dream site?</h3>
              <button type="button" className="btn" onClick={() => { window.scrollTo({ top: 0, behavior: 'smooth' }); promptRef.current?.focus() }}>Get started now <svg className="i"><use href="#i-arrow" /></svg></button>
            </div>
          </section>
        </main>
      </div>

      {studioOpen && (
        <div className="studio" id="studio" role="dialog" aria-modal="true" aria-label="Vagalun AI">
          <section className="chat">
            <div className="chat-head">
              <span className="ai-av"><svg className="i"><use href="#i-dot" /></svg></span>
              <strong>Vagalun AI</strong>
              <button type="button" className="icon-btn" onClick={closeStudio} aria-label="Close"><svg className="i"><use href="#i-x" /></svg></button>
            </div>
            <div className="msgs" aria-live="polite">
              {msgs.map((m, i) => {
                if (m.kind === 'typing') {
                  return <div key={i} className="msg ai typing"><span className="dots"><i></i><i></i><i></i></span><span>{m.text}</span></div>
                }
                if (m.kind === 'ready') {
                  return (
                    <div key={i} className="ready">
                      <span className="ok"><svg className="i"><use href="#i-check" /></svg></span>
                      <span className="txt">
                        <strong>Site ready!</strong>
                        <span className="u">{window.location.host}{m.data.url}</span>
                        <span className="f">{m.data.file}</span>
                      </span>
                      <a className="icon-btn" href={m.data.url} target="_blank" rel="noopener" aria-label="Open site"><svg className="i"><use href="#i-ext" /></svg></a>
                    </div>
                  )
                }
                return <div key={i} className={`msg ${m.kind}`}>{m.text}</div>
              })}
              <div ref={msgsEndRef} />
            </div>
            {draftId && !publishedSite && (
              <div style={{ padding: '0 14px 10px' }}>
                <input
                  type="text"
                  value={subdomain}
                  onChange={(e) => setSubdomain(e.target.value.toLowerCase())}
                  placeholder="Choose your address (e.g. pato → pato.vagalun.shop)"
                  maxLength={40}
                  style={{ width: '100%', marginBottom: 8, boxSizing: 'border-box' }}
                />
                <button type="button" className="btn btn-red" style={{ width: '100%' }} disabled={busy} onClick={handlePublish}>
                  {token ? 'Publish for real (uses your plan)' : 'Sign in to publish for real'}
                </button>
              </div>
            )}
            <p className="hint">After the first version you can ask for changes: &ldquo;make the header darker&rdquo;, &ldquo;add a contact form&rdquo;&hellip;</p>
            <form className="composer" onSubmit={handleComposerSubmit} autoComplete="off">
              <input
                type="text"
                maxLength={2000}
                placeholder="Ask me anything..."
                aria-label="Ask Vagalun AI"
                value={chatInput}
                disabled={busy}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button type="submit" disabled={busy} aria-label="Send"><svg className="i"><use href="#i-send" /></svg></button>
            </form>
          </section>
          <section className="preview" aria-label="Site preview">
            <div className="bar">
              <div className="url">{displayLink || 'Your site will appear here'}</div>
              {publishedSite && (
                <a className="icon-btn" href={publishedSite.url} target="_blank" rel="noopener" aria-label="Open in a new tab" title="Open in a new tab">
                  <svg className="i"><use href="#i-ext" /></svg>
                </a>
              )}
            </div>
            <div className="stage">
              {previewUrl
                ? <iframe title="Generated site preview" src={previewUrl} />
                : <div className="empty">{busy ? 'Building your site\u2026' : 'Your site will show up here.'}</div>}
            </div>
          </section>
        </div>
      )}
    </>
  )
}
