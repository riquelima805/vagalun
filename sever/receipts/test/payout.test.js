'use strict';
// Crédito de entrega P2P na CARTEIRA do dono do celular (nodeId "node-123" -> pubkey) + pagamento no epochJob.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), Module = require('module');
const nacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');

const { createOwnersDirectory } = require('../../gateway/ownersDirectory');
const { createReceiptService } = require('../service');
const { signReceipt, verifyTicket } = require('../receipt');
const delivery = require('../deliveryLedger');

const FILE = 100e6;
const kp = () => { const k = nacl.sign.keyPair(); return { sk: k.secretKey, pk: bs58.encode(k.publicKey) }; };
const okHosting = { async charge(_id, items) { return { results: items.map((i) => ({ domain: i.domain, requestedUsd: i.usd, chargedUsd: i.usd })) }; } };
const registry = { listSites: () => ['v.vagalun.shop'], getSiteFull: () => ({ routes: new Map([['/v.mp4', { fileId: 'F1' }]]) }) };

// ---------- ownersDirectory ----------
test('owners: sem token fica desligado e só aceita nodeId que já seja pubkey', async () => {
  let calls = 0;
  const d = createOwnersDirectory({ env: {}, fetchJson: async () => { calls++; return {}; } });
  assert.equal(d.enabled, false);
  assert.equal(await d.refresh(), false); assert.equal(calls, 0);
  const w = kp().pk;
  assert.equal(d.resolve(w), w);
  assert.equal(d.resolve('node-175151'), null);
});

test('owners: traz o mapa do signaling com o token, ignora pubkey inválida e respeita o intervalo', async () => {
  const w = kp().pk; let calls = 0, hdr = null, t = 0;
  const d = createOwnersDirectory({
    env: { GATEWAY_OWNERS_TOKEN: 'tok', GATEWAY_SIGNALING_HTTP_URL: 'https://signal.exemplo/' },
    now: () => t,
    fetchJson: async (url, headers) => { calls++; hdr = { url, headers }; return { ok: true, owners: { 'node-175151': w, 'node-lixo': 'não-é-pubkey' } }; },
  });
  assert.equal(await d.refresh(), true);
  assert.deepEqual(hdr, { url: 'https://signal.exemplo/directory/owners', headers: { 'X-Owners-Token': 'tok' } });
  assert.equal(d.resolve('node-175151'), w);
  assert.equal(d.resolve('node-lixo'), null);
  assert.equal(await d.refresh(), false); assert.equal(calls, 1);   // dentro de 60 s: não consulta de novo
  t += 61_000; assert.equal(await d.refresh(), true); assert.equal(calls, 2);
});

test('owners: signaling fora do ar mantém o mapa anterior', async () => {
  const w = kp().pk; let fail = false;
  const d = createOwnersDirectory({ env: { GATEWAY_OWNERS_TOKEN: 't' }, fetchJson: async () => { if (fail) throw new Error('timeout'); return { ok: true, owners: { 'node-1': w } }; } });
  await d.refresh({ force: true }); fail = true;
  assert.equal(await d.refresh({ force: true }), false);
  assert.equal(d.resolve('node-1'), w);
});

// ---------- recibo -> carteira ----------
function receiptFor(svc, dir, nodeName) {
  const viewer = kp();
  const token = svc.issueForP2P({ file: { fileId: 'F1', originalLength: FILE }, vk: viewer.pk, ip: '203.0.113.9', nodes: [nodeName] });
  const payload = verifyTicket(fs.readFileSync(path.join(dir, 'ticket-secret'), 'utf8').trim(), token);
  return { ticket: token, receipts: [{ node: nodeName, bytes: FILE, sig: signReceipt(viewer.sk, payload, nodeName, FILE) }] };
}

test('nó "node-175151" com dono conhecido: crédito vai pra CARTEIRA, não pra unclaimed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pay-')); process.env.RECEIPTS_DIR = dir;
  const wallet = kp().pk;
  const owners = createOwnersDirectory({ env: { GATEWAY_OWNERS_TOKEN: 't' }, fetchJson: async () => ({ ok: true, owners: { 'node-175151': wallet } }) });
  await owners.refresh({ force: true });
  const svc = createReceiptService({ registry, hosting: okHosting, dir, resolvePayoutKey: owners.resolve });
  const r = svc.submit(receiptFor(svc, dir, 'node-175151'), '203.0.113.9');
  assert.equal(r.accepted.length, 1, JSON.stringify(r));
  await svc.settleOnce();
  const acc = JSON.parse(fs.readFileSync(path.join(dir, 'delivery-accrued.json'), 'utf8'));
  assert.ok(acc.accrued[wallet] > 0);
  assert.deepEqual(acc.unclaimed, {});
  assert.ok(delivery.getUnpaidUsd(wallet) > 0);
});

