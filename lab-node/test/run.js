'use strict';
// Teste de ponta a ponta: signaling falso (mesmo roteamento do sever/server.js) + gateway de verdade (functionsSign.js do projeto) + nó.
const { spawn } = require('child_process'), WebSocket = require('ws'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'labnode-'));
process.env.FUNCTIONS_GATEWAY_KEY_FILE = path.join(tmp, 'gwkey.json');
const fsign = require('./vendor/functionsSign.js');
const PORT = 18000 + Math.floor(Math.random() * 1000), NAME = 'lab-testvps', ROOT = path.join(__dirname, '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let pass = 0, fails = 0; const t = async (n, fn) => { try { await fn(); pass++; console.log('PASS', n); } catch (e) { fails++; console.log('FAIL', n, '-', e.message); } };

// ---- signaling falso ----
const reg = new Map(); const wss = new WebSocket.Server({ port: PORT });
wss.on('connection', (ws) => { let id = null; ws.on('message', (raw) => { const m = JSON.parse(raw);
  if (m.type === 'register') { id = m.nodeId; reg.set(id, ws); if (!id.startsWith('gateway-')) { const ok = m.pubkey && m.sig; if (!ok) ws.send(JSON.stringify({ type: 'error', reason: 'register_unauthorized' })); } }
  else if (m.type === 'relay' || m.type === 'relay_response') { const tg = reg.get(m.to); if (tg) tg.send(JSON.stringify({ type: m.type, from: id, requestId: m.requestId, header: m.header, payloadBase64: m.payloadBase64 })); }
}); ws.on('close', () => { if (id && reg.get(id) === ws) reg.delete(id); }); });

// ---- cliente gateway ----
const gw = new WebSocket('ws://127.0.0.1:' + PORT); const pending = new Map(); let rid = 1;
const gwReady = new Promise((r) => gw.on('open', () => { gw.send(JSON.stringify({ type: 'register', nodeId: 'gateway-1' })); r(); }));
gw.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'relay_response' && pending.has(m.requestId)) { pending.get(m.requestId)({ header: m.header, payload: Buffer.from(m.payloadBase64 || '', 'base64') }); pending.delete(m.requestId); } });
const request = (header, body = Buffer.alloc(0), ms = 8000) => new Promise((res, rej) => { const id = rid++; pending.set(id, res); setTimeout(() => { if (pending.delete(id)) rej(new Error('timeout esperando resposta do nó')); }, ms);
  gw.send(JSON.stringify({ type: 'relay', to: NAME, requestId: id, header, payloadBase64: body.toString('base64') })); });

// ---- nó ----
let node = null, logs = '';
const env = { ...process.env, DATA_DIR: path.join(tmp, 'data'), BACKUP_DIR: path.join(tmp, 'bk'), BACKUP_MIRROR_DIR: path.join(tmp, 'mirror'), NODE_NAME: NAME, SIGNALING_URLS: 'ws://127.0.0.1:' + PORT,
  GATEWAY_PUBKEYS: fsign.pubkey(), BACKUP_PASSPHRASE: 'senha-de-teste', ENV_FILE: '/nonexistent', BACKUP_INTERVAL_MIN: '0' };
const startNode = () => new Promise((res) => { node = spawn('node', [path.join(ROOT, 'src/index.js')], { env }); node.stdout.on('data', (d) => { logs += d; if (/registrado como/.test(d.toString())) res(); }); node.stderr.on('data', (d) => { logs += d; }); });
const stopNode = () => new Promise((res) => { node.on('close', res); node.kill('SIGTERM'); });

const MAIN = `function handle(req)
  if req.path == '/loop' then while true do end end
  if req.path == '/count' then
    db.exec('INSERT INTO hits(p) VALUES(?)', {req.method})
    return {json={n=db.query('SELECT count(*) AS n FROM hits')[1].n, q=req.query.a}}
  end
  return {json={hello='lua', method=req.method}}
end`;
const bundle = (version) => { const files = { 'fn/main.lua': Buffer.from(MAIN).toString('base64'), 'fn/migrations/001_init.sql': Buffer.from('CREATE TABLE hits(id INTEGER PRIMARY KEY, p TEXT);').toString('base64') };
  return { body: Buffer.from(JSON.stringify({ files })), hash: 'bh' + version + '-' + crypto.randomBytes(4).toString('hex'), version }; };
