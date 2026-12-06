// Sistema de anúncios do player.
//
// Regra de ouro (o pedido explícito): NUNCA cobrir o vídeo com pop-up.
//  - Pre-roll/mid-roll: um anúncio em vídeo de verdade, tela cheia do player,
//    igual qualquer plataforma grande — mas com botão de pular e sem travar
//    o carregamento do conteúdo principal (ele já vem pronto por trás).
//  - Overlay: um banner PEQUENO, ancorado embaixo, que nunca fica sobre os
//    controles nem sobre o centro do vídeo, com botão de fechar sempre visível,
//    e que some sozinho depois de alguns segundos.
//
// Contabilização: toda impressão/clique é registrada via sendBeacon (não
// bloqueia navegação, sobrevive a troca de página) com fallback pra fetch
// keepalive. Além disso emite eventos locais (`onEvent('ad:*', ...)`) pra
// quem incorporou o player plugar GA4/Ad Manager/o que quiser. Suporta tags
// VAST (Google Ad Manager, qualquer ad server compatível com IAB VAST 2/3/4,
// só lineares) como alternativa a configurar o anúncio manualmente.

function track(url) {
  if (!url) return;
  const final = url.replace(/\[CACHEBUSTER\]/g, String(Date.now())).replace(/\[TIMESTAMP\]/g, new Date().toISOString());
  // Pixel de VAST é GET. O <img> funciona cross-origin sem CORS e todo ad server conta; sendBeacon manda POST,
  // que vários trackers recusam (impressão "some" do relatório do anunciante).
  try {
    const img = new Image();
    img.referrerPolicy = 'no-referrer-when-downgrade';
    img.src = final;
    return;
  } catch {}
  try {
    fetch(final, { method: 'GET', mode: 'no-cors', keepalive: true });
  } catch {}
}

function trackAll(urls) {
  (Array.isArray(urls) ? urls : urls ? [urls] : []).forEach(track);
}

async function fetchVast(url, depth = 0, acc = null) {
  if (depth > 5) throw new Error('cadeia de VAST Wrapper longa demais');
  acc = acc || { impression: [], click: [], events: {} };

  // Timeout: ad server lento não pode segurar o conteúdo principal parado atrás do pre-roll.
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
  let xmlText;
  try {
    const res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res.ok) throw new Error('VAST HTTP ' + res.status);
    xmlText = await res.text();
  } catch (e) {
    // Falha de rede aqui costuma ser CORS: o ad server precisa responder Access-Control-Allow-Origin (com
    // credenciais, o origin exato). Sem isso o navegador esconde a resposta e dá "Failed to fetch".
    throw new Error(e && e.name === 'AbortError' ? 'VAST: tempo esgotado' : 'VAST não carregou (' + ((e && e.message) || 'rede/CORS') + ')');
  } finally {
    if (timer) clearTimeout(timer);
  }

  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('VAST inválido (XML malformado)');
  const txt = (el) => (el && el.textContent ? el.textContent.trim() : '');

  // Rastreio de CADA nível da cadeia (Wrapper também conta impressão/clique/eventos pro anunciante).
  doc.querySelectorAll('Impression').forEach((el) => { const u = txt(el); if (u) acc.impression.push(u); });
  doc.querySelectorAll('ClickTracking').forEach((el) => { const u = txt(el); if (u) acc.click.push(u); });
  doc.querySelectorAll('TrackingEvents > Tracking').forEach((el) => {
    const ev = el.getAttribute('event');
    const u = txt(el);
    if (ev && u) (acc.events[ev] = acc.events[ev] || []).push(u);
  });

  const wrapperUri = txt(doc.querySelector('Wrapper > VASTAdTagURI')) || txt(doc.querySelector('VASTAdTagURI'));
  if (wrapperUri) return fetchVast(wrapperUri, depth + 1, acc);

  const linear = doc.querySelector('Linear');
  if (!linear) {
    throw new Error(doc.querySelector('Ad')
      ? 'VAST sem creative Linear (só anúncios lineares são suportados)'
      : 'VAST vazio (o ad server não tem anúncio pra entregar agora)');
  }

  // Só vídeo que ESTE navegador toca (descarta VPAID/JS e HLS onde não há suporte); prefere mp4 perto de 854px.
  const probe = document.createElement('video');
  const files = [...doc.querySelectorAll('MediaFile')]
    .map((el) => ({
      url: txt(el),
      type: (el.getAttribute('type') || '').toLowerCase(),
      width: parseInt(el.getAttribute('width'), 10) || 0,
      api: el.getAttribute('apiFramework') || ''
    }))
    .filter((m) => m.url && !m.api && !/javascript|flash/.test(m.type) && (m.type.startsWith('video/') || m.type.includes('mpegurl') || /\.(mp4|webm|m3u8)(\?|$)/i.test(m.url)))
    .filter((m) => !m.type || probe.canPlayType(m.type) !== '');
  if (!files.length) throw new Error('VAST sem MediaFile utilizável');
  files.sort((a, b) => (b.type.includes('mp4') - a.type.includes('mp4')) || (Math.abs(a.width - 854) - Math.abs(b.width - 854)));
  const best = files[0];

  const duration = txt(linear.querySelector('Duration'));
  const toSec = (hms) => {
    const m = /^(\d+):(\d\d):(\d\d)(?:\.\d+)?$/.exec(hms || '');
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null;
  };
  const skipOffset = linear.getAttribute('skipoffset');
  let skipAfter = 5;
  if (skipOffset) {
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(skipOffset.trim());
    const abs = toSec(skipOffset.trim());
    const total = toSec(duration);
    if (abs !== null) skipAfter = abs;
    else if (pct && total) skipAfter = Math.round(total * parseFloat(pct[1]) / 100);
  }

  const ct = txt(doc.querySelector('ClickThrough'));
  return {
    videoUrl: best.url,
    clickUrl: ct || undefined,
    skipAfter,
    tracking: {
      impression: acc.impression,
      click: acc.click,
      start: acc.events.start,
      complete: acc.events.complete,
      firstQuartile: acc.events.firstQuartile,
      midpoint: acc.events.midpoint,
      thirdQuartile: acc.events.thirdQuartile,
      skip: acc.events.skip
    }
  };
}

