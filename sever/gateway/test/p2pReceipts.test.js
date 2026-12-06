'use strict';
// /p2p/:fileId emite bilhete quando o player manda ?vk=, e POST /receipts aceita/recusa recibos de verdade.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const nacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwr-'));
Object.assign(process.env, {
  GATEWAY_DATA_FILE: path.join(tmp, 'gw.json'), RECEIPTS_DIR: path.join(tmp, 'receipts'),
  HOSTING_URL: 'http://127.0.0.1:1', HOSTING_INTERNAL_TOKEN: 'tok', GATEWAY_PUBLIC_URL: 'https://gw.exemplo/',
  GATEWAY_ALLOW_GEO_OVERRIDE: '0',
});
const registry = require('../registry');
const { server } = require('../gateway');
const { signReceipt, verifyTicket } = require('../../receipts/receipt');

const kp = () => { const k = nacl.sign.keyPair(); return { sk: k.secretKey, pk: bs58.encode(k.publicKey) }; };
const FILE = 50e6;

function call(port, method, p, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: 'gw.exemplo', ...headers } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, headers: res.headers, json: j, text: t }); });
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}

test('bilhete no /p2p + POST /receipts', async (t) => {
  registry.addRelayPeer('p1', 'node-175151');
  registry.registerFile({
    fileId: 'F1', fileName: 'v.mp4', fileKeyB64: 'a2V5', k: 1, m: 0, blockSize: 262144, originalLength: FILE,
    blocks: [{ blockIndex: 0, plainLength: FILE, iv: 'iv', authTag: 'tag', placements: [{ nodeId: 'p1', shardIndex: 0, shardHash: 'a'.repeat(64) }] }],
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); server.closeAllConnections && server.closeAllConnections(); });
  const port = server.address().port;
  const viewer = kp();

  // sem vk (player antigo): manifesto normal, sem bilhete
  const old = await call(port, 'GET', '/p2p/F1');
  assert.equal(old.status, 200, old.text); assert.equal(old.json.receiptTicket, undefined);

  // com vk: bilhete + URL absoluta de recibos (volta pro MESMO gateway mesmo vindo pelo proxy do hosting)
  const m = await call(port, 'GET', `/p2p/F1?vk=${viewer.pk}`);
  assert.equal(m.status, 200, m.text);
  assert.ok(m.json.receiptTicket);
  assert.equal(m.json.receiptsUrl, 'https://gw.exemplo/receipts');
  assert.deepEqual(m.json.candidates.map((c) => c.relayNodeId), ['node-175151']);
  const payload = verifyTicket(fs.readFileSync(path.join(process.env.RECEIPTS_DIR, 'ticket-secret'), 'utf8').trim(), m.json.receiptTicket);
  assert.deepEqual(payload.nodes, ['node-175151']); assert.equal(payload.vk, viewer.pk); assert.equal(payload.size, FILE);

  // vk lixo: não quebra o vídeo, só não emite bilhete
  const bad = await call(port, 'GET', '/p2p/F1?vk=nao-e-pubkey');
  assert.equal(bad.status, 200); assert.equal(bad.json.receiptTicket, undefined);

  // recibo válido (text/plain, como o sendBeacon do player) é aceito, com CORS aberto
  const good = JSON.stringify({ ticket: m.json.receiptTicket, receipts: [{ node: 'node-175151', bytes: 1_000_000, sig: signReceipt(viewer.sk, payload, 'node-175151', 1_000_000) }] });
  const ok = await call(port, 'POST', '/receipts', { body: good, headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(good) } });
  assert.equal(ok.status, 200, ok.text); assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.accepted, [{ node: 'node-175151', deltaBytes: 1_000_000 }]);
  assert.equal(ok.headers['access-control-allow-origin'], '*');

  // mesmo recibo de novo (replay) e assinatura de outra chave: recusados
  const again = await call(port, 'POST', '/receipts', { body: good, headers: { 'Content-Length': Buffer.byteLength(good) } });
  assert.equal(again.json.accepted.length, 0); assert.equal(again.json.rejected[0].reason, 'duplicado/antigo');
  const forged = JSON.stringify({ ticket: m.json.receiptTicket, receipts: [{ node: 'node-175151', bytes: 2_000_000, sig: signReceipt(kp().sk, payload, 'node-175151', 2_000_000) }] });
  const f = await call(port, 'POST', '/receipts', { body: forged, headers: { 'Content-Length': Buffer.byteLength(forged) } });
  assert.equal(f.json.accepted.length, 0); assert.equal(f.json.rejected[0].reason, 'assinatura inválida');

  // lixo e métodos errados
  const junk = await call(port, 'POST', '/receipts', { body: 'xx', headers: { 'Content-Length': 2 } });
  assert.equal(junk.status, 400);
  assert.equal((await call(port, 'GET', '/receipts')).status, 405);
  assert.equal((await call(port, 'OPTIONS', '/receipts')).status, 204);
});
