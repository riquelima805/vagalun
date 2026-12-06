// Planos e preços. Fonte única: usada pelo servidor web, pelo store (SQLite) e pelo worker de cobrança.
//
// MOEDA ÚNICA: USD. Preço do plano, saldo, recarga e débito diário são todos em dólar.
// SOL aparece só na hora de PAGAR (a recarga é convertida pela cotação do momento — ver solPrice.js).

// priceUsd = por mês. storageMB / trafficMB (tráfego por mês, zera todo mês).
export const PLANS = {
  // Free "usável": site pequeno de verdade (portfólio, blog, landing) sem precisar pagar nada.
  free:     { name: 'Free',     priceUsd: 0, storageMB: 100,   trafficMB: 2000,   maxSites: 2  },
  basic:    { name: 'Basic',    priceUsd: 1, storageMB: 500,   trafficMB: 5000,   maxSites: 3  },
  pro:      { name: 'Pro',      priceUsd: 2, storageMB: 2000,  trafficMB: 20000,  maxSites: 10 },
  business: { name: 'Business', priceUsd: 6, storageMB: 10000, trafficMB: 100000, maxSites: 50 },
};

// Nomes antigos de plano que já foram gravados no banco mas não existem mais em PLANS.
export const PLAN_ALIASES = { starter: 'basic' };

export function getPlan(user) {
  const key = PLAN_ALIASES[user?.plan] || user?.plan;
  return PLANS[key] || PLANS.free;
}

// Custo diário em USD (mês = 30 dias). Free não cobra.
export function planPriceUsdPerDay(planKey) {
  const key = PLAN_ALIASES[planKey] || planKey;
  const plan = PLANS[key];
  if (!plan || plan.priceUsd <= 0) return 0;
  return plan.priceUsd / 30;
}

// Limites de recarga (USD) — valem para Solana e Stripe.
export const MIN_RECHARGE_USD = Number(process.env.MIN_RECHARGE_USD) || 1;
export const MAX_RECHARGE_USD = Number(process.env.MAX_RECHARGE_USD) || 5000;
