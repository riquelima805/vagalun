-- Prelúdio da sandbox: json, kv, db.tx e o normalizador de resposta. Roda DENTRO do limite de instruções.
local string, table, math, utf8 = string, table, math, utf8
local type, pairs, ipairs, tostring, tonumber, error, pcall, setmetatable, select =
      type, pairs, ipairs, tostring, tonumber, error, pcall, setmetatable, select
local db = db

---------------------------------------------------------------- JSON
local json = {}
local null = setmetatable({}, { __tostring = function() return "null" end })
json.null = null
local escmap = { ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f', ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' }
local function esc(s)
  return (s:gsub('[%c"\\]', function(c) return escmap[c] or string.format('\\u%04x', c:byte()) end))
end
local function isarray(t)
  local n = 0
  for k in pairs(t) do
    if type(k) ~= 'number' or k < 1 or k % 1 ~= 0 then return false end
    n = n + 1
  end
  for i = 1, n do if t[i] == nil then return false end end
  return true, n
end
local function enc(v, depth, out)
  if depth > 64 then error('json: nesting too deep', 0) end
  local t = type(v)
  if v == null or v == nil then out[#out + 1] = 'null'
  elseif t == 'boolean' then out[#out + 1] = v and 'true' or 'false'
  elseif t == 'number' then
    if v ~= v or v == math.huge or v == -math.huge then error('json: cannot encode nan/inf', 0) end
    out[#out + 1] = (math.type(v) == 'integer') and tostring(v) or string.format('%.14g', v)
  elseif t == 'string' then out[#out + 1] = '"' .. esc(v) .. '"'
  elseif t == 'table' then
    local arr, n = isarray(v)
    if arr then
      out[#out + 1] = '['
      for i = 1, n do if i > 1 then out[#out + 1] = ',' end enc(v[i], depth + 1, out) end
      out[#out + 1] = ']'
    else
      out[#out + 1] = '{'
      local first = true
      for k, val in pairs(v) do
        if type(k) ~= 'string' then error('json: object keys must be strings', 0) end
        if not first then out[#out + 1] = ',' end
        first = false
        out[#out + 1] = '"' .. esc(k) .. '":'
        enc(val, depth + 1, out)
      end
      out[#out + 1] = '}'
    end
  else error('json: cannot encode ' .. t, 0) end
end
function json.encode(v) local out = {} enc(v, 0, out) return table.concat(out) end

function json.decode(s)
  if type(s) ~= 'string' then error('json: string expected', 0) end
  local pos = 1
  local function err(m) error('json: ' .. m .. ' at ' .. pos, 0) end
  local function ws() pos = s:find('[^ \t\r\n]', pos) or (#s + 1) end
  local val
  local escs = { b = '\b', f = '\f', n = '\n', r = '\r', t = '\t', ['"'] = '"', ['\\'] = '\\', ['/'] = '/' }
  local function str()
    local buf = {}
    pos = pos + 1
    while true do
      local a = s:find('["\\]', pos)
      if not a then err('unterminated string') end
      buf[#buf + 1] = s:sub(pos, a - 1)
      if s:sub(a, a) == '"' then pos = a + 1 return table.concat(buf) end
      local e = s:sub(a + 1, a + 1)
      if e == 'u' then
        local hex = s:match('^%x%x%x%x', a + 2)
        if not hex then err('bad \\u escape') end
        local cp = tonumber(hex, 16)
        pos = a + 6
        if cp >= 0xD800 and cp <= 0xDBFF then
          local lo = s:match('^\\u(%x%x%x%x)', pos)
          lo = lo and tonumber(lo, 16)
          if lo and lo >= 0xDC00 and lo <= 0xDFFF then cp = 0x10000 + (cp - 0xD800) * 0x400 + (lo - 0xDC00) pos = pos + 6 end
        end
        buf[#buf + 1] = utf8.char(cp)
      else
        local m = escs[e]
        if not m then err('bad escape') end
        buf[#buf + 1] = m
        pos = a + 2
      end
    end
  end
  function val(depth)
    if depth > 64 then err('nesting too deep') end
    ws()
    local c = s:sub(pos, pos)
    if c == '{' then
      local o = {}
      pos = pos + 1 ws()
      if s:sub(pos, pos) == '}' then pos = pos + 1 return o end
      while true do
        ws()
        if s:sub(pos, pos) ~= '"' then err('object key expected') end
        local k = str()
        ws()
        if s:sub(pos, pos) ~= ':' then err("':' expected") end
        pos = pos + 1
        o[k] = val(depth + 1)
        ws()
        local d = s:sub(pos, pos)
        pos = pos + 1
        if d == '}' then return o end
        if d ~= ',' then err("',' or '}' expected") end
      end
    elseif c == '[' then
      local a, n = {}, 0
      pos = pos + 1 ws()
      if s:sub(pos, pos) == ']' then pos = pos + 1 return a end
      while true do
        n = n + 1
        local v = val(depth + 1)
        if v == nil then v = null end
        a[n] = v
        ws()
        local d = s:sub(pos, pos)
        pos = pos + 1
        if d == ']' then return a end
        if d ~= ',' then err("',' or ']' expected") end
      end
    elseif c == '"' then return str()
    elseif s:sub(pos, pos + 3) == 'true' then pos = pos + 4 return true
    elseif s:sub(pos, pos + 4) == 'false' then pos = pos + 5 return false
    elseif s:sub(pos, pos + 3) == 'null' then pos = pos + 4 return null
    else
      local num = s:match('^-?%d+%.?%d*[eE]?[+-]?%d*', pos)
      if not num or num == '' then err('unexpected character') end
      pos = pos + #num
      return math.tointeger(tonumber(num)) or tonumber(num) or err('bad number')
    end
  end
  local v = val(0)
  ws()
  if pos <= #s then err('trailing characters') end
  return v
end

---------------------------------------------------------------- transações e kv
function db.tx(fn, ...)
  db.exec('BEGIN IMMEDIATE')
  local ok, a, b, c = pcall(fn, ...)
  if ok then db.exec('COMMIT') return a, b, c end
  pcall(db.exec, 'ROLLBACK')
  error(a, 0)
end

local kv = {}
function kv.get(k) local r = db.query('SELECT v FROM kv WHERE k=?', { k }) return r[1] and r[1].v end
function kv.set(k, v) db.exec('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', { k, v }) end
function kv.del(k) db.exec('DELETE FROM kv WHERE k=?', { k }) end

---------------------------------------------------------------- FX: efeitos externos (o Lua não tem rede)
-- O código do site NÃO chama nada de fora: ele PEDE um efeito e o GATEWAY executa (cofre de segredos, allowlist, anti-SSRF),
-- depois reinvoca este nó em /_fx/resume|hook|done. Contrato completo: FUNCTIONS-FX.md. Só `fx.call`, `fx.request` e `fx.queue`
-- ficam visíveis ao site; o resto é privado deste arquivo (o site não consegue forjar nem pular a validação).
local FXMARK = {}                                   -- chave privada: só respostas feitas por fx.call/fx.request carregam efeitos
local FXH = 'x-vagalun-fx'                          -- cabeçalho RESERVADO que leva o JSON do efeito até o Kotlin (o C aceita até 320 KB nele)
local FX_MAX = 300 * 1024
local FXKIND = { ['/_fx/resume'] = 'resume', ['/_fx/hook'] = 'hook', ['/_fx/done'] = 'done' }
local VERBS = { GET = true, POST = true, PUT = true, PATCH = true, DELETE = true }
local builtin = {}                                   -- nomes globais que existiam antes do site: nunca viram alvo de despacho (preenchido no fim)
local queue = {}

local function ident(s) return type(s) == 'string' and #s <= 64 and s:match('^[%a_][%w_]*$') ~= nil end

local function clean(c, where)
  if type(c) ~= 'table' then error(where .. ': a chamada precisa ser uma tabela', 3) end
  if type(c.target) ~= 'string' or c.target == '' then error(where .. ': "target" obrigatório (nome em manifest.egress)', 3) end
  if type(c.path) ~= 'string' or c.path:sub(1, 1) ~= '/' then error(where .. ': "path" precisa começar com / (o host vem do manifest)', 3) end
  local m = tostring(c.method or 'GET'):upper()
  if not VERBS[m] then error(where .. ': método inválido ' .. m, 3) end
  return { target = c.target, method = m, path = c.path, query = c.query, headers = c.headers,
           json = c.json, form = c.form, text = c.text, idem = c.idem }
end

local fx = {}

-- Continuação (síncrona, no mesmo pedido do cliente). RETORNE o resultado desta função no handler.
--   return fx.call{ calls = { pay = {target='mp', method='POST', path='/v1/payments', json={...}, idem='pedido-'..id} },
--                   resume = 'after_checkout', state = { order = id } }
--   function after_checkout(ctx) -- ctx.state, ctx.results.pay = {ok, status, headers, json, text, err}
function fx.call(spec)
  if type(spec) ~= 'table' or type(spec.calls) ~= 'table' then error('fx.call: use { calls = { id = {...} }, resume = "fn", state = {...} }', 2) end
  if not ident(spec.resume) then error('fx.call: "resume" precisa ser o nome de uma função global', 2) end
  local ids = {}
  for id in pairs(spec.calls) do
    if not ident(id) then error('fx.call: id de chamada inválido', 2) end
    ids[#ids + 1] = id
  end
  table.sort(ids)
  if #ids == 0 or #ids > 4 then error('fx.call: de 1 a 4 chamadas', 2) end
  local calls = {}
  for _, id in ipairs(ids) do
    local c = clean(spec.calls[id], 'fx.call[' .. id .. ']')
    c.id = id
    calls[#calls + 1] = c
  end
  return { status = 202, [FXMARK] = { calls = calls, resume = spec.resume, state = spec.state } }
end

-- Atalho para UMA chamada: o resultado chega em ctx.result.
--   return fx.request('mp', {method='POST', path='/v1/payments', json=body}, 'after_checkout', {order=id})
function fx.request(target, req, resume, state)
  if type(req) ~= 'table' then error('fx.request: segundo argumento precisa ser a tabela da requisição', 2) end
  local r = {}
  for k, v in pairs(req) do r[k] = v end
  r.target = target
  return fx.call{ calls = { r = r }, resume = resume, state = state }
end

-- Efeito assíncrono (e-mail, notificação...): o gateway executa depois, com retry. Pode ser chamado em qualquer ponto do handler.
--   fx.queue{ target='mail', method='POST', path='/emails', json={...}, idem='mail-'..id, done='mail_done', state={id=id} }
--   function mail_done(ctx) -- ctx.state, ctx.result (ok/status/err); opcional
function fx.queue(spec)
  local c = clean(spec, 'fx.queue')
  if spec.done ~= nil and not ident(spec.done) then error('fx.queue: "done" precisa ser o nome de uma função global', 2) end
  if #queue >= 8 then error('fx.queue: no máximo 8 efeitos por invocação', 2) end
  c.done, c.state = spec.done, spec.state
  queue[#queue + 1] = c
end
_G.fx = fx

-- Fim da invocação: o que o handler devolveu + efeitos em fila => texto JSON do efeito (ou nil).
local function fx_finish(resp)
  local f = type(resp) == 'table' and resp[FXMARK] or nil
  local q = queue
  queue = {}
  if f == nil and #q == 0 then return nil end
  local out = { calls = f and f.calls, resume = f and f.resume, state = f and f.state, queue = #q > 0 and q or nil }
  local text = json.encode(out)
  if #text > FX_MAX then error('fx: efeitos grandes demais (' .. #text .. ' bytes, máx ' .. FX_MAX .. ')', 0) end
  return text
end

local function nn(v) if v == null then return nil end return v end   -- null JSON no topo do envelope vira nil

-- Invocação em /_fx/*: `env` é o corpo JSON já decodificado. Devolve o que a função do site retornar.
local function fx_dispatch(env)
  local fn = env.fn
  if not ident(fn) or builtin[fn] or fn == 'handle' or fn:sub(1, 2) == '__' or type(_G[fn]) ~= 'function' then error('unknown_fn: ' .. tostring(fn), 0) end
  if env.kind == 'resume' then
    local results = nn(env.results) or {}
    return _G[fn]({ state = nn(env.state), results = results, result = results.r })
  elseif env.kind == 'done' then
    return _G[fn]({ state = nn(env.state), result = nn(env.result) })
  end
  return _G[fn]({ name = env.name, event_id = env.event_id, headers = nn(env.headers) or {}, query = nn(env.query) or {}, body = nn(env.body), json = nn(env.json) })
end

---------------------------------------------------------------- resposta
local function run(handle, req)
  req.json = function() return json.decode(req.body) end
  queue = {}
  local r
  local kind = FXKIND[req.path]
  if kind then
    -- Caminho reservado: o Kotlin só deixa chegar aqui um pedido ASSINADO pelo gateway, POST, com path exato.
    if req.method ~= 'POST' then error('bad_request: /_fx exige POST', 0) end
    local ok, env = pcall(json.decode, req.body)
    if not ok or type(env) ~= 'table' or env.kind ~= kind then error('bad_request: envelope /_fx inválido', 0) end
    r = fx_dispatch(env)
  else
    if type(handle) ~= 'function' then error('handle() not defined', 0) end
    r = handle(req)
  end
  local status, headers, body = 200, {}, ''
  if type(r) == 'string' then
    body = r
    headers['content-type'] = 'text/plain; charset=utf-8'
  elseif type(r) == 'table' then
    status = r.status or 200
    headers = r.headers or {}
    if r.json ~= nil then
      body = json.encode(r.json)
      if not headers['content-type'] then headers['content-type'] = 'application/json' end
    else
      body = r.body or ''
    end
    if type(body) ~= 'string' then body = tostring(body) end
  elseif r == nil then status = 204
  else error('handle() must return a table, a string or nil', 0) end
  -- o site não pode escrever o cabeçalho reservado (nem em outra caixa): só o fx_finish
  for k in pairs(headers) do if type(k) == 'string' and k:lower() == FXH then headers[k] = nil end end
  local fxtext = fx_finish(r)
  if fxtext then headers[FXH] = fxtext end
  return status, headers, body
end

json.parse, json.stringify = json.decode, json.encode   -- apelidos (a doc do backend não fixa os nomes)
-- O Lua DESLIGA o hook de instruções enquanto roda finalizadores __gc: um __gc com laço infinito escaparia do limite.
-- Por isso setmetatable recusa metatabelas com __gc (só marca finalizador se __gc existir NO MOMENTO do setmetatable).
local rawsetmt, rawget_ = setmetatable, rawget
_G.setmetatable = function(t, mt)
  if type(mt) == 'table' and rawget_(mt, '__gc') ~= nil then error('__gc is not allowed in this sandbox', 2) end
  return rawsetmt(t, mt)
end
_G.json, _G.kv = json, kv
for k in pairs(_G) do builtin[k] = true end   -- foto dos globais ANTES do código do site (inclui fx, json, kv, db, crypto...)
return run
