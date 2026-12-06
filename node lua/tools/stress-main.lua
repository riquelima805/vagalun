-- Site de teste da força bruta (deploy single-file, sem migrações: a tabela é criada na primeira chamada).
-- Rotas: /ping (só o caminho: assinatura+admissão+engine+Lua), /read (leitura no banco), /write (escrita no banco),
--        /cpu (200 SHA-256), /big (resposta de 256 KB). Outras rotas respondem 404.
local inited = false
local function init()
  if inited then return end
  db.exec('CREATE TABLE IF NOT EXISTS s(id INTEGER PRIMARY KEY, v TEXT)')
  inited = true
end
function handle(req)
  local p = req.path
  if p == '/ping' then return { json = { ok = true } } end
  if p == '/read' then init() return { json = { rows = #db.query('SELECT id FROM s ORDER BY id DESC LIMIT 5') } } end
  if p == '/write' then init() db.exec('INSERT INTO s(v) VALUES(?)', { crypto.random_hex(8) }) return { json = { ok = true } } end
  if p == '/cpu' then local h = 'x' for i = 1, 200 do h = crypto.sha256(h) end return { json = { h = h } } end
  if p == '/big' then return { body = string.rep('x', 256 * 1024) } end
  return { status = 404, json = { err = 'rota' } }
end
