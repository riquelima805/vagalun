-- Backend de exemplo: .../count grava no SQLite do nó; qualquer outro caminho responde "pong".
-- (compara pelo final do caminho: funciona com /api/count ou /count, conforme o gateway repassa)
function handle(req)
  local p = req.path or ''
  if p:sub(-6) == '/count' then
    db.exec('INSERT INTO hits(m) VALUES(?)', {req.method})
    return {json = {n = db.query('SELECT count(*) AS n FROM hits')[1].n}}
  end
  return {json = {pong = true, method = req.method, path = p}}
end
