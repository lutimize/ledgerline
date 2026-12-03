// The ledger: bank lines, open invoices, reference FX rates, and the one gate
// (checkMatch) that every booking has to pass, whether rules or the agent proposed it.

import { parseCsv } from './csv.js';
import { toCents, convert, fmt } from './money.js';
import { nameScore, extractRefs, invoiceNumber, editDistance, containsQuote } from './match-text.js';

export const PROCESSOR_WORDS = ['STRIPE', 'PAYPAL', 'SQUARE', 'ADYEN', 'WISE', 'GOCARDLESS', 'SUMUP'];
export const WIRE_WORDS = ['WIRE', 'SWIFT', 'INTL', 'SEPA'];
export const FX_BAND = 0.02;          // implied rate may differ from the reference rate by 2%
export const PROCESSOR_FEE_MAX = { pct: 0.04, fixed: 50 };   // 4% + 0.50
export const WIRE_FEE_MAX = 4000;     // 40.00 in invoice currency
export const NAME_LINK = 0.5;
export const MAX_ALLOCATIONS = 6;

export class LoadError extends Error {
  constructor(problems) {
    super(problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''));
    this.problems = problems;
  }
}

function need(rows, cols, label, problems) {
  if (!rows.length) { problems.push(`${label}: no rows`); return false; }
  const missing = cols.filter((c) => !(c in rows[0]));
  if (missing.length) { problems.push(`${label}: missing column(s) ${missing.join(', ')}`); return false; }
  return true;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CUR = /^[A-Z]{3}$/;

export function loadLedger({ bankCsv, invoicesCsv, fxCsv = '' }) {
  const problems = [];
  const bank = parseCsv(bankCsv);
  const inv = parseCsv(invoicesCsv);
  const fx = fxCsv ? parseCsv(fxCsv) : [];
  const okBank = need(bank, ['id', 'date', 'description', 'amount', 'currency'], 'bank.csv', problems);
  const okInv = need(inv, ['invoice_id', 'customer', 'issue_date', 'amount', 'currency'], 'invoices.csv', problems);
  if (fx.length) need(fx, ['date', 'from', 'to', 'rate'], 'fx.csv', problems);
  if (!okBank || !okInv) throw new LoadError(problems);

  const txns = new Map();
  for (const r of bank) {
    const where = `bank.csv row ${r._row}`;
    try {
      if (!r.id) throw new Error('empty id');
      if (txns.has(r.id)) throw new Error(`duplicate id ${r.id}`);
      if (!DATE.test(r.date)) throw new Error(`date must be YYYY-MM-DD, got "${r.date}"`);
      const currency = r.currency.toUpperCase();
      if (!CUR.test(currency)) throw new Error(`bad currency "${r.currency}"`);
      const amount = toCents(r.amount);
      if (amount === 0) throw new Error('zero amount');
      txns.set(r.id, {
        id: r.id, date: r.date, description: r.description.slice(0, 300), amount, currency,
        status: amount > 0 ? 'open' : 'outflow', resolution: null,
      });
    } catch (e) { problems.push(`${where}: ${e.message}`); }
  }

  const invoices = new Map();
  for (const r of inv) {
    const where = `invoices.csv row ${r._row}`;
    try {
      if (!r.invoice_id) throw new Error('empty invoice_id');
      if (invoices.has(r.invoice_id)) throw new Error(`duplicate invoice_id ${r.invoice_id}`);
      if (!DATE.test(r.issue_date)) throw new Error(`issue_date must be YYYY-MM-DD, got "${r.issue_date}"`);
      const currency = r.currency.toUpperCase();
      if (!CUR.test(currency)) throw new Error(`bad currency "${r.currency}"`);
      const amount = toCents(r.amount);
      if (amount <= 0) throw new Error('invoice amount must be positive');
      const paid = r.amount_paid ? toCents(r.amount_paid) : 0;
      if (paid < 0 || paid > amount) throw new Error('amount_paid out of range');
      invoices.set(r.invoice_id, {
        id: r.invoice_id, customer: r.customer.slice(0, 120), issue_date: r.issue_date, due_date: r.due_date || '',
        amount, currency, open: amount - paid, number: invoiceNumber(r.invoice_id),
      });
    } catch (e) { problems.push(`${where}: ${e.message}`); }
  }

  const rates = [];
  for (const r of fx) {
    const rate = Number(r.rate);
    if (!DATE.test(r.date) || !CUR.test(r.from?.toUpperCase()) || !CUR.test(r.to?.toUpperCase()) || !(rate > 0)) {
      problems.push(`fx.csv row ${r._row}: needs date, from, to, positive rate`);
      continue;
    }
    rates.push({ date: r.date, from: r.from.toUpperCase(), to: r.to.toUpperCase(), rate });
  }
  if (problems.length) throw new LoadError(problems);
  return { txns, invoices, rates, events: [], seq: 0 };
}

// Reference rate: 1 unit of `from` = rate units of `to`, latest on or before `date`.
export function referenceRate(ledger, from, to, date) {
  if (from === to) return { rate: 1, date };
  let best = null;
  for (const r of ledger.rates) {
    if (r.date > date) continue;
    let rate = null;
    if (r.from === from && r.to === to) rate = r.rate;
    else if (r.from === to && r.to === from) rate = 1 / r.rate;
    if (rate && (!best || r.date > best.date)) best = { rate, date: r.date };
  }
  return best;
}

function hasWord(text, words) {
  const up = String(text).toUpperCase();
  return words.some((w) => new RegExp(`\\b${w}\\b`).test(up));
}

export function feeCeiling(source, grossCents) {
  if (source === 'processor') return Math.round(grossCents * PROCESSOR_FEE_MAX.pct) + PROCESSOR_FEE_MAX.fixed;
  if (source === 'wire_charge') return WIRE_FEE_MAX;
  return 0;
}

// How a bank line links to an invoice: by an invoice number in the text (exact or one typo away),
// or by the customer's name.
export function linkOf(txn, invoice) {
  const refs = extractRefs(txn.description);
  if (invoice.number && refs.includes(invoice.number)) return { kind: 'reference', detail: invoice.number };
  if (invoice.number) {
    const near = refs.find((r) => r.length === invoice.number.length && editDistance(r, invoice.number) === 1);
    if (near) return { kind: 'reference_typo', detail: `${near}≈${invoice.number}` };
  }
  const score = nameScore(txn.description, invoice.customer);
  if (score >= NAME_LINK) return { kind: 'name', detail: score.toFixed(2) };
  return null;
}

const dec2 = (c) => fmt(c).replace(/,/g, '');

function err(code, message, hint = '') {
  return { ok: false, code, message, hint };
}

// Subsets of `items` (size 1..maxSize) whose open balances sum to `target` exactly.
export function subsetsSumming(items, target, maxSize, limit = 50) {
  const out = [];
  const sorted = [...items].sort((a, b) => b.open - a.open);
  const walk = (start, chosen, sum) => {
    if (out.length >= limit) return;
    if (sum === target && chosen.length) { out.push([...chosen]); return; }
    if (chosen.length === maxSize) return;
    for (let i = start; i < sorted.length; i++) {
      if (sum + sorted[i].open > target) continue;
      chosen.push(sorted[i]);
      walk(i + 1, chosen, sum + sorted[i].open);
      chosen.pop();
    }
  };
  walk(0, [], 0);
  return out;
}

// The gate. Returns { ok: true, plan } or { ok: false, code, message, hint }.
export function checkMatch(ledger, p) {
  const txn = ledger.txns.get(p.transaction_id);
  if (!txn) return err('TXN_NOT_FOUND', `No bank line ${p.transaction_id}.`);
  if (txn.status !== 'open') return err('TXN_NOT_OPEN', `${txn.id} is already ${txn.status}.`);
  const allocs = Array.isArray(p.allocations) ? p.allocations : [];
  if (!allocs.length) return err('NO_ALLOCATIONS', 'A match needs at least one invoice allocation.');
  if (allocs.length > MAX_ALLOCATIONS) return err('TOO_MANY_ALLOCATIONS', `At most ${MAX_ALLOCATIONS} invoices per bank line.`);

  const seen = new Set();
  const rows = [];
  for (const a of allocs) {
    const inv = ledger.invoices.get(a.invoice_id);
    if (!inv) return err('INVOICE_NOT_FOUND', `No invoice ${a.invoice_id}.`);
    if (seen.has(inv.id)) return err('DUPLICATE_ALLOCATION', `${inv.id} appears twice.`);
    seen.add(inv.id);
    if (inv.open <= 0) {
      return err('INVOICE_NOT_OPEN', `${inv.id} has no open balance (already paid).`,
        'If this bank line pays an invoice that is already settled, it may be a duplicate payment: flag it for review.');
    }
    let cents;
    try { cents = toCents(a.amount); } catch { return err('BAD_AMOUNT', `Allocation amount for ${inv.id} is not a valid amount.`, `Use a decimal string such as "${dec2(inv.open)}" (its open balance).`); }
    if (cents <= 0) return err('BAD_AMOUNT', `Allocation for ${inv.id} must be positive.`);
    if (cents > inv.open) return err('OVER_ALLOCATION', `${inv.id} has ${fmt(inv.open, inv.currency)} open; cannot allocate ${fmt(cents, inv.currency)}.`);
    if (cents < inv.open && !p.partial) {
      return err('PARTIAL_NOT_DECLARED', `${fmt(cents)} is less than ${inv.id}'s open ${fmt(inv.open)}. Set partial=true only if the bank line shows a part payment.`);
    }
    rows.push({ inv, cents });
  }
  const invCur = rows[0].inv.currency;
  if (rows.some((r) => r.inv.currency !== invCur)) return err('MIXED_CURRENCIES', 'All invoices in one match must share a currency.');
  const allocated = rows.reduce((s, r) => s + r.cents, 0);

  // Currency.
  let received = txn.amount;
  let fxRate = null;
  let ref = null;
  if (txn.currency !== invCur) {
    ref = referenceRate(ledger, txn.currency, invCur, txn.date);
    if (!ref) return err('FX_NO_REFERENCE', `No reference ${txn.currency}->${invCur} rate on or before ${txn.date}.`, 'Flag for review.');
    fxRate = Number(p.fx_rate);
    if (!(fxRate > 0)) return err('FX_REQUIRED', `${txn.id} is in ${txn.currency} but the invoices are in ${invCur}: give fx_rate (${invCur} per 1 ${txn.currency}).`, `Reference rate ${ref.rate.toFixed(6)} (${ref.date}).`);
    if (Math.abs(fxRate / ref.rate - 1) > FX_BAND) {
      return err('FX_RATE_OUT_OF_BAND', `fx_rate ${fxRate} is more than ${FX_BAND * 100}% from the reference ${ref.rate.toFixed(6)} (${ref.date}).`);
    }
    received = convert(txn.amount, fxRate);
  } else if (p.fx_rate != null && Number(p.fx_rate) !== 1) {
    return err('FX_NOT_ALLOWED', 'Bank line and invoices share a currency; fx_rate must be null.');
  }

  // Fees deducted before the money reached the bank.
  let fee = 0;
  const source = p.fee_source || 'none';
  if (p.fee_amount != null && p.fee_amount !== '' && Number(p.fee_amount) !== 0) {
    try { fee = toCents(p.fee_amount); } catch { return err('BAD_AMOUNT', 'fee_amount is not a valid amount.'); }
  }
  if (fee < 0) return err('BAD_AMOUNT', 'fee_amount cannot be negative.');
  if (fee > 0) {
    if (source === 'processor' && !hasWord(txn.description, PROCESSOR_WORDS)) {
      return err('FEE_NOT_JUSTIFIED', `A processor fee needs a processor (${PROCESSOR_WORDS.join('/')}) in the bank description.`);
    }
    if (source === 'wire_charge' && !hasWord(txn.description, WIRE_WORDS)) {
      return err('FEE_NOT_JUSTIFIED', `A wire charge needs ${WIRE_WORDS.join('/')} in the bank description.`);
    }
    if (source !== 'processor' && source !== 'wire_charge') return err('FEE_NOT_JUSTIFIED', 'fee_source must be processor or wire_charge when fee_amount > 0.');
    const cap = feeCeiling(source, allocated);
    if (fee > cap) return err('FEE_TOO_LARGE', `Fee ${fmt(fee)} is above the ${source} ceiling ${fmt(cap)} for ${fmt(allocated)}.`);
  }

  const tolerance = fxRate ? 2 : 0;
  const diff = allocated - fee - received;
  if (Math.abs(diff) > tolerance) {
    return err('SUM_MISMATCH',
      `Allocations ${fmt(allocated, invCur)} minus fee ${fmt(fee)} = ${fmt(allocated - fee)}, but the bank line brings ${fmt(received, invCur)}${fxRate ? ` at ${fxRate}` : ''} (off by ${fmt(diff)}).`);
  }

  // Identity: every invoice must be linked to this bank line.
  const links = rows.map((r) => ({ id: r.inv.id, link: linkOf(txn, r.inv) }));
  const unlinked = links.filter((l) => !l.link);
  if (unlinked.length) {
    return err('IDENTITY_UNPROVEN', `Nothing in "${txn.description}" links it to ${unlinked.map((l) => l.id).join(', ')} (no invoice number, customer name not found).`, 'Flag for review instead of guessing.');
  }
  const customers = new Set(rows.map((r) => r.inv.customer));
  const allByRef = links.every((l) => l.link.kind !== 'name');
  if (customers.size > 1 && !allByRef) return err('MIXED_CUSTOMERS', 'Invoices from several customers need an invoice number for each in the bank description.');

  // Evidence must be real text from the named source.
  const evidence = Array.isArray(p.evidence) ? p.evidence : [];
  if (!evidence.length) return err('NO_EVIDENCE', 'Quote at least one piece of evidence.');
  for (const e of evidence) {
    const src = e.source === 'invoice' ? ledger.invoices.get(e.invoice_id) : txn;
    const text = e.source === 'invoice' ? (src ? `${src.id} ${src.customer}` : '') : txn.description;
    if (!containsQuote(text, e.quote)) return err('EVIDENCE_NOT_FOUND', `Quote "${String(e.quote).slice(0, 60)}" is not in ${e.source === 'invoice' ? e.invoice_id : txn.id}.`);
  }

  // Don't guess: a name-only link is ambiguous if another set of that customer's open invoices fits as well.
  if (!allByRef) {
    const pool = [...ledger.invoices.values()].filter((i) => i.open > 0 && i.currency === invCur && customers.has(i.customer));
    const chosen = [...seen].sort().join('|');
    if (p.partial) {
      if (pool.length > 1) return err('AMBIGUOUS', `A part payment with no invoice number cannot be pinned to one of ${pool.length} open invoices for ${[...customers][0]}.`, 'Flag for review.');
    } else {
      const alt = subsetsSumming(pool, allocated, Math.max(rows.length, 3), 20).find((s) => s.map((i) => i.id).sort().join('|') !== chosen);
      if (alt) return err('AMBIGUOUS', `Another set of open invoices (${alt.map((i) => i.id).join(', ')}) totals the same amount; the bank line does not say which.`, 'Flag for review.');
    }
  }

  return {
    ok: true,
    plan: {
      txn, rows, fee, fee_source: fee ? source : 'none', fxRate, reference: ref, received, invCur, links,
      partial: rows.some((r) => r.cents < r.inv.open),
    },
  };
}

function log(ledger, actor, kind, txnId, payload) {
  const ev = { seq: ++ledger.seq, actor, kind, txn: txnId, ...payload };
  ledger.events.push(ev);
  return ev;
}

export function applyMatch(ledger, proposal, actor) {
  const res = checkMatch(ledger, proposal);
  if (!res.ok) {
    log(ledger, actor, 'rejected', proposal.transaction_id, { code: res.code, message: res.message });
    return res;
  }
  const { txn, rows, fee, fee_source, fxRate, reference, links, partial } = res.plan;
  for (const r of rows) r.inv.open -= r.cents;
  txn.status = 'matched';
  txn.resolution = {
    actor,
    allocations: rows.map((r) => ({ invoice_id: r.inv.id, customer: r.inv.customer, amount: r.cents, currency: r.inv.currency, left_open: r.inv.open })),
    fee, fee_source, fx_rate: fxRate, reference_rate: reference?.rate ?? null, partial,
    links: links.map((l) => ({ invoice_id: l.id, kind: l.link.kind, detail: l.link.detail })),
    evidence: proposal.evidence || [],
    rationale: String(proposal.rationale || '').slice(0, 600),
  };
  log(ledger, actor, 'matched', txn.id, { invoices: rows.map((r) => r.inv.id), fee, fx_rate: fxRate, partial });
  return { ok: true, resolution: txn.resolution };
}

export const REVIEW_REASONS = ['duplicate_payment', 'overpayment', 'ambiguous', 'unknown_payer', 'no_fx_reference', 'needs_human', 'other'];
export const NON_INVOICE = ['interest', 'internal_transfer', 'tax_refund', 'loan', 'refund_from_supplier', 'owner_contribution', 'other'];

export function flagForReview(ledger, { transaction_id, reason, note }, actor) {
  const txn = ledger.txns.get(transaction_id);
  if (!txn) return err('TXN_NOT_FOUND', `No bank line ${transaction_id}.`);
  if (txn.status !== 'open') return err('TXN_NOT_OPEN', `${txn.id} is already ${txn.status}.`);
  if (!REVIEW_REASONS.includes(reason)) return err('BAD_REASON', `reason must be one of ${REVIEW_REASONS.join(', ')}.`);
  txn.status = 'review';
  txn.resolution = { actor, reason, note: String(note || '').slice(0, 600) };
  log(ledger, actor, 'review', txn.id, { reason });
  return { ok: true };
}

export function classifyNonInvoice(ledger, { transaction_id, category, note }, actor) {
  const txn = ledger.txns.get(transaction_id);
  if (!txn) return err('TXN_NOT_FOUND', `No bank line ${transaction_id}.`);
  if (txn.status !== 'open') return err('TXN_NOT_OPEN', `${txn.id} is already ${txn.status}.`);
  if (!NON_INVOICE.includes(category)) return err('BAD_CATEGORY', `category must be one of ${NON_INVOICE.join(', ')}.`);
  const refs = extractRefs(txn.description);
  const openRef = [...ledger.invoices.values()].find((i) => i.open > 0 && i.number && refs.includes(i.number));
  if (openRef) return err('REFERENCES_OPEN_INVOICE', `${txn.id} mentions open invoice ${openRef.id}; match it or flag it, do not classify it away.`);
  txn.status = 'non_invoice';
  txn.resolution = { actor, category, note: String(note || '').slice(0, 600) };
  log(ledger, actor, 'non_invoice', txn.id, { category });
  return { ok: true };
}

export function summary(ledger) {
  const s = { open: 0, matched: 0, review: 0, non_invoice: 0, outflow: 0, by_rules: 0, by_agent: 0, matched_cents: 0 };
  for (const t of ledger.txns.values()) {
    s[t.status]++;
    if (t.status === 'matched') {
      s.matched_cents += t.amount;
      if (t.resolution.actor === 'rules') s.by_rules++; else s.by_agent++;
    }
  }
  s.inflows = s.open + s.matched + s.review + s.non_invoice;
  return s;
}
