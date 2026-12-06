-- Roda dentro de um ambiente restrito (sem _G, sem print, como o sandbox do nó) com o prelude já carregado.
local function throws(f, needle)
  local ok, err = pcall(f)
  assert(not ok, 'deveria ter falhado: ' .. needle)
  assert(tostring(err):find(needle, 1, true), 'erro inesperado: ' .. tostring(err) .. ' (esperava ' .. needle .. ')')
end

-- código "do site"
local seen = {}
function after_checkout(ctx) seen.resume = ctx; return { status = 302, headers = { location = ctx.result.json.url } } end
function mail_done(ctx) seen.done = ctx; return { status = 200 } end
function hook_pay(ev) seen.hook = ev; return { status = 200 } end
not_a_function = 42

-- fx.call: ids ordenados, método em maiúsculas, campos limpos
fx.__reset()
local r = fx.call{ calls = { b = { target = 'mp', path = '/x', method = 'post', json = { a = 1 }, idem = 'k', lixo = 'x' }, a = { target = 'mp', path = '/y' } },
                   resume = 'after_checkout', state = { order = 7 } }
assert(r.fx.calls[1].id == 'a' and r.fx.calls[2].id == 'b')
assert(r.fx.calls[2].method == 'POST' and r.fx.calls[1].method == 'GET')
assert(r.fx.calls[2].lixo == nil and r.fx.calls[2].idem == 'k')
assert(r.fx.resume == 'after_checkout' and r.fx.state.order == 7)

-- validações
throws(function() fx.call{ calls = { a = { path = '/x' } }, resume = 'f' } end, 'target')
throws(function() fx.call{ calls = { a = { target = 't', path = 'http://evil.com/' } }, resume = 'f' } end, 'path')
throws(function() fx.call{ calls = { a = { target = 't', path = '/x', method = 'TRACE' } }, resume = 'f' } end, 'método')
throws(function() fx.call{ calls = { a = { target = 't', path = '/x' } }, resume = 'f; os.exit()' } end, 'resume')
throws(function() fx.call{ calls = {}, resume = 'f' } end, 'de 1 a 4')
throws(function() fx.call{ calls = { a={target='t',path='/'}, b={target='t',path='/'}, c={target='t',path='/'}, d={target='t',path='/'}, e={target='t',path='/'} }, resume = 'f' } end, 'de 1 a 4')

-- fx.request + despacho do resume
local rr = fx.request('mp', { method = 'POST', path = '/v1/payments', json = {} }, 'after_checkout', { order = 1 })
assert(rr.fx.calls[1].id == 'r' and rr.fx.calls[1].target == 'mp')
local resp = fx.__dispatch{ kind = 'resume', fn = 'after_checkout', state = { order = 1 }, results = { r = { ok = true, status = 201, json = { url = 'https://pay/1' } } } }
assert(resp.status == 302 and resp.headers.location == 'https://pay/1')
assert(seen.resume.state.order == 1 and seen.resume.results.r.status == 201)

-- fx.queue + __finish
fx.__reset()
assert(fx.__finish({ status = 200 }) == nil, 'sem efeitos, sem header fx')
fx.queue{ target = 'mail', method = 'POST', path = '/emails', json = {}, idem = 'm1', done = 'mail_done', state = { n = 1 } }
fx.queue{ target = 'mail', path = '/ping' }
local f = fx.__finish({ status = 200 })
assert(#f.queue == 2 and f.queue[1].done == 'mail_done' and f.queue[1].state.n == 1 and f.queue[2].method == 'GET')
assert(fx.__finish({ status = 200 }) == nil, 'fila esvazia depois do finish')
fx.queue{ target = 'mail', path = '/q' }
local merged = fx.__finish(fx.call{ calls = { a = { target = 't', path = '/' } }, resume = 'after_checkout' })
assert(merged.calls and #merged.queue == 1, 'queue e calls juntos')
for i = 1, 8 do fx.queue{ target = 't', path = '/' } end
throws(function() fx.queue{ target = 't', path = '/' } end, 'no máximo 8')
fx.__reset()
throws(function() fx.queue{ target = 't', path = '/', done = 'a b' } end, 'done')

-- done e hook
fx.__dispatch{ kind = 'done', fn = 'mail_done', state = { n = 1 }, result = { ok = true, status = 200 } }
assert(seen.done.result.status == 200 and seen.done.state.n == 1)
fx.__dispatch{ kind = 'hook', fn = 'hook_pay', name = 'stripe', event_id = 'evt_1', json = { type = 't' }, body = '{}' }
assert(seen.hook.event_id == 'evt_1' and seen.hook.json.type == 't' and seen.hook.headers ~= nil)

-- despacho só chega em funções DO SITE
for _, bad in ipairs({ 'load', 'error', 'pcall', 'fx', '__reset', 'nao_existe', 'not_a_function', 'a b', '' }) do
  throws(function() fx.__dispatch{ kind = 'done', fn = bad } end, bad == '' and 'unknown_fn' or 'unknown_fn')
end
throws(function() fx.__dispatch{ kind = 'xyz', fn = 'mail_done' } end, 'envelope')
throws(function() fx.__dispatch('texto') end, 'envelope')
return 'ok'