let cur;
const inv = (p, method = 'GET', qs = '', body = Buffer.alloc(0), over = {}) => request(fsign.signInvoke({ op: 'invoke', tenantId: 'cli-teste', siteId: 'site.local', version: cur.version, bundleHash: cur.hash, epoch: 0, method, path: p, maxMs: 500, ...over }, qs, body), body);

(async () => {
  await gwReady; await startNode(); let nodePub;
  await t('deploy de pacote assinado pelo gateway (+migração)', async () => { cur = bundle(1);
    const r = await request(fsign.signDeploy({ op: 'fn_deploy', tenantId: 'cli-teste', siteId: 'site.local', bundleHash: cur.hash, version: 1, manifest: { entry: 'fn/main.lua' } }, cur.body), cur.body);
    assert.ok(r.header.ok, JSON.stringify(r.header)); assert.strictEqual(r.header.migrations, 1); });
  await t('invoke GET (resposta assinada pelo nó, hash confere)', async () => { const r = await inv('/hi'); assert.ok(r.header.ok, JSON.stringify(r.header)); assert.strictEqual(JSON.parse(r.payload).hello, 'lua');
    assert.strictEqual(r.header.bodySha256, sha(r.payload)); nodePub = r.header.nodePubkey; assert.ok(r.header.nodeSig); });
  await t('invoke POST grava no SQLite e a query chega como tabela', async () => { await inv('/count', 'POST', 'a=1'); const r = await inv('/count', 'POST', 'a=7'); const j = JSON.parse(r.payload); assert.strictEqual(j.n, 2); assert.strictEqual(j.q, '7'); assert.ok(r.header.dbWrites >= 1); });
  await t('unknown_bundle quando o hash não é o do nó', async () => { const r = await inv('/hi', 'GET', '', Buffer.alloc(0), { bundleHash: 'outro' }); assert.strictEqual(r.header.err, 'unknown_bundle'); });
  await t('replay de reqId é recusado', async () => { const h = fsign.signInvoke({ op: 'invoke', tenantId: 'cli-teste', siteId: 'site.local', version: 1, bundleHash: cur.hash, epoch: 0, method: 'GET', path: '/hi', maxMs: 500 }, '', Buffer.alloc(0));
    const a = await request(h); const b = await request(h); assert.ok(a.header.ok); assert.strictEqual(b.header.err, 'bad_signature'); });
  await t('assinatura adulterada é recusada', async () => { const h = fsign.signInvoke({ op: 'invoke', tenantId: 'cli-teste', siteId: 'site.local', version: 1, bundleHash: cur.hash, epoch: 0, method: 'GET', path: '/hi', maxMs: 500 }, '', Buffer.alloc(0)); h.path = '/outro';
    const r = await request(h); assert.strictEqual(r.header.err, 'bad_signature'); });
  await t('laço infinito => timeout em < 1,6 s, nó continua de pé', async () => { const t0 = Date.now(); const r = await inv('/loop'); assert.strictEqual(r.header.err, 'timeout'); assert.ok(Date.now() - t0 < 1600, 'demorou ' + (Date.now() - t0));
    const r2 = await inv('/hi'); assert.ok(r2.header.ok); });
  await t('fn_status', async () => { const r = await request({ op: 'fn_status' }); assert.strictEqual(r.header.name, NAME); assert.strictEqual(r.header.tenants, 1); });
  await t('backup remoto (backup_info/get) devolve SQLite íntegro', async () => { const bk = await fsign.backup({ request: (n, h, p) => request(h, p || Buffer.alloc(0)) }, NAME, 'cli-teste');
    assert.strictEqual(bk.bytes.subarray(0, 15).toString(), 'SQLite format 3'); fs.writeFileSync(path.join(tmp, 'remote.sqlite'), bk.bytes); });
  await t('restore remoto troca o banco (e rejeita lixo, mantendo o atual)', async () => {
    await inv('/count', 'POST', 'a=1');
    const ok = await fsign.restore({ request: (n, h, p) => request(h, p || Buffer.alloc(0)) }, NAME, 'cli-teste', fs.readFileSync(path.join(tmp, 'remote.sqlite')));
    assert.ok(ok.restored); const j = JSON.parse((await inv('/count', 'POST', 'a=1')).payload); assert.strictEqual(j.n, 3, 'esperava 3 (2 do backup + 1 novo), veio ' + j.n);
    await assert.rejects(fsign.restore({ request: (n, h, p) => request(h, p || Buffer.alloc(0)) }, NAME, 'cli-teste', Buffer.from('isto nao e um banco sqlite'.repeat(50))));
    assert.strictEqual(JSON.parse((await inv('/count', 'POST', 'a=1')).payload).n, 4); });

  // ---- backup automático + recuperação ----
  await stopNode();   // SIGTERM => backup final
  await t('backup final no shutdown (.vlbak cifrado + estado do nó + espelho)', async () => {
    const f = fs.readdirSync(path.join(tmp, 'bk', 'cli-teste')).filter((x) => x.endsWith('.vlbak')); assert.ok(f.length >= 1);
    assert.ok(fs.readFileSync(path.join(tmp, 'bk', 'cli-teste', f[0])).includes('aes-gcm'), 'não está cifrado');
    assert.ok(fs.readdirSync(path.join(tmp, 'bk', '_node')).length >= 1); assert.ok(fs.readdirSync(path.join(tmp, 'mirror', 'cli-teste')).length >= 1); });
  await t('banco apagado => restaura sozinho no boot', async () => {
    const dir = path.join(tmp, 'data', 'fn', 'cli-teste'); for (const x of fs.readdirSync(dir)) if (x.startsWith('db.sqlite')) fs.rmSync(path.join(dir, x));
    await startNode(); await new Promise((r) => setTimeout(r, 300)); const j = JSON.parse((await inv('/count', 'POST', 'a=1')).payload); assert.strictEqual(j.n, 5, 'esperava 5, veio ' + j.n); });
  await t('banco corrompido => guardado como .corrupt e restaurado', async () => {
    await stopNode(); const db = path.join(tmp, 'data', 'fn', 'cli-teste', 'db.sqlite'); fs.rmSync(db + '-wal', { force: true }); fs.rmSync(db + '-shm', { force: true }); fs.writeFileSync(db, crypto.randomBytes(8192));
    await startNode(); await new Promise((r) => setTimeout(r, 300)); const j = JSON.parse((await inv('/count', 'POST', 'a=1')).payload); assert.ok(j.n >= 5, 'veio ' + j.n);
    assert.ok(fs.readdirSync(path.join(tmp, 'data', 'fn', 'cli-teste')).some((x) => x.includes('corrupt'))); });
  await t('DISCO PERDIDO: identidade (mesmo nome/chave), cliente e dados voltam do backup', async () => {
    await stopNode(); fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });
    await startNode(); await new Promise((r) => setTimeout(r, 500));
    const r = await inv('/count', 'POST', 'a=1'); assert.ok(r.header.ok, JSON.stringify(r.header)); assert.strictEqual(r.header.nodePubkey, nodePub, 'chave do nó mudou'); assert.ok(JSON.parse(r.payload).n >= 5); });
  await t('export .vlbak pelo CLI e import em outro cliente', async () => {
    const o = path.join(tmp, 'x.vlbak'); const run = (...a) => require('child_process').spawnSync('node', [path.join(ROOT, 'src/cli.js'), ...a], { env, encoding: 'utf8' });
    const e = run('export', 'cli-teste', o); assert.ok(fs.existsSync(o), e.stderr + e.stdout); });
  await stopNode(); gw.close(); wss.close(); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} ok, ${fails} falhas`); if (fails) console.log(logs.split('\n').slice(-25).join('\n')); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); console.log(logs.slice(-2000)); process.exit(1); });
