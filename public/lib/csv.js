// Small RFC 4180 parser: quoted fields, escaped quotes, CRLF or LF, BOM.

export const MAX_CSV_BYTES = 512 * 1024;
export const MAX_ROWS = 2000;

export function parseCsv(text) {
  if (typeof text !== 'string') throw new Error('CSV must be text');
  if (text.length > MAX_CSV_BYTES) throw new Error(`CSV is larger than ${MAX_CSV_BYTES / 1024} KB`);
  const src = text.replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS + 1) throw new Error(`CSV has more than ${MAX_ROWS} rows`);
    } else field += c;
  }
  if (quoted) throw new Error('CSV has an unclosed quote');
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((r, n) => {
    const obj = { _row: n + 2 };
    header.forEach((h, j) => { obj[h] = (r[j] ?? '').trim(); });
    return obj;
  });
}

export function toCsv(rows, columns) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    // Leading = + - @ would run as a formula when the export is opened in a spreadsheet.
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\n') + '\n';
}
