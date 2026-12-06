'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { createHttpMeter } = require('../httpMeter');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hm-'));
const fakeHosting = (impl) => { const calls = []; return { calls, async charge(id, items) { calls.push({ id, items }); return impl(id, items, calls); } }; };
const ok = (_id, items) => ({ results: items.map((i) => ({ domain: i.domain, requestedUsd: i.usd, chargedUsd: i.usd })) });

test('acumula bytes por arquivo, agrupa por domínio e manda lote ao hosting', async () => {
  const h = fakeHosting(ok);
  const m = createHttpMeter({ hosting: h, dir: tmp(), domainOfFile: (f) => (f === 'A' || f === 'B' ? 'd1' : 'd2') });
  m.record('A', 100); m.record('A', 50); m.record('B', 10); m.record('C', 5);
  m.record('X', 0); m.record('X', -3); m.record('X', 1.5); m.record(null, 9); // lixo é ignorado
  const r = await m.settleOnce();
  assert.equal(r.settled, 3);
  const items = h.calls[0].items;
  assert.deepEqual(items.map((i) => [i.domain, i.bytes, i.files]), [['d1', 160, { A: 150, B: 10 }], ['d2', 5, { C: 5 }]]);
  assert.equal(m.pendingBytes(), 0);
  assert.deepEqual(await m.settleOnce(), { settled: 0 }); // nada novo
});

test('hosting cai: a retentativa reusa o MESMO batchId e bytes novos esperam o próximo lote', async () => {
  let fail = true;
  const h = fakeHosting((id, items) => { if (fail) throw new Error('timeout'); return ok(id, items); });
  const m = createHttpMeter({ hosting: h, dir: tmp() });
  m.record('A', 100);
  await assert.rejects(() => m.settleOnce(), /timeout/);
  m.record('A', 7);                       // chega durante a queda: NÃO entra no lote pendente
  fail = false;
  await m.settleOnce();                   // retry
  assert.equal(h.calls[0].id, h.calls[1].id);
  assert.equal(h.calls[1].items[0].bytes, 100);
  await m.settleOnce();                   // agora os 7
  assert.equal(h.calls[2].items[0].bytes, 7);
  assert.notEqual(h.calls[2].id, h.calls[0].id);
});

test('o lote pendente sobrevive a um reinício do gateway (mesmo id)', async () => {
  const dir = tmp();
  const h1 = fakeHosting(() => { throw new Error('down'); });
  const m1 = createHttpMeter({ hosting: h1, dir });
  m1.record('A', 100); m1.save();
  await assert.rejects(() => m1.settleOnce());
  const h2 = fakeHosting(ok);
  const m2 = createHttpMeter({ hosting: h2, dir });        // "reiniciou"
  await m2.settleOnce();
  assert.equal(h2.calls[0].id, h1.calls[0].id);
});

test('bytes acumulados e ainda não liquidados também persistem ao salvar', async () => {
  const dir = tmp();
  const m1 = createHttpMeter({ hosting: null, dir });
  m1.record('A', 42); m1.save();
  const h = fakeHosting(ok);
  const m2 = createHttpMeter({ hosting: h, dir });
  await m2.settleOnce();
  assert.equal(h.calls[0].items[0].bytes, 42);
});

test('400 do hosting descarta o lote (não trava o medidor); 401/5xx mantêm', async () => {
  let status = 400;
  const h = fakeHosting(() => { throw Object.assign(new Error('x'), { status }); });
  const m = createHttpMeter({ hosting: h, dir: tmp() });
  m.record('A', 1);
  assert.ok((await m.settleOnce()).dropped);
  m.record('A', 1); status = 401;
  await assert.rejects(() => m.settleOnce());
  await assert.rejects(() => m.settleOnce());
  assert.equal(h.calls[1].id, h.calls[2].id);
});

test('sem hosting configurado não liquida nem perde bytes', async () => {
  const m = createHttpMeter({ hosting: null, dir: tmp() });
  m.record('A', 10);
  assert.ok((await m.settleOnce()).skipped);
  assert.equal(m.pendingBytes(), 10);
});
