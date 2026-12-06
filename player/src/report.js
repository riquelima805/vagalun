// Botão "Denunciar" no menu de configurações do player.
// Auto-contido (sem imports) de propósito: o MESMO texto desta função é injetado nos bundles já gerados
// (sever/gateway/vendor/vagalun-player/*) pelo script de patch, então não use nada de fora daqui.
//
// O item é (re)colocado no fim do menu por um MutationObserver, porque o controls.js reconstrói o menu inteiro
// (innerHTML = '') a cada troca de velocidade/qualidade.

export function vglAttachReport(player) {
  const root = player.root;
  const REASONS = [
    ['csam', 'Envolve menores / abuso infantil'],
    ['nonconsensual', 'Sexual sem consentimento ou vazado'],
    ['violence', 'Violência explícita ou ameaça'],
    ['copyright', 'Violação de direitos autorais'],
    ['scam', 'Golpe, spam ou malware'],
    ['other', 'Outro']
  ];

  // fileId + de qual servidor ele veio (a denúncia volta pro MESMO gateway que serve o vídeo).
  function target() {
    const srcs = (player.options && Array.isArray(player.options.sources)) ? player.options.sources : [];
    for (const s of srcs) {
      if (!s) continue;
      if (s.type === 'p2p' && s.src) return { fileId: String(s.src), base: s.p2pManifestUrl || null };
      const m = /\/raw\/([^/?#]+)/.exec(String(s.src || ''));
      if (m) { let id = m[1]; try { id = decodeURIComponent(id); } catch (e) {} return { fileId: id, base: s.src }; }
    }
    return null;
  }
  function reportUrl(t) {
    try {
      if (player.options && player.options.reportUrl) return new URL(player.options.reportUrl, location.href).href;
      return new URL('/report', new URL(t.base || location.href, location.href)).href;
    } catch (e) { return '/report'; }
  }

  function close(panel) { if (panel && panel.parentNode) panel.parentNode.removeChild(panel); }

  function open() {
    const t = target();
    if (!t || root.querySelector('.vgl-report')) return;

    const panel = document.createElement('div');
    panel.className = 'vgl-report';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Denunciar vídeo');
    const card = document.createElement('div');
    card.className = 'vgl-report-card';

    const h = document.createElement('div');
    h.className = 'vgl-report-title';
    h.textContent = 'Denunciar este vídeo';
    card.appendChild(h);

    const list = document.createElement('div');
    list.className = 'vgl-report-reasons';
    let chosen = null;
    REASONS.forEach((r) => {
      const label = document.createElement('label');
      label.className = 'vgl-report-reason';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'vgl-report-reason';
      input.value = r[0];
      input.addEventListener('change', () => { chosen = r[0]; send.disabled = false; });
      const span = document.createElement('span');
      span.textContent = r[1];
      label.append(input, span);
      list.appendChild(label);
    });
    card.appendChild(list);

    const note = document.createElement('textarea');
    note.className = 'vgl-report-note';
    note.maxLength = 500;
    note.rows = 2;
    note.placeholder = 'Detalhes (opcional)';
    card.appendChild(note);

    const msg = document.createElement('div');
    msg.className = 'vgl-report-msg';
    msg.setAttribute('aria-live', 'polite');
    card.appendChild(msg);

    const actions = document.createElement('div');
    actions.className = 'vgl-report-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'vgl-report-btn';
    cancel.textContent = 'Cancelar';
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'vgl-report-btn vgl-report-send';
    send.textContent = 'Enviar denúncia';
    send.disabled = true;
    actions.append(cancel, send);
    card.appendChild(actions);
    panel.appendChild(card);

    // O root escuta teclas globais (espaço/k/m/f): digitar na caixa de texto não pode pausar nem mutar o vídeo.
    ['keydown', 'keyup', 'keypress', 'click', 'pointerdown', 'dblclick'].forEach((ev) => panel.addEventListener(ev, (e) => e.stopPropagation()));
    cancel.addEventListener('click', () => close(panel));

    send.addEventListener('click', async () => {
      if (!chosen) return;
      send.disabled = true;
      msg.textContent = 'Enviando…';
      try {
        const body = JSON.stringify({
          fileId: t.fileId,
          reason: chosen,
          note: note.value || '',
          page: location.href,
          at: Math.floor(player.video.currentTime || 0)
        });
        // text/plain = requisição CORS "simples" (sem preflight)
        const res = await fetch(reportUrl(t), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true });
        if (res.status === 429) throw new Error('Muitas denúncias em pouco tempo. Tente de novo mais tarde.');
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j.ok === false) throw new Error(j.error || 'Não foi possível enviar agora.');
        list.remove(); note.remove(); actions.remove();
        msg.className += ' vgl-report-ok';
        msg.textContent = 'Obrigado. Recebemos a denúncia e vamos analisar.';
        setTimeout(() => close(panel), 2800);
        if (player._emit) player._emit('report:sent', { fileId: t.fileId, reason: chosen });
      } catch (e) {
        msg.textContent = (e && e.message) || 'Não foi possível enviar agora.';
        send.disabled = false;
      }
    });

    root.appendChild(panel);
    const first = panel.querySelector('input');
    if (first) first.focus();
  }

  function ensureItem() {
    const menu = root.querySelector('.vgl-settings-menu');
    if (!menu || !target()) return;
    if (menu.querySelector('.vgl-report-item')) return;
    const sep = document.createElement('div');
    sep.className = 'vgl-settings-header vgl-report-item';
    sep.textContent = 'Ajuda';
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'vgl-settings-item vgl-report-item';
    item.textContent = '⚑ Denunciar vídeo';
    item.addEventListener('click', () => { menu.hidden = true; open(); });
    menu.append(sep, item);
  }

  const menu = root.querySelector('.vgl-settings-menu');
  if (!menu) return;
  ensureItem();
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => ensureItem()).observe(menu, { childList: true });
  }
}
