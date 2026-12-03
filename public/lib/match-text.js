// Text helpers for linking a bank line to a customer and to invoice numbers.

const LEGAL = new Set(['ltd', 'limited', 'llc', 'llp', 'inc', 'incorporated', 'corp', 'co', 'company', 'gmbh', 'ag', 'sa', 'sarl', 'bv', 'plc', 'pty', 'the', 'and', 'of']);
const NOISE = new Set(['payment', 'paymt', 'pmt', 'transfer', 'trf', 'credit', 'faster', 'payments', 'fps', 'ref', 'inv', 'invoice', 'from', 'to', 'for', 'bacs', 'ach', 'wire', 'swift', 'sepa', 'intl', 'incoming', 'deposit', 'payout', 'remit', 'remittance', 'chg', 'fee', 'fees', 'part', 'balance', 'acct', 'account']);

export function nameTokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !LEGAL.has(t) && !NOISE.has(t) && !/^\d+$/.test(t));
}

// Share of the customer's distinctive tokens that appear in the bank text.
// Prefix matches count (bank descriptions truncate: "LARKSPUR ANALYT").
export function nameScore(bankText, customer) {
  const want = nameTokens(customer);
  if (!want.length) return 0;
  const have = nameTokens(bankText);
  const squashed = have.join('');
  let hit = 0;
  for (const w of want) {
    if (have.some((h) => h === w || (h.length >= 4 && w.startsWith(h)) || (w.length >= 4 && h.startsWith(w)))) hit++;
    else if (w.length >= 5 && squashed.includes(w)) hit++; // "MOSSLANE" vs "Moss Lane"
  }
  if (hit === 0) {
    const joined = want.join('');
    if (joined.length >= 6 && squashed.includes(joined)) return 1;
  }
  return hit / want.length;
}

// Invoice-number-like references in free text: "INV-1042", "inv 1042/1043", "#1042".
export function extractRefs(text) {
  const out = new Set();
  const s = String(text || '').toUpperCase();
  for (const m of s.matchAll(/(?:INV(?:OICE)?|REF|#)\s*[-:#.]?\s*([0-9OIL]{3,6}(?:\s*[\/&+,]\s*[0-9OIL]{3,6})*)/g)) {
    for (const part of m[1].split(/[\/&+,]/)) {
      const digits = part.trim().replace(/O/g, '0').replace(/[IL]/g, '1');
      if (/^\d{3,6}$/.test(digits)) out.add(digits);
    }
  }
  return [...out];
}

export function invoiceNumber(invoiceId) {
  const m = String(invoiceId).match(/(\d{3,6})\s*$/);
  return m ? m[1] : null;
}

// Damerau-Levenshtein distance limited to small strings (references are short).
export function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// Case-insensitive, whitespace-tolerant "is this quote really in that text".
export function containsQuote(haystack, quote) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const q = norm(quote);
  return q.length >= 3 && norm(haystack).includes(q);
}
