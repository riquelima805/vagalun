'use strict';
// Lado "nó Android" do Vagalun Functions: chave do gateway (Ed25519), textos canônicos assinados e o código Lua
// que o gateway entrega ao nó (main.lua do cliente + camada de compatibilidade + migrações).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY_FILE = process.env.FUNCTIONS_KEY_FILE || process.env.FUNCTIONS_GATEWAY_KEY_FILE || path.join(__dirname, 'data', 'functions-gateway-key.json');
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex'); // prefixo PKCS#8 de uma seed Ed25519 de 32 bytes

function b58(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0')), out = '';
  while (n > 0n) { out = ALPHA[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}

let key; // { seedHex, priv (KeyObject), pubB58 }
function loadKey() {
  if (key) return key;
  let seedHex = (process.env.FUNCTIONS_GATEWAY_SEED_HEX || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(seedHex)) {
    try { seedHex = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')).seedHex; } catch { seedHex = ''; }
  }
  if (!/^[0-9a-f]{64}$/i.test(seedHex || '')) {
    seedHex = crypto.randomBytes(32).toString('hex');
    try { fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true }); fs.writeFileSync(KEY_FILE, JSON.stringify({ seedHex }), { mode: 0o600 }); }
    catch (e) { console.error('[functions] não consegui salvar a chave do gateway:', e.message); }
  }
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  key = { priv, pubB58: b58(spki.subarray(spki.length - 32)) };
  return key;
}
const sign = (text) => crypto.sign(null, Buffer.from(text, 'utf8'), loadKey().priv).toString('base64');
const sha256hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Textos canônicos: IDÊNTICOS aos de Protocol.kt do app (Canon.invoke / Canon.fnManifest). Mexer aqui quebra a assinatura.
const canonInvoke = (h, bodySha) => ['vagalun-invoke-v1', h.tenantId, h.siteId, h.epoch, h.reqId, h.method, h.path, h.query, h.maxMs, h.ts, bodySha].join('\n');
const canonDeploy = (tenantId, siteId, version, pkgSha, ownerB58) => ['vagalun-fn-v1', tenantId, siteId, version, pkgSha, 'main.lua', ownerB58].join('\n');

// siteId do protocolo precisa casar com ^[a-z0-9][a-z0-9-]{2,39}$ (o domínio tem pontos).
function siteIdFor(domain) {
  let s = String(domain).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return s.length >= 3 ? s : (s + 'site').slice(0, 40);
}

// Quebra um .sql em comandos (respeita aspas e comentários).
function splitSql(sql) {
  const out = []; let cur = '', i = 0, q = null;
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (q) { cur += c; if (c === q) { if (n === q) { cur += n; i++; } else q = null; } }
    else if (c === "'" || c === '"') { q = c; cur += c; }
    else if (c === '-' && n === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    else if (c === '/' && n === '*') { i += 2; while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++; i += 2; continue; }
    else if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; }
    else cur += c;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function luaStr(s) { let n = 0; while (s.includes(']' + '='.repeat(n) + ']')) n++; const eq = '='.repeat(n); return `[${eq}[\n${s}]${eq}]`; }

const SHIM = String.raw`
-- ===== camada de compatibilidade gerada pelo gateway (não faz parte do código do cliente) =====
do
  local user_handle = handle
  local MIG = __MIGRATIONS__
  local function urldecode(s) return (s:gsub('+', ' '):gsub('%%(%x%x)', function(h) return string.char(tonumber(h, 16)) end)) end
  local function parse_qs(qs)
    local t = {}
    for pair in qs:gmatch('[^&]+') do
      local k, v = pair:match('^([^=]*)=?(.*)$')
      t[urldecode(k)] = urldecode(v)
    end
    return t
  end
  -- db.exec devolve { changes, last_id } para o código do cliente
  local raw_exec = db.exec
  db.exec = function(sql, p)
    local r = raw_exec(sql, p)
    if type(r) == 'table' then
      if r.last_id == nil then r.last_id = r.last_insert_rowid or r.lastInsertRowid or r.last_insert_id or r.lastId end
      if r.changes == nil then r.changes = r.rows_affected or r.affected or r.n end
    end
    return r
  end
  -- hash de senha iterado (o runtime nativo, quando existir, substitui isto)
  if not crypto.hash_password then
    local ITER = 10000
    local function kdf(pw, salt)
      local h = crypto.hmac_sha256(salt, pw)
      for _ = 2, ITER do h = crypto.hmac_sha256(h, pw .. salt) end
      return h
    end
    function crypto.hash_password(pw)
      local salt = crypto.random_hex(8)
      return 'v1$' .. salt .. '$' .. kdf(pw, salt)
    end
    function crypto.verify_password(pw, stored)
      local salt, hash = tostring(stored):match('^v1%$(%x+)%$(.+)$')
      return salt ~= nil and kdf(pw, salt) == hash
    end
  end
  local function migrate()
    if #MIG == 0 then return end
    db.exec('CREATE TABLE IF NOT EXISTS _vmig(v INTEGER PRIMARY KEY)')
    local cur = (db.query('SELECT max(v) AS v FROM _vmig')[1] or {}).v or 0
    for _, m in ipairs(MIG) do
      if m.v > cur then
        db.tx(function()
          if not db.query('SELECT 1 AS x FROM _vmig WHERE v = ?', { m.v })[1] then
            for _, s in ipairs(m.sql) do db.exec(s) end
            db.exec('INSERT INTO _vmig(v) VALUES(?)', { m.v })
          end
        end)
      end
    end
  end
  function handle(req)
    if type(req.query) == 'string' then -- runtime que entrega a query crua; versões mais novas já entregam tabela + req.qs
      req.qs = req.query
      req.query = parse_qs(req.qs)
    else
      req.qs = req.qs or ''
    end
    migrate()
    return user_handle(req)
  end
end
`;

// Código único que o nó executa: main.lua do cliente + camada de compatibilidade + migrações embutidas.
function buildNodeCode(bundle) {
  const files = bundle.files, entry = bundle.manifest.entry;
  const main = Buffer.from(files[entry], 'base64').toString('utf8');
  const migs = Object.keys(files).map((p) => ({ p, m: p.match(/^fn\/migrations\/(\d+)[^/]*\.sql$/) })).filter((x) => x.m)
    .map((x) => ({ v: parseInt(x.m[1], 10), sql: splitSql(Buffer.from(files[x.p], 'base64').toString('utf8')) })).sort((a, b) => a.v - b.v);
  const lua = '{' + migs.map((m) => `{ v = ${m.v}, sql = { ${m.sql.map(luaStr).join(', ')} } }`).join(', ') + '}';
  const code = main + '\n' + SHIM.replace('__MIGRATIONS__', lua);
  return { code, sha: sha256hex(Buffer.from(code, 'utf8')) };
}

module.exports = { loadKey, sign, sha256hex, canonInvoke, canonDeploy, siteIdFor, splitSql, buildNodeCode, b58 };
