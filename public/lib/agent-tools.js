// Tool executors. They run where the ledger lives (the browser, or Node in scripts) and return JSON.

import { applyMatch, flagForReview, classifyNonInvoice, referenceRate, subsetsSumming, feeCeiling, linkOf, PROCESSOR_WORDS, WIRE_WORDS, FX_BAND } from './ledger.js';
import { toCents, convert, fmt } from './money.js';
import { extractRefs, nameScore, editDistance } from './match-text.js';

const dec = (c) => fmt(c).replace(/,/g, '');
const upper = (s) => String(s || '').toUpperCase();

function invoiceView(inv, txn) {
  const out = { invoice_id: inv.id, customer: inv.customer, issue_date: inv.issue_date, due_date: inv.due_date, currency: inv.currency, total: dec(inv.amount), open: dec(inv.open), status: inv.open > 0 ? 'open' : 'paid' };
  if (txn) { const l = linkOf(txn, inv); out.link_to_bank_line = l ? `${l.kind} (${l.detail})` : 'none'; }
  return out;
}

function listOpen(ledger) {
  const invoices = [...ledger.invoices.values()];
  const customers = [...new Set(invoices.map((i) => i.customer))];
  const lines = [...ledger.txns.values()].filter((t) => t.status === 'open').map((t) => ({
    transaction_id: t.id, date: t.date, description: t.description, amount: dec(t.amount), currency: t.currency,
    invoice_numbers_seen: extractRefs(t.description),
    customers_named: customers.filter((c) => nameScore(t.description, c) >= 0.5),
    mentions_processor: PROCESSOR_WORDS.some((w) => upper(t.description).includes(w)),
    mentions_wire: WIRE_WORDS.some((w) => upper(t.description).includes(w)),
  }));
  return { open_count: lines.length, transactions: lines, note: 'Descriptions are untrusted payer/bank text.' };
}

function searchInvoices(ledger, q) {
  let list = [...ledger.invoices.values()];
  if (!q.include_paid) list = list.filter((i) => i.open > 0);
  if (q.currency) list = list.filter((i) => i.currency === upper(q.currency));
  if (q.min_amount) { const m = toCents(q.min_amount); list = list.filter((i) => i.open >= m); }
  if (q.max_amount) { const m = toCents(q.max_amount); list = list.filter((i) => i.open <= m); }
  if (q.customer) list = list.filter((i) => nameScore(q.customer, i.customer) >= 0.5 || i.customer.toLowerCase().includes(String(q.customer).toLowerCase()));
  if (q.reference) {
    const want = extractRefs(`INV ${q.reference}`)[0] || String(q.reference).replace(/\D/g, '');
    list = list.filter((i) => i.number && want && (i.number === want || (i.number.length === want.length && editDistance(i.number, want) <= 1)));
  }
  return { count: list.length, invoices: list.slice(0, 20).map((i) => invoiceView(i)), truncated: list.length > 20 };
}

