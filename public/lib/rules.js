// Deterministic first pass. Books only the obvious lines, through the same gate as the agent,
// so the model spends tokens on the residue only.

import { applyMatch } from './ledger.js';
import { extractRefs, nameScore } from './match-text.js';
import { fmt } from './money.js';

const dec = (cents) => fmt(cents).replace(/,/g, '');

export function runRules(ledger) {
  const booked = [];
  const openInvoices = () => [...ledger.invoices.values()].filter((i) => i.open > 0);
  for (const txn of ledger.txns.values()) {
    if (txn.status !== 'open') continue;
    const sameCur = openInvoices().filter((i) => i.currency === txn.currency);
    const refs = extractRefs(txn.description);

    // 1. Every referenced invoice is open, same currency, and together they equal the amount.
    let proposal = null;
    if (refs.length) {
      const hits = sameCur.filter((i) => i.number && refs.includes(i.number));
      if (hits.length === refs.length && hits.reduce((s, i) => s + i.open, 0) === txn.amount) {
        proposal = {
          transaction_id: txn.id,
          allocations: hits.map((i) => ({ invoice_id: i.id, amount: dec(i.open) })),
          evidence: [{ source: 'bank_description', quote: txn.description }],
          rationale: `Invoice number${hits.length > 1 ? 's' : ''} ${hits.map((i) => i.number).join(', ')} in the description and the amount equals the open balance.`,
        };
      }
    } else {
      // 2. No reference: exactly one invoice of a named customer has this exact open balance.
      const hits = sameCur.filter((i) => i.open === txn.amount && nameScore(txn.description, i.customer) >= 0.5);
      if (hits.length === 1) {
        proposal = {
          transaction_id: txn.id,
          allocations: [{ invoice_id: hits[0].id, amount: dec(hits[0].open) }],
          evidence: [{ source: 'bank_description', quote: txn.description }],
          rationale: `Customer name matches ${hits[0].customer} and the amount equals the only open invoice with that balance.`,
        };
      }
    }
    if (proposal) {
      const res = applyMatch(ledger, proposal, 'rules');
      if (res.ok) booked.push(txn.id);
    }
  }
  return booked;
}
