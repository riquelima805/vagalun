#!/usr/bin/env node
'use strict';
/**
 * vtest — CLI de teste rápido do Vagalun. Sem dependências (só Node 18+).
 *
 *   node sever/tools/vtest.cjs            # = all
 *   node sever/tools/vtest.cjs secrets    # procura segredos/dados pessoais antes de publicar
 *   node sever/tools/vtest.cjs syntax     # node --check em todo .js/.cjs/.mjs
 *   node sever/tools/vtest.cjs env        # confere os .env (campos críticos vazios)
 *   node sever/tools/vtest.cjs gateway    # testes do gateway + recibos
 *   node sever/tools/vtest.cjs hosting    # node --test do hosting (precisa de npm i lá)
 *   node sever/tools/vtest.cjs all --fast # pula gateway/hosting
 *   VTEST_FN_PROJECT=/caminho/shopmall-lite node sever/tools/vtest.cjs gateway   # inclui functions.sign.test.js
 *
 * Saída: ok / AVISO / FALHA por item. Código de saída 1 se houver FALHA (serve em CI e pre-commit).
 * Nunca imprime valor de segredo, só arquivo, linha e tipo.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');           // .../vagalun
const SEVER = path.join(ROOT, 'sever');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'vendor', '.gradle']);
let fails = 0, warns = 0;
const ok = (m) => console.log(`  \x1b[32mok\x1b[0m     ${m}`);
const warn = (m) => { warns++; console.log(`  \x1b[33mAVISO\x1b[0m  ${m}`); };
const fail = (m) => { fails++; console.log(`  \x1b[31mFALHA\x1b[0m  ${m}`); };
const title = (t) => console.log(`\n== ${t}`);

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* walk(path.join(dir, e.name)); }
    else yield path.join(dir, e.name);
  }
}
const rel = (f) => path.relative(ROOT, f);

/* ---------- secrets ---------- */
const BAD_FILES = [
  [/(^|\/)node-wallet\.json(\.corrupt)?$/, 'carteira do nó'],
  [/(^|\/)node-config\.json(\.corrupt)?$/, 'config do nó (turnSecret/mediaSecret)'],
  [/(^|\/)gateway-data\.json$/, 'registro do gateway (fileKeyB64 decifra arquivos)'],
  [/(^|\/)points-ledger\.json$/, 'carteiras e pontos de usuários'],
  [/(^|\/)hosting\/data\/db\.json$/, 'banco antigo do hosting (e-mail, hash de senha)'],
  [/(^|\/)site-keys\.json$/, 'chaves de site'],
  [/(^|\/)functions-(secrets|gateway-key)\.json$/, 'segredos de funções'],
  [/(^|\/)admin\.json$/, 'keypair admin'],
  [/\.(keystore|jks|sqlite|sqlite-wal|sqlite-shm)$/, 'keystore/banco'],
  [/\.log$/, 'log (pode vazar caminhos/usuário)'],
];
const CONTENT = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'chave privada PEM'],
  [/AKIA[0-9A-Z]{16}/, 'access key AWS'],
  [/\bsk_(live|test)_[A-Za-z0-9]{16,}/, 'chave Stripe'],
  [/\bghp_[A-Za-z0-9]{30,}/, 'token GitHub'],
  [/\bgsk_[A-Za-z0-9]{20,}/, 'chave Groq'],
  [/"(secretKey|turnSecret|mediaSecret|fileKeyB64)"\s*:\s*"[A-Za-z0-9+/_=-]{20,}"/, 'segredo em JSON'],
  [/\b[1-9A-HJ-NP-Za-km-z]{86,90}\b/, 'possível chave privada Solana (base58 longa)'],
];
const EXAMPLE = /EXAMPLE|exemplo|example|test/i;

function secrets() {
  title('secrets');
  const gi = path.join(ROOT, '.gitignore');
  if (!fs.existsSync(gi)) fail(`.gitignore ausente${fs.existsSync(path.join(ROOT, 'gitignore')) ? " (existe 'gitignore' SEM o ponto — não vale nada)" : ''}`);
  else ok('.gitignore presente');
  let n = 0;
  for (const f of walk(ROOT)) {
    const r = rel(f).split(path.sep).join('/');
    for (const [re, why] of BAD_FILES) if (re.test(r)) { fail(`${r} — ${why}`); n++; }
    const st = fs.statSync(f);
    if (st.size > 2_000_000 || /\.(png|jpg|jpeg|gif|webp|apk|zip|ico|woff2?)$/i.test(f) || /package-lock\.json$/.test(f)) continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((ln, i) => {
      if (ln.length > 4000) return;
      for (const [re, why] of CONTENT) {
        if (re.test(ln) && !EXAMPLE.test(ln) && !/(vagalun-player|\.min\.)/.test(r)) { fail(`${r}:${i + 1} — ${why}`); n++; break; }
      }
    });
  }
  if (!n) ok('nenhum arquivo ou padrão de segredo encontrado');
}

