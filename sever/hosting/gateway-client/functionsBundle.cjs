'use strict';
// Empacota um projeto Vagalun Functions (vagalun.toml + fn/ + site/) e fala com o gateway.
const fs = require('fs');
const path = require('path');

const MAX_BUNDLE = 512 * 1024, MAX_FILES = 100, FN_EXT = new Set(['.lua', '.sql', '.json', '.txt']);

// Parser TOML mínimo: [secoes], chave = 'texto' | "texto" | numero | true/false. Suficiente p/ vagalun.toml.
function parseToml(text) {
  const out = {}; let cur = out;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line[0] === '#') continue;
    let m = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (m) {   // [egress.mp] vira out.egress.mp (aninhado); antes virava a chave plana 'egress.mp' e o gateway não via a seção
      cur = out;
      for (const k of m[1].split('.')) {
        if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error('vagalun.toml: seção inválida: ' + line);
        cur = (cur[k] && typeof cur[k] === 'object') ? cur[k] : (cur[k] = {});
      }
      continue;
    }
    m = line.match(/^(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!m) throw new Error('vagalun.toml inválido: ' + line);
    let v = m[4].trim();
    if (/^'.*'$|^".*"$/.test(v)) v = v.slice(1, -1);
    else if (/^-?[\d_]+$/.test(v)) v = Number(v.replace(/_/g, ''));
    else if (v === 'true' || v === 'false') v = v === 'true';
    else throw new Error('vagalun.toml: valor não suportado: ' + line);
    cur[m[1] || m[2] || m[3]] = v;
  }
  return out;
}

function walk(root, rel, out) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(root, r, out); else out.push(r);
  }
}

// Lê <dir>/vagalun.toml e <dir>/fn/**. Com withStatic, inclui também a pasta estática (só p/ sites pequenos, modo lab).
function packFunctions(dir, { withStatic = false } = {}) {
  try {
    const manifest = parseToml(fs.readFileSync(path.join(dir, 'vagalun.toml'), 'utf8'));
    manifest.entry = manifest.entry || 'fn/main.lua';
    const files = {}; let total = 0;
    const list = []; if (fs.existsSync(path.join(dir, 'fn'))) walk(dir, 'fn', list);
    for (const f of list) {
      if (!FN_EXT.has(path.extname(f).toLowerCase())) continue;
      const buf = fs.readFileSync(path.join(dir, f)); total += buf.length;
      files[f] = buf.toString('base64');
    }
    if (!files[manifest.entry]) return { ok: false, error: `Arquivo de entrada ${manifest.entry} não encontrado em fn/` };
    if (Object.keys(files).length > MAX_FILES || total > MAX_BUNDLE) return { ok: false, error: `Pacote de funções grande demais (máx ${MAX_FILES} arquivos e ${MAX_BUNDLE / 1024} KB)` };
    let staticFiles;
    const sroot = path.join(dir, (manifest.static && manifest.static.root) || 'site');
    if (withStatic && fs.existsSync(sroot)) {
      const sl = []; walk(sroot, '', sl); staticFiles = {}; let st = 0;
      for (const f of sl) { const b = fs.readFileSync(path.join(sroot, f)); st += b.length; staticFiles['/' + f] = b.toString('base64'); }
      if (st > MAX_BUNDLE) return { ok: false, error: 'Site estático grande demais para o modo --with-static (máx 512 KB)' };
    }
    return { ok: true, manifest, files, static: staticFiles };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Depois de empacotar: tira fn/ e vagalun.toml da pasta (nunca devem ir como estático público) e usa site/ como raiz.
function prepareStaticRoot(dir, manifest) {
  const root = path.join(dir, (manifest.static && manifest.static.root) || 'site');
  fs.rmSync(path.join(dir, 'fn'), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'vagalun.toml'), { force: true });
  if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
    const tmp = dir + '.__static';
    fs.renameSync(root, tmp);
    for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
    for (const n of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, n), path.join(dir, n));
    fs.rmdirSync(tmp);
  }
}

async function postAdmin(gatewayUrl, token, p, body) {
  const r = await fetch(gatewayUrl.replace(/\/$/, '') + p, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': token || '' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

module.exports = { parseToml, packFunctions, prepareStaticRoot, postAdmin };
