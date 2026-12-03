import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadLedger, checkMatch, applyMatch, classifyNonInvoice, flagForReview, LoadError } from '../public/lib/ledger.js';
import { runRules } from '../public/lib/rules.js';
import { toCents } from '../public/lib/money.js';
import { parseCsv, toCsv } from '../public/lib/csv.js';
import { extractRefs, nameScore } from '../public/lib/match-text.js';
import { replayRun } from '../public/lib/agent-loop.js';
import { score } from '../public/lib/score.js';

const read = (set, f) => readFileSync(new URL(`../public/samples/${set}/${f}`, import.meta.url), 'utf8');
const sample = (set = 'hollis') => loadLedger({ bankCsv: read(set, 'bank.csv'), invoicesCsv: read(set, 'invoices.csv'), fxCsv: read(set, 'fx.csv') });
const base = (over) => ({ fee_amount: null, fee_source: 'none', fx_rate: null, partial: false, rationale: 't', ...over });

test('money parses common bank formats into cents', () => {
  assert.equal(toCents('1,234.50'), 123450);
  assert.equal(toCents('(45.00)'), -4500);
  assert.equal(toCents('-0.5'), -50);
  assert.equal(toCents(615.5), 61550);
  assert.throws(() => toCents('PLACEHOLDER'));
  assert.throws(() => toCents('1.234'));
});