export class AdManager {
  constructor({ root, onEvent }) {
    this.root = root; // container do player (pra montar overlay/creative de ad)
    this.onEvent = onEvent || (() => {});
    this.midrollsFired = new Set();
    this._overlayTimer = null;
  }

  emit(name, data) {
    this.onEvent(name, data);
  }

  /**
   * Toca um "ad break" (pre-roll ou mid-roll) em vídeo, ocupando o player
   * inteiro, e retorna uma Promise que resolve quando o anúncio termina ou é
   * pulado — o chamador então retoma o conteúdo principal.
   */
  playVideoAd(adConfig) {
    return new Promise((resolve) => {
      if (!adConfig || !adConfig.videoUrl) { resolve(); return; }

      const overlay = document.createElement('div');
      overlay.className = 'vgl-ad-break';

      const adVideo = document.createElement('video');
      adVideo.className = 'vgl-ad-video';
      adVideo.src = adConfig.videoUrl;
      adVideo.autoplay = true;
      adVideo.playsInline = true;
      adVideo.muted = false;
      // Navegador bloqueia autoplay COM som sem gesto do usuário (o pre-roll dispara ao carregar a página):
      // sem isso o <video> do anúncio ficava parado numa tela preta. Tenta com som e cai pra mudo.
      adVideo.addEventListener('loadeddata', () => {
        const pr = adVideo.play();
        if (pr && pr.catch) pr.catch(() => { adVideo.muted = true; adVideo.play().catch(() => {}); });
      }, { once: true });
      // Anúncio que não começa em 10s não pode segurar o conteúdo: segue como se tivesse falhado.
      const stallTimer = setTimeout(() => {
        if (adVideo.readyState < 3 && adVideo.currentTime === 0) adVideo.dispatchEvent(new Event('error'));
      }, 10000);

      const badge = document.createElement('div');
      badge.className = 'vgl-ad-badge';
      badge.textContent = 'Anúncio';

      const skipBtn = document.createElement('button');
      skipBtn.className = 'vgl-ad-skip';
      skipBtn.type = 'button';
      skipBtn.disabled = true;
      const skipAfter = adConfig.skipAfter ?? 5;
      skipBtn.textContent = skipAfter > 0 ? `Pular em ${skipAfter}s` : 'Pular anúncio';

      overlay.append(adVideo, badge, skipBtn);
      this.root.appendChild(overlay);

      let finished = false;
      let quartilesFired = { first: false, mid: false, third: false };

      const cleanup = (skipped) => {
        if (finished) return;
        finished = true;
        clearInterval(countdown);
        clearTimeout(stallTimer);
        if (skipped) trackAll(adConfig.tracking?.skip);
        else trackAll(adConfig.tracking?.complete);
        overlay.remove();
        resolve();
      };

      const openClick = () => {
        if (!adConfig.clickUrl) return;
        trackAll(adConfig.tracking?.click);
        this.emit('ad:click', { videoUrl: adConfig.videoUrl, clickUrl: adConfig.clickUrl });
        window.open(adConfig.clickUrl, '_blank', 'noopener');
      };
      adVideo.addEventListener('click', openClick);

      adVideo.addEventListener('timeupdate', () => {
        if (!adVideo.duration) return;
        const pct = adVideo.currentTime / adVideo.duration;
        if (pct >= 0.25 && !quartilesFired.first) { quartilesFired.first = true; trackAll(adConfig.tracking?.firstQuartile); }
        if (pct >= 0.5 && !quartilesFired.mid) { quartilesFired.mid = true; trackAll(adConfig.tracking?.midpoint); }
        if (pct >= 0.75 && !quartilesFired.third) { quartilesFired.third = true; trackAll(adConfig.tracking?.thirdQuartile); }
      });

      adVideo.addEventListener('ended', () => cleanup(false));
      adVideo.addEventListener('error', () => cleanup(true)); // não trava: se o ad falhar, segue pro conteúdo

      let remaining = skipAfter;
      const countdown = setInterval(() => {
        remaining -= 1;
        if (remaining > 0) {
          skipBtn.textContent = `Pular em ${remaining}s`;
        } else {
          skipBtn.disabled = false;
          skipBtn.textContent = 'Pular anúncio ▸';
          clearInterval(countdown);
        }
      }, 1000);
      if (skipAfter <= 0) { skipBtn.disabled = false; skipBtn.textContent = 'Pular anúncio ▸'; clearInterval(countdown); }

      skipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!skipBtn.disabled) cleanup(true);
      });

