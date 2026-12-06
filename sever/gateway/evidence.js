'use strict';

/**
 * Pacote de evidências (SÓ metadados) de um arquivo denunciado/bloqueado, pra entregar às autoridades.
 *
 *  - NÃO copia o vídeo/imagem. O arquivo fica onde está (bloqueado, 451 pro público) e a preservação do
 *    conteúdo em si é feita por quem tem esse dever legal, seguindo orientação do advogado/autoridade.
 *  - Reúne: identificação do arquivo (fileId, SHA-256 se já calculado, tamanho, tipo, datas), quais sites/domínios
 *    o referenciam e a chave pública do dono de cada um, denúncias recebidas (IP só como hash com sal),
 *    resultado da análise automática e o histórico de bloqueio.
 *  - Quem POSTOU (conta, e-mail, IP e horário de cada envio) mora no banco do hosting: rode
 *    `node sever/hosting/scripts/evidence-account.js <fileId|domínio>` e junte ao pacote.
 *  - Arquivos 0600 em data/evidence/. Acesso só via /admin/evidence/:fileId (token de admin).
 */

const fs = require('fs');
const path = require('path');
const registry = require('./registry');
const reports = require('./reports');

const DIR = process.env.GATEWAY_EVIDENCE_DIR || path.join(__dirname, 'data', 'evidence');
const SECRET_KEYS = new Set(['fileKeyB64', 'fileKey', 'key']);

function sitesReferencing(fileId) {
  const out = [];
  for (const domain of registry.listSites()) {
    const site = registry.getSiteFull(domain);
    if (!site) continue;
    const routes = Array.isArray(site.routesRaw) ? site.routesRaw : [];
    const hit = routes.filter((r) => r && r.fileId === fileId).map((r) => ({ path: r.path, contentType: r.contentType || null }));
    if (hit.length) out.push({ domain, ownerPubkeyB58: site.ownerPubkeyB58 || null, version: site.version ?? null, updatedAt: site.updatedAt || null, routes: hit });
  }
  return out;
}

function build(fileId, extra = {}) {
  const meta = registry.getFile(fileId);
  const scan = reports.scanState(fileId);
  const rows = reports.reportsFor(fileId);
  const db = reports._db();
  let fileInfo = null;
  if (meta) {
    fileInfo = {};
    for (const [k, v] of Object.entries(meta)) {
      if (SECRET_KEYS.has(k) || k === 'blocks' || k === 'edgeReplicas') continue;
      fileInfo[k] = v;
    }
    fileInfo.blockCount = Array.isArray(meta.blocks) ? meta.blocks.length : null;
  }
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    fileId,
    mediaIncluded: false,
    note: 'Pacote só de metadados. O conteúdo não foi copiado nem visualizado por este sistema além da análise automática.',
    file: fileInfo,
    sha256: (scan && scan.sha256) || (db.denied[fileId] && db.denied[fileId].sha256) || null,
    registeredInGateway: !!meta,
    sites: sitesReferencing(fileId),
    block: db.blocked[fileId] || null,
    denylist: db.denied[fileId] || null,
    scan: scan ? { attempts: scan.attempts, lastTs: scan.lastTs ? new Date(scan.lastTs).toISOString() : null, result: scan.result || null, error: scan.error || null } : null,
    reports: rows.map((r) => ({ id: r.id, at: new Date(r.ts).toISOString(), reason: r.reason, note: r.note, page: r.page, videoSecond: r.at, host: r.host, reporterIpHash: r.ipHash, status: r.status, ai: r.ai })),
    ...extra,
  };
}

function write(fileId, extra) {
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const pkg = build(fileId, extra);
    const safe = String(fileId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    const file = path.join(DIR, `${safe}.${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2), { mode: 0o600 });
    return file;
  } catch (e) { console.warn('[evidence] não consegui gravar:', e.message); return null; }
}

function list(fileId) {
  try {
    const safe = String(fileId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    return fs.readdirSync(DIR).filter((f) => f.startsWith(`${safe}.`)).sort();
  } catch { return []; }
}

module.exports = { build, write, list };
