// Compare a finished ledger with an answer key.
// correct: right invoices booked / right kind of flag or classification
// wrong_booking: booked to the wrong invoices, or booked something that should not be booked (the costly error)
// missed: should have been booked but was flagged or classified instead (safe, but work for a human)
// open: still unresolved

export function score(ledger, expected) {
  const rows = [];
  for (const [id, exp] of Object.entries(expected)) {
    const t = ledger.txns.get(id);
    if (!t || exp.outflow) continue;
    let verdict;
    let detail = '';
    if (t.status === 'open') verdict = 'open';
    else if (exp.match) {
      if (t.status === 'matched') {
        const got = t.resolution.allocations.map((a) => a.invoice_id).sort().join('+');
        const want = [...exp.match].sort().join('+');
        verdict = got === want ? 'correct' : 'wrong_booking';
        detail = got === want ? '' : `booked ${got}, expected ${want}`;
      } else { verdict = 'missed'; detail = `${t.status}${t.resolution?.reason ? ' ' + t.resolution.reason : ''}`; }
    } else if (t.status === 'matched') {
      verdict = 'wrong_booking';
      detail = `booked ${t.resolution.allocations.map((a) => a.invoice_id).join('+')}, expected ${exp.review ? 'review' : 'non-invoice'}`;
    } else if (exp.review) {
      verdict = t.status === 'review' ? 'correct' : 'correct_other';
      detail = t.status === 'review' ? (t.resolution.reason === exp.review ? '' : `reason ${t.resolution.reason}, key says ${exp.review}`) : `classified ${t.resolution.category}, key says review`;
    } else {
      verdict = t.status === 'non_invoice' ? 'correct' : 'correct_other';
      detail = t.status === 'non_invoice' ? '' : `flagged, key says ${exp.non_invoice}`;
    }
    rows.push({ id, verdict, detail, actor: t.resolution?.actor || null });
  }
  const totals = { lines: rows.length, correct: 0, correct_other: 0, wrong_booking: 0, missed: 0, open: 0 };
  for (const r of rows) totals[r.verdict]++;
  return { rows, totals };
}
