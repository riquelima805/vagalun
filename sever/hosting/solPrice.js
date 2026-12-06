// Cotação SOL/USD para converter o valor em dólar de uma recarga no valor em SOL a pagar.
// A cotação é TRAVADA no pedido (fica em payment.solUsdRate): o saldo creditado é o USD combinado,
// não importa quanto o SOL oscile até a pessoa pagar (pedido pendente expira em 24 h).
//
// Segurança do dinheiro: se nenhuma fonte responde (e não há cache recente nem SOL_USD_FALLBACK),
// NÃO cria pedido — melhor um 503 do que vender saldo por uma cotação chutada.

export class PriceUnavailableError extends Error {
  constructor(msg = 'Cotação do SOL indisponível no momento. Tente novamente em instantes.') { super(msg); this.name = 'PriceUnavailableError'; }
}

const SOURCES = [
  { name: 'coingecko', url: 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', pick: (j) => j?.solana?.usd },
  { name: 'coinbase',  url: 'https://api.coinbase.com/v2/prices/SOL-USD/spot',                           pick: (j) => Number(j?.data?.amount) },
];

export function createSolPriceFeed({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  ttlMs = 60_000,                 // reaproveita a cotação por 1 min
  maxStaleMs = 15 * 60_000,       // se as APIs caírem, aceita cotação de até 15 min
  fallbackUsd = Number(process.env.SOL_USD_FALLBACK) || null, // só pra dev/devnet; em produção deixe vazio
  minUsd = 1, maxUsd = 100_000,   // fora disso é resposta quebrada, não cotação
  log = console.warn,
} = {}) {
  let cache = null; // { price, at }

  async function fetchFresh() {
    for (const s of SOURCES) {
      try {
        const res = await fetchImpl(s.url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`status ${res.status}`);
        const price = Number(s.pick(await res.json()));
        if (!Number.isFinite(price) || price < minUsd || price > maxUsd) throw new Error(`valor implausível (${price})`);
        return price;
      } catch (e) {
        log(`[solPrice] ${s.name} falhou: ${e.message}`);
      }
    }
    return null;
  }

  async function getSolUsd() {
    const t = now();
    if (cache && t - cache.at < ttlMs) return cache.price;
    const price = await fetchFresh();
    if (price) { cache = { price, at: t }; return price; }
    if (cache && t - cache.at < maxStaleMs) { log('[solPrice] usando cotação em cache (fontes fora do ar)'); return cache.price; }
    if (fallbackUsd) { log(`[solPrice] usando SOL_USD_FALLBACK=${fallbackUsd}`); return fallbackUsd; }
    throw new PriceUnavailableError();
  }

  return { getSolUsd };
}

/** USD -> SOL, arredondado PRA CIMA em 6 casas (quem paga nunca fica devendo por arredondamento). */
export function usdToSol(usd, solUsd) {
  return Math.ceil((usd / solUsd) * 1e6) / 1e6;
}