test('nó sem dono conhecido continua em unclaimed (não paga ninguém por engano)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pay-')); process.env.RECEIPTS_DIR = dir;
  const owners = createOwnersDirectory({ env: { GATEWAY_OWNERS_TOKEN: 't' }, fetchJson: async () => ({ ok: true, owners: {} }) });
  await owners.refresh({ force: true });
  const svc = createReceiptService({ registry, hosting: okHosting, dir, resolvePayoutKey: owners.resolve });
  svc.submit(receiptFor(svc, dir, 'node-999'), '203.0.113.9'); await svc.settleOnce();
  const acc = JSON.parse(fs.readFileSync(path.join(dir, 'delivery-accrued.json'), 'utf8'));
  assert.deepEqual(acc.accrued, {}); assert.ok(acc.unclaimed['node-999'] > 0);
});

// ---------- epochJob soma pontos + entrega e só marca pago depois da tx ----------
function loadEpochJob({ failTx = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-'));
  Object.assign(process.env, { RECEIPTS_DIR: dir, EPOCHS_DIR: path.join(dir, 'epochs'), VAGALUN_PROGRAM_ID: '11111111111111111111111111111111', MIN_CLAIM_USD: '0.01' });
  const calls = { tx: 0 };
  const stubs = {
    '@coral-xyz/anchor': {
      AnchorProvider: class {}, Wallet: class {}, BN: class { constructor(n) { this.n = n; } toArrayLike() { return Buffer.alloc(8); } },
      Program: class { constructor() { this.methods = { publishEpochRoot: () => ({ accounts: () => ({ rpc: async () => { calls.tx++; if (failTx) throw new Error('rpc caiu'); return 'sig123'; } }) }) }; } },
    },
    '@solana/web3.js': {
      Connection: class {}, SystemProgram: { programId: 'sys' },
      Keypair: { fromSecretKey: () => ({ publicKey: 'admin' }) },
      PublicKey: class { constructor(s) { this.s = s; } static findProgramAddressSync() { return ['pda', 255]; } },
    },
  };
  const kpFile = path.join(dir, 'admin.json'); fs.writeFileSync(kpFile, '[1,2,3]'); process.env.ADMIN_KEYPAIR_PATH = kpFile;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (stubs[request]) return stubs[request];
    if (/(^|\/)priceFeed$/.test(request)) return { getSolUsdRate: async () => 100 };
    return origLoad.call(this, request, parent, isMain);
  };
  for (const k of Object.keys(require.cache)) if (/sever\/(epochJob|points|receipts\/deliveryLedger|merkle)\.js$/.test(k)) delete require.cache[k];
  // points.js abre um setInterval ao carregar (autosave do ledger): sem unref ele segura o processo do teste.
  const origSetInterval = global.setInterval;
  global.setInterval = (...a) => { const t = origSetInterval(...a); t.unref && t.unref(); return t; };
  try { return { job: require('../../epochJob'), calls, dir }; } finally { Module._load = origLoad; global.setInterval = origSetInterval; }
}

test('epochJob: carteira só com entrega P2P entra na época e o cursor só avança depois da tx', async () => {
  const w = kp().pk;
  const { job, calls } = loadEpochJob({ failTx: true });
  const ledger = require('../deliveryLedger');
  ledger.applyBatch('b1', { [w]: 0.5 }, {});
  await assert.rejects(() => job.runEpochJob(910001), /rpc caiu/);
  assert.equal(ledger.getUnpaidUsd(w), 0.5);                       // tx falhou: nada marcado como pago
  const ok = loadEpochJob();                                        // agora a tx passa
  const l2 = require('../deliveryLedger');
  l2.applyBatch('b1', { [w]: 0.5 }, {});
  const snap = await ok.job.runEpochJob(910002);
  assert.equal(ok.calls.tx, 1);
  const e = snap.entries.find((x) => x.pubkey === w);
  assert.ok(e && Math.abs(e.deliveryUsd - 0.5) < 1e-9 && e.amountLamports === Math.floor((0.5 / 100) * 1e9));
  assert.equal(l2.getUnpaidUsd(w), 0);                              // pago: não paga duas vezes
});
