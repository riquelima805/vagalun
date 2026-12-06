'use strict';
/**
 * Carrega arquivos .env por CAMINHO ABSOLUTO, sem depender do cwd.
 *
 * Por que existe: pm2/systemd iniciam o processo de outra pasta, e os serviços
 * que não chamavam dotenv (signaling, gateway, epochJob) nunca liam o .env.
 *
 * Regras:
 *  - O que já está em process.env (pm2 `env`, systemd, shell) NÃO é sobrescrito.
 *  - Vários arquivos: o primeiro que define a variável vence.
 *  - ENV_FILE=/etc/vagalun/signaling.env (ou lista separada por ':') entra primeiro.
 *  - Só loga NOMES de arquivos e a quantidade de variáveis. Nunca valores.
 */
const fs = require('fs');
const path = require('path');

function parse(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
      if (m[2].startsWith('"')) v = v.replace(/\\n/g, '\n');
    } else {
      v = v.replace(/\s+#.*$/, '').trim(); // comentário no fim da linha
    }
    out[m[1]] = v;
  }
  return out;
}

function load(files = [], { quiet = false, tag = 'env' } = {}) {
  const list = [
    ...(process.env.ENV_FILE ? process.env.ENV_FILE.split(path.delimiter === ';' ? ';' : ':') : []),
    ...files,
  ].filter(Boolean);
  const loaded = [];
  for (const f of list) {
    let txt;
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const vars = parse(txt);
    let added = 0;
    for (const [k, v] of Object.entries(vars)) {
      if (process.env[k] === undefined) { process.env[k] = v; added++; }
    }
    loaded.push(`${f} (${added} novas de ${Object.keys(vars).length})`);
  }
  if (!quiet) {
    if (loaded.length) console.log(`[${tag}] .env carregado: ${loaded.join('; ')}`);
    else console.warn(`[${tag}] nenhum .env encontrado em: ${list.join(', ') || '(nenhum caminho)'} — usando só o ambiente do processo`);
  }
  return loaded;
}

/** Aborta o boot se faltar variável obrigatória, ou se ela estiver com valor de exemplo/curto. */
function requireVars(names, { minLen = 1, tag = 'env' } = {}) {
  const bad = [];
  for (const n of names) {
    const v = process.env[n];
    if (!v || v.length < minLen || /^(change|troque|xxx|secret-key-change)/i.test(v)) bad.push(n);
  }
  if (bad.length) {
    console.error(`[${tag}] variáveis obrigatórias ausentes ou inválidas: ${bad.join(', ')}. Abortando.`);
    process.exit(1);
  }
}

module.exports = { load, parse, requireVars };
