-- Vagalun FX — API Lua de efeitos. Carregue este arquivo no MESMO ambiente (_ENV) do código do site, ANTES dele.
-- O Lua não tem internet: ele só PEDE efeitos; quem executa é o gateway (cofre de segredos, allowlist, anti-SSRF).
-- Contrato com o nó (Kotlin): ver FUNCTIONS-FX.md. Pontos de integração: fx.__reset, fx.__dispatch, fx.__finish.
local G = _ENV
local builtin = { fx = true }                 -- nomes que existiam antes do código do site: nunca viram alvo de despacho
for k in pairs(G) do builtin[k] = true end

local queue = {}
local VERBS = { GET = true, POST = true, PUT = true, PATCH = true, DELETE = true }
local KINDS = { resume = true, done = true, hook = true }
local function ident(s) return type(s) == 'string' and s:match('^[%a_][%w_]*$') ~= nil end

local function clean(c, where)
  if type(c) ~= 'table' then error(where .. ': a chamada precisa ser uma tabela', 3) end
  if type(c.target) ~= 'string' or c.target == '' then error(where .. ': "target" obrigatório (nome em manifest.egress)', 3) end
  if type(c.path) ~= 'string' or c.path:sub(1, 1) ~= '/' then error(where .. ': "path" precisa começar com / (o host vem do manifest)', 3) end
  local m = tostring(c.method or 'GET'):upper()
  if not VERBS[m] then error(where .. ': método inválido ' .. m, 3) end
  return { target = c.target, method = m, path = c.path, query = c.query, headers = c.headers,
           json = c.json, form = c.form, text = c.text, idem = c.idem }
end

fx = {}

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
  return { status = 202, fx = { calls = calls, resume = spec.resume, state = spec.state } }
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
--   fx.queue{ target='resend', method='POST', path='/emails', json={...}, idem='mail-'..id, done='mail_done', state={id=id} }
--   function mail_done(ctx) -- ctx.state, ctx.result (ok/status/err); opcional
function fx.queue(spec)
  local c = clean(spec, 'fx.queue')
  if spec.done ~= nil and not ident(spec.done) then error('fx.queue: "done" precisa ser o nome de uma função global', 2) end
  if #queue >= 8 then error('fx.queue: no máximo 8 efeitos por invocação', 2) end
  c.done, c.state = spec.done, spec.state
  queue[#queue + 1] = c
end

-- ── pontos de integração do nó ──
function fx.__reset() queue = {} end                 -- início de CADA invocação

-- Fim da invocação: recebe o que o handler retornou; devolve a tabela `fx` a ir no header da resposta (ou nil).
function fx.__finish(resp)
  local f = type(resp) == 'table' and resp.fx or nil
  local q = queue
  queue = {}
  if f == nil and #q == 0 then return nil end
  f = f or {}
  if #q > 0 then f.queue = q end
  return f
end

-- Invocação em /_fx/resume|hook|done: `env` é o corpo JSON já decodificado. Devolve o que a função do site retornar.
function fx.__dispatch(env)
  if type(env) ~= 'table' or not KINDS[env.kind] then error('fx: envelope inválido', 2) end
  local fn = env.fn
  if not ident(fn) or builtin[fn] or fn:sub(1, 2) == '__' or type(G[fn]) ~= 'function' then error('unknown_fn: ' .. tostring(fn), 2) end
  if env.kind == 'resume' then
    local results = env.results or {}
    return G[fn]({ state = env.state, results = results, result = results.r })
  elseif env.kind == 'done' then
    return G[fn]({ state = env.state, result = env.result })
  end
  return G[fn]({ name = env.name, event_id = env.event_id, headers = env.headers or {}, query = env.query or {}, body = env.body, json = env.json })
end