      adVideo.addEventListener('playing', () => {
        trackAll(adConfig.tracking?.impression);
        trackAll(adConfig.tracking?.start);
        this.emit('ad:impression', { videoUrl: adConfig.videoUrl });
      }, { once: true });
    });
  }

  async playFromVast(vastUrl) {
    try {
      const config = await fetchVast(vastUrl);
      await this.playVideoAd(config);
    } catch (e) {
      this.emit('ad:error', { reason: e.message });
      try { console.warn('[VagalunPlayer] anúncio VAST não exibido:', e.message); } catch {}
      // falhou o VAST -> não trava nada, conteúdo segue normalmente.
    }
  }

  /**
   * Banner pequeno e não-bloqueante, ancorado no canto — nunca cobre o vídeo
   * inteiro nem a barra de controles. Some sozinho depois de `showFor`.
   */
  showOverlay(adConfig) {
    if (!adConfig || (!adConfig.imageUrl && !adConfig.html)) return;
    this.hideOverlay();

    const box = document.createElement('div');
    box.className = 'vgl-ad-overlay';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'vgl-ad-overlay-close';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Fechar anúncio');
    closeBtn.textContent = '✕';

    const content = document.createElement('a');
    content.className = 'vgl-ad-overlay-content';
    content.href = adConfig.clickUrl || '#';
    content.target = '_blank';
    content.rel = 'noopener';
    if (adConfig.imageUrl) {
      const img = document.createElement('img');
      img.src = adConfig.imageUrl;
      img.alt = adConfig.alt || 'Anúncio';
      content.appendChild(img);
    } else if (adConfig.html) {
      content.innerHTML = adConfig.html;
    }
    const label = document.createElement('span');
    label.className = 'vgl-ad-overlay-label';
    label.textContent = 'Publicidade';
    content.appendChild(label);

    content.addEventListener('click', (e) => {
      if (!adConfig.clickUrl) { e.preventDefault(); return; }
      trackAll(adConfig.tracking?.click);
      this.emit('ad:click', { overlay: true, clickUrl: adConfig.clickUrl });
    });

    closeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.hideOverlay();
    });

    box.append(content, closeBtn);
    this.root.appendChild(box);
    this._overlayEl = box;

    trackAll(adConfig.tracking?.impression);
    this.emit('ad:impression', { overlay: true });

    const showFor = adConfig.showFor ?? 8;
    if (showFor > 0) {
      this._overlayTimer = setTimeout(() => this.hideOverlay(), showFor * 1000);
      box.addEventListener('mouseenter', () => clearTimeout(this._overlayTimer));
      box.addEventListener('mouseleave', () => {
        this._overlayTimer = setTimeout(() => this.hideOverlay(), showFor * 1000);
      });
    }
  }

  hideOverlay() {
    clearTimeout(this._overlayTimer);
    if (this._overlayEl) {
      this._overlayEl.remove();
      this._overlayEl = null;
    }
  }

  destroy() {
    this.hideOverlay();
  }
}
