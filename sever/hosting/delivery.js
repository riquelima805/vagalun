// Cobrança de ENTREGA de vídeo: US$ 0,30 por 1.000 minutos entregues (por espectador).
//
// Quem mede é o gateway (bytes que saíram de verdade, ver sever/receipts/httpMeter.js) e o P2P assinado pelo
// player (sever/receipts/). Quem converte em minutos e debita é este módulo, porque só o hosting sabe a
// duração e o tamanho de cada vídeo:
//
//   minutos = bytes ÷ tamanho_do_arquivo × duração_em_segundos ÷ 60      (bitrate real do vídeo)
//   sem duração conhecida: bytes ÷ (bitrate de referência) — mesmo fallback do receipts/pricing.js
//
// Só vídeo (fileId presente em `videos`) é cobrado aqui; arquivo de site segue no tráfego do plano.
// Idempotente por (batchId, dono): o gateway pode repetir o lote após uma queda sem cobrar duas vezes.

const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

export function deliveryConfig(env = process.env) {
  const capRaw = num(env.DELIVERY_DAILY_CAP_USD, 25);
  return {
    // US$ por viewer-minuto. 0,30 / 1000 = 0,0003.
    usdPerMinute: num(env.USD_PER_VIEWER_MINUTE, 0.3 / 1000),
    refBytesPerMinute: (num(env.RECEIPT_REF_BITRATE_KBPS, 2500) * 1000) / 8 * 60,
    // Teto de gasto por dono por dia (UTC). 0 desliga. Protege o saldo de quem tem o vídeo martelado por terceiros.
    dailyCapUsd: capRaw > 0 ? capRaw : Infinity,
  };
}

export function minutesForBytes(video, bytes, cfg = deliveryConfig()) {
  const size = Number(video?.sizeBytes);
  const dur = Number(video?.durationSeconds);
  if (size > 0 && dur > 0) return (bytes / size) * (dur / 60);
  return bytes / cfg.refBytesPerMinute;
}

const BATCH_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const startOfUtcDayIso = (now) => new Date(Math.floor(now / 86_400_000) * 86_400_000).toISOString();
const round9 = (n) => Math.round(n * 1e9) / 1e9;

/**
 * @param {{store:any, batchId:string, items:{domain?:string, files?:Record<string,number>}[], now?:number, cfg?:object}} args
 * @returns {{results:{domain:string, requestedUsd:number, chargedUsd:number, minutes:number, reason?:string}[]}}
 * Lança Error com .status = 400 em entrada inválida.
 */
export function chargeDeliveryBatch({ store, batchId, items, now = Date.now(), cfg = deliveryConfig() }) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (typeof batchId !== 'string' || !BATCH_ID_RE.test(batchId)) throw bad('batchId inválido');
  if (!Array.isArray(items) || items.length > 500) throw bad('items inválido');

  // 1) quanto cada item (domínio) deve, por dono
  const rows = items.map((it) => {
    if (!it || typeof it.files !== 'object' || it.files === null) throw bad('item sem files');
    const row = { domain: String(it.domain || ''), perUser: new Map(), videos: [], minutes: 0, billable: false };
    for (const [fileId, bytes] of Object.entries(it.files)) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw bad(`bytes inválidos para ${fileId}`);
      const v = store.videos.get(fileId);
      if (!v || !v.userId || bytes === 0) continue;
      const minutes = minutesForBytes(v, bytes, cfg);
      row.billable = true;
      row.minutes += minutes;
      row.videos.push({ video: v, minutes });
      const cur = row.perUser.get(v.userId) || { usd: 0, minutes: 0 };
      cur.usd += minutes * cfg.usdPerMinute;
      cur.minutes += minutes;
      row.perUser.set(v.userId, cur);
    }
    return row;
  });

  // 2) total por dono → um débito por (lote, dono), com teto diário
  const perOwner = new Map();
  for (const r of rows) for (const [uid, c] of r.perUser) {
    const t = perOwner.get(uid) || { usd: 0, minutes: 0 };
    t.usd += c.usd; t.minutes += c.minutes; perOwner.set(uid, t);
  }
  const sinceIso = startOfUtcDayIso(now);
  const ratioOf = new Map();
  for (const [uid, t] of perOwner) {
    const out = store.tx(() => {
      const spent = store.debitedUsdSince(uid, 'deliv:', sinceIso);
      const remaining = Math.max(0, cfg.dailyCapUsd - spent);
      return store.debitUpToInTx(uid, round9(t.usd), `deliv:${batchId}:${uid}`, { maxUnits: remaining });
    })();
    const ratio = t.usd > 0 ? Math.min(1, out.chargedUsd / t.usd) : 0;
    ratioOf.set(uid, ratio);
    if (out.applied && ratio > 0) {
      // minutos entregues que o painel mostra: só os que foram de fato cobrados, e só na 1ª aplicação do lote
      for (const r of rows) for (const { video, minutes } of r.videos) {
        if (video.userId === uid) video.minutesDelivered = round9((video.minutesDelivered || 0) + minutes * ratio);
      }
    }
  }
  store.save();

  // 3) resposta por item: o que se devia × o que o dono realmente pagou
  return {
    results: rows.map((r) => {
      let requestedUsd = 0, chargedUsd = 0;
      for (const [uid, c] of r.perUser) { requestedUsd += c.usd; chargedUsd += c.usd * (ratioOf.get(uid) || 0); }
      const out = { domain: r.domain, requestedUsd: round9(requestedUsd), chargedUsd: round9(chargedUsd), minutes: round9(r.minutes) };
      if (!r.billable) out.reason = 'not-billable';
      else if (chargedUsd < requestedUsd) out.reason = 'partial';
      return out;
    }),
  };
}