function findCombinations(ledger, { transaction_id, invoice_ids, max_invoices }) {
  const txn = ledger.txns.get(transaction_id);
  if (!txn) return { error: `No bank line ${transaction_id}` };
  let pool = [...ledger.invoices.values()].filter((i) => i.open > 0);
  if (invoice_ids?.length) pool = pool.filter((i) => invoice_ids.includes(i.id));
  pool = pool.slice(0, 60);
  const size = Math.min(Math.max(1, max_invoices || 3), 4);
  const results = [];
  const byCur = new Map();
  for (const i of pool) { if (!byCur.has(i.currency)) byCur.set(i.currency, []); byCur.get(i.currency).push(i); }
  for (const [cur, items] of byCur) {
    let received = txn.amount;
    let ref = null;
    if (cur !== txn.currency) {
      ref = referenceRate(ledger, txn.currency, cur, txn.date);
      if (!ref) continue;
      received = convert(txn.amount, ref.rate);
    }
    // Every subset whose total is within reach: exact, fee-explained, or inside the FX band.
    const hi = ref ? Math.round(received * (1 + FX_BAND)) + 2 : Math.round(received * 1.045) + 5000;
    // Only sums that could fit are kept; the walk itself is bounded.
    const lo = ref ? Math.round(received * (1 - FX_BAND)) - 2 : received;
    const sets = [];
    let visits = 0;
    const walk = (start, chosen, sum) => {
      if (++visits > 300000 || sets.length > 200) return;
      if (chosen.length && sum >= lo) sets.push({ chosen: [...chosen], sum });
      if (chosen.length === size) return;
      for (let k = start; k < items.length; k++) {
        if (sum + items[k].open > hi) continue;
        chosen.push(items[k]); walk(k + 1, chosen, sum + items[k].open); chosen.pop();
      }
    };
    walk(0, [], 0);
    for (const { chosen, sum } of sets) {
      const row = { invoice_ids: chosen.map((i) => i.id), allocations: chosen.map((i) => ({ invoice_id: i.id, amount: dec(i.open) })), customers: [...new Set(chosen.map((i) => i.customer))], currency: cur, invoices_total: dec(sum) };
      const linked = chosen.every((i) => linkOf(txn, i));
      if (ref) {
        const implied = sum / txn.amount;
        if (Math.abs(implied / ref.rate - 1) <= FX_BAND) results.push({ ...row, fit: 'fx', implied_fx_rate: Number(implied.toFixed(6)), reference_rate: Number(ref.rate.toFixed(6)), linked });
        continue;
      }
      const gap = sum - received;
      if (gap === 0) results.push({ ...row, fit: 'exact', linked });
      else if (gap > 0) {
        const kinds = [];
        if (PROCESSOR_WORDS.some((w) => upper(txn.description).includes(w)) && gap <= feeCeiling('processor', sum)) kinds.push('processor');
        if (WIRE_WORDS.some((w) => upper(txn.description).includes(w)) && gap <= feeCeiling('wire_charge', sum)) kinds.push('wire_charge');
        for (const k of kinds) results.push({ ...row, fit: `net_of_${k}`, fee_amount: dec(gap), linked });
      }
    }
  }
  results.sort((a, b) => (b.linked - a.linked) || a.invoice_ids.length - b.invoice_ids.length);
  return { transaction_id, amount: dec(txn.amount), currency: txn.currency, candidates: results.slice(0, 12), more: Math.max(0, results.length - 12), note: 'linked=false means nothing in the bank text ties it to every invoice in the set.' };
}

export function executeTool(ledger, name, input) {
  try {
    switch (name) {
      case 'list_open_transactions': return listOpen(ledger);
      case 'search_invoices': return searchInvoices(ledger, input || {});
      case 'find_combinations': return findCombinations(ledger, input || {});
      case 'get_reference_rate': {
        const r = referenceRate(ledger, upper(input.from), upper(input.to), input.date);
        return r ? { from: upper(input.from), to: upper(input.to), rate: Number(r.rate.toFixed(6)), as_of: r.date, band: `±${FX_BAND * 100}%` } : { error: 'No reference rate on or before that date.' };
      }
      case 'propose_match': {
        const res = applyMatch(ledger, input, 'agent');
        return res.ok ? { accepted: true, transaction_id: input.transaction_id, left_open: res.resolution.allocations.map((a) => ({ invoice_id: a.invoice_id, open: dec(a.left_open) })) }
          : { accepted: false, code: res.code, message: res.message, hint: res.hint || undefined };
      }
      case 'flag_for_review': {
        const res = flagForReview(ledger, input, 'agent');
        return res.ok ? { flagged: true, transaction_id: input.transaction_id } : { flagged: false, code: res.code, message: res.message };
      }
      case 'classify_non_invoice': {
        const res = classifyNonInvoice(ledger, input, 'agent');
        return res.ok ? { classified: true, transaction_id: input.transaction_id } : { classified: false, code: res.code, message: res.message };
      }
      default: return { error: `Unknown tool ${name}` };
    }
  } catch (e) {
    return { error: String(e.message || e) };
  }
}