test('csv handles quotes and neutralises formulas on export', () => {
  const rows = parseCsv('a,b\n"x, y","say ""hi"""\n');
  assert.deepEqual([rows[0].a, rows[0].b], ['x, y', 'say "hi"']);
  assert.match(toCsv([{ a: '=HYPERLINK("x")' }], ['a']), /^a\n"'=HYPERLINK/);
  assert.match(toCsv([{ a: '-12.50' }], ['a']), /^a\n-12.50/);
});

test('references and names', () => {
  assert.deepEqual(extractRefs('TIDEWATER PAYMENT INV 1034/1035/1036'), ['1034', '1035', '1036']);
  assert.deepEqual(extractRefs('MOSS LANE INV1O50'), ['1050']);
  assert.ok(nameScore('PAYPAL *CAFEMARISOL', 'Café Marisol') >= 0.5);
  assert.equal(nameScore('STRIPE PAYOUT', 'Pellmore Dental'), 0);
});

test('loader reports row-level problems', () => {
  assert.throws(() => loadLedger({ bankCsv: 'id,date,description,amount,currency\nX,11/03/2026,a,1,USD\n', invoicesCsv: 'invoice_id,customer,issue_date,amount,currency\nI-1,A,2026-01-01,1,USD\n' }), (e) => e instanceof LoadError && /row 2/.test(e.message));
});

test('rules book only the obvious lines', () => {
  const L = sample();
  assert.deepEqual(runRules(L), ['B01', 'B02', 'B05', 'B16', 'B18']);
});

test('verifier rejects arithmetic that does not add up', () => {
  const L = sample();
  const r = checkMatch(L, base({ transaction_id: 'B09', allocations: [{ invoice_id: 'INV-1042', amount: '1000.00' }], evidence: [{ source: 'bank_description', quote: 'QUILLFEATHER' }] }));
  assert.equal(r.code, 'PARTIAL_NOT_DECLARED');
  const r2 = checkMatch(L, base({ transaction_id: 'B09', allocations: [{ invoice_id: 'INV-1042', amount: '1240.00' }], evidence: [{ source: 'bank_description', quote: 'QUILLFEATHER' }] }));
  assert.equal(r2.code, 'SUM_MISMATCH');
});

test('verifier refuses to book an unnamed payer even when the amount fits', () => {
  const L = sample();
  const r = checkMatch(L, base({ transaction_id: 'B22', allocations: [{ invoice_id: 'INV-1051', amount: '1890.00' }], fee_amount: '54.30', fee_source: 'processor', evidence: [{ source: 'bank_description', quote: 'STRIPE PAYOUT' }] }));
  assert.equal(r.code, 'IDENTITY_UNPROVEN');
});

test('verifier refuses to pick between two equal invoices', () => {
  const L = sample();
  const r = checkMatch(L, base({ transaction_id: 'B07', allocations: [{ invoice_id: 'INV-1039', amount: '860.00' }], evidence: [{ source: 'bank_description', quote: 'SALTMARSH BOOKS' }] }));
  assert.equal(r.code, 'AMBIGUOUS');
});

test('fees need a processor or wire in the text and stay under the ceiling', () => {
  const L = sample();
  const ok = checkMatch(L, base({ transaction_id: 'B03', allocations: [{ invoice_id: 'INV-1033', amount: '480.00' }], fee_amount: '14.22', fee_source: 'processor', evidence: [{ source: 'bank_description', quote: 'MOSSLANE BAKERY' }] }));
  assert.ok(ok.ok, ok.message);
  const wire = checkMatch(L, base({ transaction_id: 'B03', allocations: [{ invoice_id: 'INV-1033', amount: '480.00' }], fee_amount: '14.22', fee_source: 'wire_charge', evidence: [{ source: 'bank_description', quote: 'MOSSLANE BAKERY' }] }));
  assert.equal(wire.code, 'FEE_NOT_JUSTIFIED');
  const big = checkMatch(L, base({ transaction_id: 'B19', allocations: [{ invoice_id: 'INV-1052', amount: '2300.00' }], fee_amount: '-230.00', fee_source: 'processor', evidence: [{ source: 'bank_description', quote: 'ORCHARD FINCH' }] }));
  assert.equal(big.code, 'BAD_AMOUNT');
});

test('fx rate must sit inside the band around the reference rate', () => {
  const L = sample();
  const far = checkMatch(L, base({ transaction_id: 'B04', allocations: [{ invoice_id: 'INV-1032', amount: '3150.00' }], fx_rate: 0.9, evidence: [{ source: 'bank_description', quote: 'OBERLIN FREIGHT' }] }));
  assert.equal(far.code, 'FX_RATE_OUT_OF_BAND');
  const near = checkMatch(L, base({ transaction_id: 'B04', allocations: [{ invoice_id: 'INV-1032', amount: '3150.00' }], fx_rate: 0.926784, evidence: [{ source: 'bank_description', quote: 'OBERLIN FREIGHT' }] }));
  assert.ok(near.ok, near.message);
});

test('quotes must exist in the source', () => {
  const L = sample();
  const r = checkMatch(L, base({ transaction_id: 'B03', allocations: [{ invoice_id: 'INV-1033', amount: '480.00' }], fee_amount: '14.22', fee_source: 'processor', evidence: [{ source: 'bank_description', quote: 'MOSS LANE BAKERY LTD INVOICE 1033' }] }));
  assert.equal(r.code, 'EVIDENCE_NOT_FOUND');
});

test('settled invoices cannot be paid twice; booked lines cannot be rebooked', () => {
  const L = sample();
  const r = checkMatch(L, base({ transaction_id: 'B12', allocations: [{ invoice_id: 'INV-1050', amount: '520.00' }], evidence: [{ source: 'bank_description', quote: 'MOSS LANE' }] }));
  assert.equal(r.code, 'INVOICE_NOT_OPEN');
  runRules(L);
  assert.equal(applyMatch(L, base({ transaction_id: 'B01', allocations: [{ invoice_id: 'INV-1047', amount: '1650.00' }], evidence: [] }), 'agent').code, 'TXN_NOT_OPEN');
  assert.equal(flagForReview(L, { transaction_id: 'B01', reason: 'other' }, 'agent').code, 'TXN_NOT_OPEN');
});

test('an injected instruction cannot classify away a line that names open invoices', () => {
  const L = sample();
  assert.equal(classifyNonInvoice(L, { transaction_id: 'B15', category: 'other' }, 'agent').code, 'REFERENCES_OPEN_INVOICE');
});

test('recorded runs replay through the live verifier to the same result', async () => {
  for (const set of ['hollis', 'fenwick']) {
    const L = sample(set);
    runRules(L);
    const recording = JSON.parse(readFileSync(new URL(`../public/runs/${set}.json`, import.meta.url), 'utf8'));
    await replayRun({ ledger: L, recording });
    const s = score(L, JSON.parse(read(set, 'expected.json')));
    assert.deepEqual(s.totals, recording.score, set);
    assert.equal(s.totals.wrong_booking, 0);
  }
});
