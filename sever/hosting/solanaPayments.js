// Verificação on-chain dos pagamentos Solana e reconciliação dos pendentes.
// Usado pelo worker (varredura periódica) e pelo web (checagem sob demanda quando a pessoa clica
// "já paguei"). As duas chamadas são seguras ao mesmo tempo: quem confirma de verdade é
// store.completeSolanaPayment(), uma transação com "claim" condicional (status = 'pending').
import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

export const SOLANA_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000; // não fica checando pagamento pendente com mais de 1 dia

export function createSolanaVerifier({ store, rpcUrl, log = console.log, connection }) {
  const conn = connection || new Connection(rpcUrl, 'confirmed');

  // Procura, pela reference key, uma transação confirmada que pagou o valor certo ao recipient.
  // Retorna { ...payment, confirmed } — o `payment` devolvido é sempre o estado atual do banco.
  async function checkAndConfirm(payment) {
    if (payment.status === 'completed') return { ...payment, confirmed: true };

    const sigs = await conn.getSignaturesForAddress(new PublicKey(payment.reference), { limit: 10 });
    for (const sigInfo of sigs) {
      if (sigInfo.err) continue;
      const tx = await conn.getParsedTransaction(sigInfo.signature, { maxSupportedTransactionVersion: 0 });
      if (!tx || !tx.meta || tx.meta.err) continue;

      const idx = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey.toBase58() === payment.recipient);
      if (idx === -1) continue;

      const paidSol = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) / LAMPORTS_PER_SOL;
      if (paidSol + 1e-6 < payment.solanaAmount) continue; // tolerância de arredondamento

      let res;
      try {
        res = store.completeSolanaPayment(payment.id, sigInfo.signature);
      } catch (e) {
        // Ex.: a mesma assinatura já confirmou outro pagamento (índice UNIQUE). Não credita; tenta a próxima.
        log(`[solana] pagamento ${payment.id}: não confirmado com ${sigInfo.signature}: ${e.message}`);
        continue;
      }
      if (res.applied) log(`✅ [solana] pagamento ${payment.id} confirmado (user ${res.payment.userId}, crédito US$ ${res.credit})`);
      return { ...store.getPayment(payment.id), confirmed: true };
    }
    return { ...payment, confirmed: false };
  }

  // Varre os pendentes. Um erro de RPC num pagamento não derruba o ciclo nem trava os outros.
  async function reconcilePending({ delayMs = 500, shouldStop = () => false } = {}) {
    const pending = store.listPendingPayments({ method: 'solana', maxAgeMs: SOLANA_PENDING_MAX_AGE_MS });
    let confirmed = 0;
    for (const p of pending) {
      if (shouldStop()) break;
      try {
        if ((await checkAndConfirm(p)).confirmed) confirmed++;
      } catch (e) {
        log(`⚠️ [solana] falha ao checar pagamento ${p.id}: ${e.message}`);
      }
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); // evita estourar rate limit do RPC público
    }
    return { checked: pending.length, confirmed };
  }

  return { checkAndConfirm, reconcilePending };
}
