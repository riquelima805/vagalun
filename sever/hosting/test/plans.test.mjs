import test from 'node:test';
import assert from 'node:assert/strict';
import { PLANS, planPriceUsdPerDay, getPlan } from '../plans.js';
import { createSolPriceFeed, usdToSol, PriceUnavailableError } from '../solPrice.js';

test('planos em USD; free usável e nunca paga', () => {
  assert.deepEqual(Object.values(PLANS).map((p) => p.priceUsd), [0, 1, 2, 6]);
  assert.equal(planPriceUsdPerDay('free'), 0);
  assert.ok(Math.abs(planPriceUsdPerDay('business') - 0.2) < 1e-12);
  assert.ok(PLANS.free.storageMB >= 100 && PLANS.free.trafficMB >= 2000 && PLANS.free.maxSites >= 2);
  assert.equal(getPlan({ plan: 'starter' }).name, 'Basic');       // alias antigo
  assert.equal(getPlan({ plan: 'zzz' }).name, 'Free');
});

test('usdToSol arredonda pra cima em 6 casas', () => {
  assert.equal(usdToSol(20, 100), 0.2);
  assert.equal(usdToSol(1, 3), 0.333334);
});

const res = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

test('cotação: usa a 1ª fonte, cacheia, cai pra 2ª fonte', async () => {
  let t = 0; const calls = [];
  const feed = createSolPriceFeed({ now: () => t, log: () => {}, fallbackUsd: null,
    fetchImpl: async (url) => { calls.push(url); return url.includes('coingecko') ? res({}, false) : res({ data: { amount: '150.5' } }); } });
  assert.equal(await feed.getSolUsd(), 150.5);
  const n = calls.length;
  assert.equal(await feed.getSolUsd(), 150.5);
  assert.equal(calls.length, n, 'segunda chamada vem do cache');
});

test('cotação: rejeita valor implausível; usa cache velho por um tempo; depois recusa', async () => {
  let t = 0; let up = true;
  const feed = createSolPriceFeed({ now: () => t, log: () => {}, fallbackUsd: null,
    fetchImpl: async () => (up ? res({ solana: { usd: 120 } }) : res({ solana: { usd: 0.0001 } })) });
  assert.equal(await feed.getSolUsd(), 120);
  up = false; t = 5 * 60_000;            // fonte devolve lixo; cache de 5 min ainda vale
  assert.equal(await feed.getSolUsd(), 120);
  t = 20 * 60_000;                        // cache velho demais
  await assert.rejects(feed.getSolUsd(), PriceUnavailableError);
});

test('cotação: SOL_USD_FALLBACK só é usado se configurado', async () => {
  const dead = async () => { throw new Error('sem rede'); };
  await assert.rejects(createSolPriceFeed({ fetchImpl: dead, log: () => {}, fallbackUsd: null }).getSolUsd(), PriceUnavailableError);
  assert.equal(await createSolPriceFeed({ fetchImpl: dead, log: () => {}, fallbackUsd: 90 }).getSolUsd(), 90);
});
