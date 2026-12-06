import test from 'node:test';
import assert from 'node:assert/strict';
import { open, tmpDbFile, addUser } from './helpers.mjs';
import { chargeDeliveryBatch, deliveryConfig, minutesForBytes } from '../delivery.js';

const MB = 1e6;
const cfg = (over = {}) => ({ ...deliveryConfig({}), ...over });
// vídeo de 60 min com 600 MB => 10 MB por minuto
function setup(balance = 10, videoOver = {}) {
  const s = open(tmpDbFile());
  const u = addUser(s);
  s.credit(u.userId, balance, 'seed');
  s.videos.set('F1', { fileId: 'F1', userId: u.userId, sizeBytes: 600 * MB, durationSeconds: 3600, minutesDelivered: 0, ...videoOver });
  s.save();
  return { s, u };
}
const item = (bytes, fileId = 'F1') => ({ domain: 'd.test', bytes, files: { [fileId]: bytes } });

test('preço padrão: US$ 0,30 por 1.000 minutos', () => {
  assert.equal(deliveryConfig({}).usdPerMinute, 0.3 / 1000);
});

test('cobra pelo bitrate REAL do vídeo: entregar o arquivo inteiro = 60 min = US$ 0,018', () => {
  const { s, u } = setup();
  const r = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(600 * MB)], cfg: cfg() });
  assert.equal(r.results[0].requestedUsd, 0.018);
  assert.equal(r.results[0].chargedUsd, 0.018);
  assert.equal(r.results[0].minutes, 60);
  assert.equal(u.balance, 10 - 0.018);
  assert.equal(s.videos.get('F1').minutesDelivered, 60);
});

test('1.000 minutos exatos custam US$ 0,30', () => {
  const { s, u } = setup(10);
  const r = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(10_000 * MB)], cfg: cfg({ dailyCapUsd: Infinity }) });
  assert.equal(r.results[0].minutes, 1000);
  assert.equal(r.results[0].chargedUsd, 0.3);
  assert.equal(u.balance, 9.7);
});

test('retentativa com o MESMO batchId não cobra nem soma minutos de novo', () => {
  const { s, u } = setup();
  const a = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(300 * MB)], cfg: cfg() });
  const b = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(300 * MB)], cfg: cfg() });
  assert.equal(b.results[0].chargedUsd, a.results[0].chargedUsd);
  assert.equal(u.balance, 10 - a.results[0].chargedUsd);
  assert.equal(s.videos.get('F1').minutesDelivered, 30);
  chargeDeliveryBatch({ store: s, batchId: 'b2', items: [item(300 * MB)], cfg: cfg() }); // lote novo cobra
  assert.equal(s.videos.get('F1').minutesDelivered, 60);
});

test('saldo insuficiente: cobra só o que tem, nunca fica negativo, e informa o parcial', () => {
  const { s, u } = setup(0.005);
  const r = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(600 * MB)], cfg: cfg() });
  assert.equal(r.results[0].chargedUsd, 0.005);
  assert.equal(r.results[0].reason, 'partial');
  assert.equal(u.balance, 0);
  // minutos contados só na proporção cobrada
  assert.ok(Math.abs(s.videos.get('F1').minutesDelivered - 60 * (0.005 / 0.018)) < 1e-6);
});

test('teto diário por dono limita o gasto entre lotes do mesmo dia', () => {
  const { s, u } = setup(10);
  const c = cfg({ dailyCapUsd: 0.02 });
  chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(600 * MB)], cfg: c });            // 0,018
  const r = chargeDeliveryBatch({ store: s, batchId: 'b2', items: [item(600 * MB)], cfg: c });  // só cabe 0,002
  assert.equal(r.results[0].chargedUsd, 0.002);
  assert.equal(u.balance, 10 - 0.02);
});

test('arquivo que não é vídeo, ou bytes 0, não cobra', () => {
  const { s, u } = setup();
  const r = chargeDeliveryBatch({ store: s, batchId: 'b1', items: [item(5 * MB, 'IMG'), item(0)], cfg: cfg() });
  assert.deepEqual(r.results.map((x) => [x.chargedUsd, x.reason]), [[0, 'not-billable'], [0, 'not-billable']]);
  assert.equal(u.balance, 10);
});

test('vídeo sem duração cai no bitrate de referência (2.500 kbps)', () => {
  const v = { sizeBytes: 100 * MB, durationSeconds: null };
  assert.equal(minutesForBytes(v, 18_750_000, cfg()), 1); // 18,75 MB = 1 min a 2.500 kbps
});

test('dois donos no mesmo lote: cada um paga só o seu', () => {
  const { s, u } = setup(10);
  const u2 = addUser(s); s.credit(u2.userId, 10, 'seed2');
  s.videos.set('F2', { fileId: 'F2', userId: u2.userId, sizeBytes: 600 * MB, durationSeconds: 3600, minutesDelivered: 0 });
  chargeDeliveryBatch({ store: s, batchId: 'b1', items: [{ domain: 'x', files: { F1: 600 * MB, F2: 300 * MB } }], cfg: cfg() });
  assert.equal(u.balance, 10 - 0.018);
  assert.equal(u2.balance, 10 - 0.009);
});

test('entrada inválida é recusada (400) e não toca no saldo', () => {
  const { s, u } = setup();
  for (const args of [
    { batchId: '../x', items: [] }, { batchId: 'b', items: 'x' },
    { batchId: 'b', items: [{ files: { F1: -5 } }] }, { batchId: 'b', items: [{ files: { F1: 1.5 } }] }, { batchId: 'b', items: [{}] },
  ]) assert.throws(() => chargeDeliveryBatch({ store: s, ...args, cfg: cfg() }), (e) => e.status === 400);
  assert.equal(u.balance, 10);
});