/* ---------- syntax ---------- */
function syntax() {
  title('syntax (node --check)');
  let n = 0, bad = 0;
  for (const f of walk(ROOT)) {
    if (!/\.(js|cjs|mjs)$/.test(f) || /vagalun-player|\.min\./.test(f)) continue;
    n++;
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) { bad++; fail(`${rel(f)}\n         ${(r.stderr || '').split('\n').slice(0, 3).join('\n         ')}`); }
  }
  if (!bad) ok(`${n} arquivos sem erro de sintaxe`);
}

/* ---------- env ---------- */
const CRITICAL = {
  'gateway.env': ['GATEWAY_ADMIN_TOKEN', 'HOSTING_INTERNAL_TOKEN', 'FUNCTIONS_SECRET_KEY'],
  'hosting.env': ['JWT_SECRET', 'GATEWAY_ADMIN_TOKEN', 'HOSTING_INTERNAL_TOKEN', 'PUBLISHER_MASTER_SEED', 'SOLANA_TREASURY_WALLET'],
  'signaling.env': ['SIGNALING_ADMIN_TOKEN', 'LIVE_PUSH_SECRET'],
};
function env() {
  title('env (valores críticos vazios = não pronto pra produção)');
  const parent = path.resolve(ROOT, '..');
  for (const [name, keys] of Object.entries(CRITICAL)) {
    const f = [path.join(parent, name), path.join(ROOT, name)].find(fs.existsSync);
    if (!f) { warn(`${name} não encontrado`); continue; }
    const map = {};
    for (const ln of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = ln.match(/^\s*([A-Z0-9_]+)\s*=(.*)$/); if (m) map[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
    }
    const empty = keys.filter((k) => !map[k]);
    empty.length ? warn(`${name}: vazio -> ${empty.join(', ')}`) : ok(`${name}: críticos preenchidos`);
  }
  console.log('         (gateway sem GATEWAY_ADMIN_TOKEN deixa /admin aberto e o scanner NÃO inicia)');
}

/* ---------- testes ---------- */
function runNode(label, file, cwd, timeout = 120_000, args = []) {
  const r = spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8', timeout });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status === 0) return ok(label);
  if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(out)) return warn(`${label} — dependência faltando (rode npm install em ${path.relative(ROOT, cwd)})`);
  if (r.error && r.error.code === 'ETIMEDOUT') return fail(`${label} — estourou ${timeout / 1000}s`);
  fail(`${label}\n         ${out.trim().split('\n').slice(-4).join('\n         ')}`);
}
function gateway() {
  title('gateway + recibos');
  const g = path.join(SEVER, 'gateway');
  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  const files = [
    ...fs.readdirSync(g).filter((f) => /\.test\.js$/.test(f)).map((f) => path.join(g, f)),
    ...fs.readdirSync(path.join(g, 'test')).filter((f) => /\.test\.js$/.test(f)).map((f) => path.join(g, 'test', f)),
    ...fs.readdirSync(path.join(SEVER, 'receipts', 'test')).filter((f) => /\.test\.js$/.test(f)).map((f) => path.join(SEVER, 'receipts', 'test', f)),
  ];
  for (const f of files) {
    if (/scanner\.test\.js$/.test(f) && !hasFfmpeg) { warn('scanner.test.js — pulado (precisa de ffmpeg)'); continue; }
    if (/functions\.sign\.test\.js$/.test(f)) {
      const proj = process.env.VTEST_FN_PROJECT;   // pasta do projeto com vagalun.toml (ex.: shopmall-lite)
      if (!proj) { warn('functions.sign.test.js — pulado (defina VTEST_FN_PROJECT=<pasta com vagalun.toml>)'); continue; }
      runNode(rel(f), f, SEVER, 120_000, [proj]); continue;
    }
    runNode(rel(f), f, SEVER);
  }
}
function hosting() {
  title('hosting (node --test)');
  const h = path.join(SEVER, 'hosting');
  if (!fs.existsSync(path.join(h, 'node_modules'))) return warn('hosting/node_modules ausente — rode: cd sever/hosting && npm install');
  const r = spawnSync(process.execPath, ['--test', ...fs.readdirSync(path.join(h, 'test')).filter((f) => /\.test\.mjs$/.test(f)).map((f) => path.join('test', f))], { cwd: h, encoding: 'utf8', timeout: 300_000 });
  r.status === 0 ? ok('hosting: testes passaram') : fail(`hosting\n         ${(r.stdout + r.stderr).trim().split('\n').slice(-8).join('\n         ')}`);
}

/* ---------- main ---------- */
const [cmd = 'all', ...flags] = process.argv.slice(2);
const fast = flags.includes('--fast');
const table = { secrets, syntax, env, gateway, hosting };
if (cmd === 'all') { secrets(); syntax(); env(); if (!fast) { gateway(); hosting(); } }
else if (table[cmd]) table[cmd]();
else { console.log('uso: vtest [secrets|syntax|env|gateway|hosting|all] [--fast]'); process.exit(2); }
console.log(`\n${fails ? '\x1b[31m' : '\x1b[32m'}${fails} falha(s), ${warns} aviso(s)\x1b[0m`);
process.exit(fails ? 1 : 0);
