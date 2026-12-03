// Money is kept in integer minor units (cents) everywhere. Floats never touch a balance.

export function toCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`bad amount: ${value}`);
    return Math.round(value * 100);
  }
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('empty amount');
  let s = raw.replace(/[\s,]/g, '').replace(/^[A-Z]{3}/i, '').replace(/[$€£]/g, '');
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`bad amount: ${raw}`);
  const [whole, frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return negative ? -cents : cents;
}

export function fmt(cents, currency = '') {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${currency ? currency + ' ' : ''}${whole}.${frac}`;
}

// Convert an amount with a rate, rounding half away from zero to the cent.
export function convert(cents, rate) {
  const v = cents * rate;
  return Math.sign(v) * Math.round(Math.abs(v));
}
