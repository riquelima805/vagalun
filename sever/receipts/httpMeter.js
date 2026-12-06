'use strict';

/**
 * Medidor de entrega HTTP do gateway. Conta os bytes de mídia que o gateway REALMENTE escreveu na resposta
 * (serveFile) — não depende de nada que o navegador diga, ao contrário do recibo P2P.
 *
 * Fluxo: record(fileId, bytes) acumula em memória → save() persiste → settleOnce() fecha um lote com id estável,
 * manda ao hosting (POST /internal/delivery-charge) e só apaga o lote se o hosting respondeu. Se cair no meio,
 * a repetição usa o MESMO batchId e o hosting não cobra duas vezes (idempotente por ref).
 *
 * Aqui não há crédito de nó: o gateway é quem entregou (reconstrói dos shards), então a receita fica com a plataforma.
 * O crédito dos nós vem só dos recibos P2P (service.js).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { usdForBytes } = require('./pricing');
const { writeJsonAtomic, readJson } = require('./deliveryLedger');

const MAX_FILES_PER_BATCH = 400; // o hosting aceita até 500 itens por lote

function createHttpMeter({ hosting = null, domainOfFile = () => null,
  dir = process.env.RECEIPTS_DIR || path.join(__dirname, '..', 'data', 'receipts'), now = () => Date.now(), log = () => {} } = {}) {
  const file = path.join(dir, 'http-meter.json');
  const state = readJson(file, { pending: {}, batch: null, seq: 0 });
  state.pending ||= {}; state.seq ||= 0;
  let dirty = false;

  const save = () => { if (!dirty) return; fs.mkdirSync(dir, { recursive: true }); writeJsonAtomic(file, state); dirty = false; };

  return {
    /** Chamado a cada resposta de mídia servida. Barato: só soma em memória. */
    record(fileId, bytes) {
      if (!fileId || !Number.isSafeInteger(bytes) || bytes <= 0) return;
      state.pending[fileId] = (state.pending[fileId] || 0) + bytes;
      dirty = true;
    },
    save,
    pendingBytes: () => Object.values(state.pending).reduce((a, b) => a + b, 0) + (state.batch ? Object.values(state.batch.files).reduce((a, b) => a + b, 0) : 0),

    async settleOnce() {
      if (!hosting) return { skipped: 'sem HOSTING_URL/HOSTING_INTERNAL_TOKEN' };
      if (!state.batch) {
        const ids = Object.keys(state.pending).slice(0, MAX_FILES_PER_BATCH);
        if (!ids.length) return { settled: 0 };
        const files = {};
        for (const id of ids) { files[id] = state.pending[id]; delete state.pending[id]; }
        // persistir o lote ANTES de chamar o hosting é o que torna a retentativa idempotente
        state.batch = { id: `h${now().toString(36)}-${state.seq++}-${crypto.randomBytes(3).toString('hex')}`, files };
        dirty = true; save();
      }
      const { id, files } = state.batch;
      const byDomain = new Map();
      for (const [fileId, bytes] of Object.entries(files)) {
        const d = domainOfFile(fileId) || '';
        const it = byDomain.get(d) || { domain: d, bytes: 0, files: {} };
        it.bytes += bytes; it.files[fileId] = bytes; byDomain.set(d, it);
      }
      const items = [...byDomain.values()].map((it) => ({ ...it, usd: usdForBytes(it.bytes) }));
      let resp;
      try {
        resp = await hosting.charge(id, items);
      } catch (e) {
        // 400 = lote que o hosting nunca vai aceitar: descarta em vez de travar o medidor pra sempre.
        // Qualquer outro erro (queda, 401 de token errado, 5xx) mantém o lote e repete com o mesmo id.
        if (e && e.status === 400) { log(`[http-meter] lote ${id} recusado pelo hosting (400): descartado`); state.batch = null; dirty = true; save(); return { dropped: id }; }
        throw e;
      }
      state.batch = null; dirty = true; save();
      const chargedUsd = (resp.results || []).reduce((a, r) => a + (Number(r.chargedUsd) || 0), 0);
      return { settled: Object.keys(files).length, chargedUsd };
    },
  };
}

module.exports = { createHttpMeter };
