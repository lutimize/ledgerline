import { loadLedger, summary, LoadError } from './lib/ledger.js';
import { runRules } from './lib/rules.js';
import { runAgent, replayRun } from './lib/agent-loop.js';
import { fmt } from './lib/money.js';
import { toCsv } from './lib/csv.js';

const $ = (s) => document.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const icon = (name) => h('i', { class: `ph ph-${name}`, 'aria-hidden': 'true' });

const CODES = ['SUM_MISMATCH', 'FX_RATE_OUT_OF_BAND', 'FEE_NOT_JUSTIFIED', 'FEE_TOO_LARGE', 'IDENTITY_UNPROVEN', 'AMBIGUOUS', 'EVIDENCE_NOT_FOUND', 'INVOICE_NOT_OPEN', 'OVER_ALLOCATION', 'PARTIAL_NOT_DECLARED', 'MIXED_CUSTOMERS', 'REFERENCES_OPEN_INVOICE'];

const state = {
  sets: [], setId: 'hollis', files: null, ledger: null, rulesRan: false, busy: false,
  hosted: false, key: '', abort: null, selected: null, turnEls: new Map(), rejections: 0, recording: null,
};

function setStatus(text, error = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('error', error);
}

async function fetchText(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}

async function readSet(id) {
  const base = `samples/${id}/`;
  const [bankCsv, invoicesCsv, fxCsv] = await Promise.all(['bank.csv', 'invoices.csv', 'fx.csv'].map((f) => fetchText(base + f)));
  return { bankCsv, invoicesCsv, fxCsv };
}

async function freshLedger() {
  const files = state.setId === 'upload' ? state.files : await readSet(state.setId);
  if (!files) throw new Error('Choose bank.csv and invoices.csv first.');
  return loadLedger(files);
}

async function reset() {
  if (state.abort) state.abort.abort();
  state.rulesRan = false;
  state.selected = null;
  state.rejections = 0;
  state.turnEls.clear();
  $('#trace').replaceChildren();
  $('#trace-empty').hidden = false;
  $('#trace-meta').textContent = '';
  try {
    state.ledger = await freshLedger();
    setStatus(`${state.ledger.txns.size} bank lines and ${state.ledger.invoices.size} invoices loaded.`);
  } catch (e) {
    state.ledger = null;
    setStatus(e instanceof LoadError ? `Could not load: ${e.message}` : e.message, true);
  }
  render();
}

// ---------- rendering ----------

function outcomeChip(t) {
  if (t.status === 'matched') return h('span', { class: 'chip matched' }, icon('check-circle'), t.resolution.actor === 'rules' ? 'Booked by rules' : 'Booked by agent');
  if (t.status === 'review') return h('span', { class: 'chip review' }, icon('flag'), `Review: ${t.resolution.reason.replace(/_/g, ' ')}`);
  if (t.status === 'non_invoice') return h('span', { class: 'chip' }, icon('tag'), t.resolution.category.replace(/_/g, ' '));
  if (t.status === 'outflow') return h('span', { class: 'chip' }, icon('arrows-left-right'), 'Outflow');
  return h('span', { class: 'chip open' }, 'Open');
}

function outcomeSub(t) {
  if (t.status !== 'matched') return null;
  const r = t.resolution;
  const parts = [r.allocations.map((a) => a.invoice_id).join(' + ')];
  if (r.fee) parts.push(`fee ${fmt(r.fee)}`);
  if (r.fx_rate) parts.push(`fx ${r.fx_rate}`);
  if (r.partial) parts.push('part payment');
  return h('span', { class: 'sub mono' }, parts.join(', '));
}

function renderStats() {
  const dl = $('#stats');
  if (!state.ledger) { dl.replaceChildren(); return; }
  const s = summary(state.ledger);
  const stat = (label, value, cls = '') => h('div', { class: `stat ${cls}` }, h('dt', {}, label), h('dd', {}, String(value)));
  dl.replaceChildren(
    stat('Inflows', s.inflows),
    stat('Booked by rules', s.by_rules, 'good'),
    stat('Booked by agent', s.by_agent, 'good'),
    stat('Flagged for review', s.review, 'warn'),
    stat('Not invoices', s.non_invoice),
    stat('Verifier rejections', state.rejections, state.rejections ? 'warn' : ''),
  );
}

function renderLines() {
  const tb = $('#lines tbody');
  if (!state.ledger) { tb.replaceChildren(); return; }
  const rows = [...state.ledger.txns.values()].map((t) => {
    const tr = h('tr', { 'data-id': t.id, class: [t.status === 'outflow' ? 'outflow' : '', state.selected === t.id ? 'sel' : ''].join(' '), tabindex: '0', 'aria-label': `Line ${t.id}, show details` },
      h('td', { class: 'mono' }, t.id, h('span', { class: 'sub' }, t.date)),
      h('td', { class: 'desc', title: t.description }, t.description),
      h('td', { class: 'num' }, fmt(t.amount, t.currency)),
      h('td', { class: 'out' }, outcomeChip(t), outcomeSub(t)),
    );
    tr.addEventListener('click', () => select(t.id, { toggle: true }));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(t.id, { toggle: true }); } });
    return tr;
  });
  tb.replaceChildren(...rows);
  const any = [...state.ledger.txns.values()].some((t) => t.status !== 'open' && t.status !== 'outflow');
  $('#exp-recon').disabled = !any;
  $('#exp-review').disabled = ![...state.ledger.txns.values()].some((t) => t.status === 'review');
}

function renderInvoices() {
  const tb = $('#invoices tbody');
  if (!state.ledger) { tb.replaceChildren(); return; }
  const list = [...state.ledger.invoices.values()];
  tb.replaceChildren(...list.map((i) => h('tr', {},
    h('td', { class: 'mono' }, i.id),
    h('td', {}, i.customer),
    h('td', { class: 'num' }, fmt(i.amount, i.currency)),
    h('td', { class: `num ${i.open === 0 ? 'paid' : ''}` }, i.open === 0 ? 'paid' : fmt(i.open, i.currency)),
  )));
  const open = list.filter((i) => i.open > 0).length;
  $('#inv-meta').textContent = `${open} of ${list.length} open`;
}

// Details open as an extra table row under the selected line.
function select(id, { toggle = false, reveal = false } = {}) {
  document.querySelector('#lines tr.detail-row')?.remove();
  if (toggle && state.selected === id) id = null;
  state.selected = id;
  for (const tr of document.querySelectorAll('#lines tbody tr')) tr.classList.toggle('sel', tr.dataset.id === id);
  const t = id && state.ledger?.txns.get(id);
  const anchor = id && document.querySelector(`#lines tbody tr[data-id="${CSS.escape(id)}"]`);
  if (!t || !anchor) return;
  const box = h('div', { class: 'inspector' });
  const events = state.ledger.events.filter((e) => e.txn === id);
  const kids = [h('h3', {}, h('span', { class: 'mono' }, t.id), outcomeChip(t)), h('div', { class: 'q' }, t.description)];
  const facts = [];
  const add = (k, v) => facts.push(h('dt', {}, k), h('dd', {}, v));
  add('Amount', h('span', { class: 'mono' }, fmt(t.amount, t.currency)));
  add('Date', t.date);
  const r = t.resolution;
  if (t.status === 'matched') {
    add('Invoices', r.allocations.map((a) => `${a.invoice_id} ${a.customer}: ${fmt(a.amount, a.currency)}${a.left_open ? ` (${fmt(a.left_open)} still open)` : ''}`).join('; '));
    add('Link', r.links.map((l) => `${l.invoice_id} by ${l.kind.replace('_', ' ')} (${l.detail})`).join('; '));
    if (r.fee) add('Fee', `${fmt(r.fee)} (${r.fee_source.replace('_', ' ')})`);
    if (r.fx_rate) add('FX', `${r.fx_rate} vs reference ${r.reference_rate?.toFixed(6)}`);
    if (r.evidence?.length) add('Evidence', r.evidence.map((e) => `"${e.quote}"`).join(', '));
    if (r.rationale) add('Why', r.rationale);
  } else if (t.status === 'review') {
    add('Reason', r.reason.replace(/_/g, ' '));
    if (r.note) add('Note', r.note);
  } else if (t.status === 'non_invoice') {
    add('Category', r.category.replace(/_/g, ' '));
    if (r.note) add('Note', r.note);
  }
  kids.push(h('dl', {}, facts));
  const rejected = events.filter((e) => e.kind === 'rejected');
  if (rejected.length) {
    kids.push(h('div', {}, h('strong', {}, 'Verifier rejections on this line'),
      h('ul', {}, rejected.map((e) => h('li', {}, h('span', { class: 'mono' }, e.code), `: ${e.message}`)))));
  }
  box.replaceChildren(...kids);
  const row = h('tr', { class: 'detail-row' }, h('td', { colspan: '4' }, box));
  anchor.after(row);
  if (reveal) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function render() {
  renderStats();
  renderLines();
  renderInvoices();
  if (state.selected) select(state.selected);
  const busy = state.busy;
  $('#btn-replay').disabled = busy || state.setId === 'upload';
  $('#btn-live').disabled = busy || !state.ledger || !(state.hosted || state.key);
  $('#btn-rules').disabled = busy || !state.ledger || state.rulesRan;
  $('#btn-live').title = state.hosted || state.key ? '' : 'Add your own Anthropic key below to run live';
}

function flashLine(id) {
  const tr = document.querySelector(`#lines tbody tr[data-id="${CSS.escape(id)}"]`);
  if (!tr) return;
  tr.classList.remove('flash');
  void tr.offsetWidth;
  tr.classList.add('flash');
}

// ---------- trace ----------

function turnBox(turn) {
  if (state.turnEls.has(turn)) return state.turnEls.get(turn);
  const li = h('li', { class: 'turn' }, h('div', { class: 'turn-head' }, `Turn ${turn}`));
  $('#trace').append(li);
  state.turnEls.set(turn, li);
  return li;
}

function describeCall(name, input, output) {
  const id = input.transaction_id;
  switch (name) {
    case 'list_open_transactions': return { icon: 'list-checks', text: `${output.open_count} open inflows` };
    case 'search_invoices': return { icon: 'magnifying-glass', text: [input.customer && `customer "${input.customer}"`, input.reference && `ref ${input.reference}`, input.include_paid && 'incl. paid'].filter(Boolean).join(', ') + ` -> ${output.count ?? 0} found` };
    case 'find_combinations': return { icon: 'calculator', id, text: output.candidates?.length ? `best fit ${output.candidates[0].invoice_ids.join(' + ')} (${output.candidates[0].fit.replace(/_/g, ' ')})` : 'no fitting set' };
    case 'get_reference_rate': return { icon: 'currency-circle-dollar', text: `${input.from}->${input.to} ${output.rate ?? 'none'} as of ${output.as_of ?? input.date}` };
    case 'propose_match': return output.accepted
      ? { icon: 'seal-check', id, verdict: 'accepted', text: `${input.allocations.map((a) => a.invoice_id).join(' + ')}${input.fee_amount ? `, fee ${input.fee_amount}` : ''}${input.fx_rate ? `, fx ${input.fx_rate}` : ''}${input.partial ? ', part payment' : ''}` }
      : { icon: 'prohibit', id, verdict: 'rejected', text: `${output.code}: ${output.message}` };
    case 'flag_for_review': return { icon: 'flag', id, verdict: output.flagged ? 'review' : 'rejected', text: output.flagged ? `${input.reason.replace(/_/g, ' ')}: ${input.note}` : `${output.code}: ${output.message}` };
    case 'classify_non_invoice': return { icon: 'tag', id, verdict: output.classified ? 'classified' : 'rejected', text: output.classified ? `${input.category.replace(/_/g, ' ')}` : `${output.code}: ${output.message}` };
    default: return { icon: 'gear', text: name };
  }
}

const VERDICT = { accepted: ['matched', 'Accepted'], rejected: ['rejected', 'Rejected'], review: ['review', 'Flagged'], classified: ['', 'Classified'] };

// Keep the newest trace entry in view without scrolling the page itself.
function stickBottom() {
  const list = $('#trace');
  list.scrollTop = list.scrollHeight;
}

function showPending(on, text = 'Model is thinking') {
  let el = $('#pending');
  if (!on) { el?.remove(); return; }
  if (!el) { el = h('li', { id: 'pending', class: 'pending' }, h('span', { class: 'bar' }), h('span', { class: 'txt' })); }
  el.querySelector('.txt').textContent = text;
  $('#trace').append(el);
  stickBottom();
}

function onEvent(ev) {
  $('#trace-empty').hidden = true;
  if (ev.type === 'thinking') { showPending(true, ev.turn === 1 ? 'Agent is reading the open lines' : 'Agent is deciding'); return; }
  showPending(false);
  if (ev.type === 'model') {
    const box = turnBox(ev.turn);
    if (ev.text && ev.stop_reason === 'tool_use') box.append(h('p', { class: 'say' }, ev.text));
    return;
  }
  if (ev.type === 'tool') {
    const d = describeCall(ev.name, ev.input, ev.output);
    if (d.verdict === 'rejected') state.rejections++;
    const [cls, label] = VERDICT[d.verdict] || [null, null];
    const row = h('div', { class: `call ${d.verdict === 'rejected' ? 'rejected' : ''}` },
      icon(d.icon),
      h('div', { class: 'what' },
        h('span', { class: 'name' }, ev.name), ' ',
        d.id ? h('button', { class: 'linkish', type: 'button', onclick: () => select(d.id, { reveal: true }) }, d.id) : null,
        h('span', { class: 'detail' }, d.text)),
      label ? h('span', { class: `chip ${cls}` }, label) : h('span'));
    turnBox(ev.turn).append(row);
    stickBottom();
    if (d.id) { renderStats(); renderLines(); renderInvoices(); flashLine(d.id); if (state.selected === d.id) select(d.id); }
    return;
  }
  if (ev.type === 'done') {
    const u = ev.usage || {};
    const bits = [`${ev.turns} turns`];
    if (u.output_tokens) bits.push(`${((u.input_tokens || 0) + (u.cache_read_input_tokens || 0)).toLocaleString()} input / ${u.output_tokens.toLocaleString()} output tokens`);
    if (ev.replay && state.recording) bits.push(`recorded ${state.recording.recorded_at.slice(0, 10)} with ${state.recording.model}`);
    $('#trace-meta').textContent = bits.join(', ');
    if (ev.text) {
      $('#trace').append(h('li', { class: 'final' }, h('strong', {}, ev.replay ? 'Agent note (recorded)' : 'Agent note'), ev.text.replace(/\*\*/g, '')));
      stickBottom();
    }
    const s = ev.summary;
    const msg = ev.stop === 'done' ? `Done. ${s.matched} booked, ${s.review} flagged, ${s.non_invoice} not invoices, ${s.open} open.` : `Agent stopped (${ev.stop.replace('_', ' ')}). ${s.open} line(s) left open for a human.`;
    setStatus(msg, ev.stop !== 'done' && ev.stop !== 'cancelled');
    render();
  }
}

// ---------- actions ----------

function ensureRules() {
  if (state.rulesRan) return 0;
  const booked = runRules(state.ledger);
  state.rulesRan = true;
  state.rejections += state.ledger.events.filter((e) => e.kind === 'rejected').length;
  return booked.length;
}

async function doRules() {
  if (!state.ledger) return;
  const n = ensureRules();
  setStatus(`Rules booked ${n} line(s) without a model call. ${summary(state.ledger).open} still open.`);
  render();
}

async function doReplay() {
  state.busy = true;
  render();
  try {
    await reset();
    state.busy = true; render();
    const recording = JSON.parse(await fetchText(`runs/${state.setId}.json`));
    state.recording = recording;
    const n = ensureRules();
    setStatus(`Rules booked ${n}. Replaying the recorded agent run through the live verifier.`);
    render();
    await replayRun({ ledger: state.ledger, recording, onEvent, delayMs: 650 });
  } catch (e) {
    setStatus(`Replay failed: ${e.message}`, true);
  } finally {
    state.busy = false;
    render();
  }
}

async function callModel({ messages, signal }) {
  for (let attempt = 0; ; attempt++) {
    const headers = { 'Content-Type': 'application/json' };
    if (state.key) headers['x-anthropic-key'] = state.key;
    const r = await fetch('api/step', { method: 'POST', headers, body: JSON.stringify({ messages }), signal });
    if (r.ok) return r.json();
    let body = {};
    try { body = await r.json(); } catch { /* non-JSON error page */ }
    const wait = Number(body.retry_after || r.headers.get('retry-after')) || 0;
    if ((r.status === 429 || r.status === 503 || r.status === 502) && body.code !== 'no_key' && attempt < 3 && wait) {
      showPending(true, `${body.message || 'Model busy'} Retrying in ${wait}s`);
      await new Promise((res) => setTimeout(res, wait * 1000));
      continue;
    }
    const err = new Error(body.message || `HTTP ${r.status}`);
    err.code = body.code;
    throw err;
  }
}

async function doLive() {
  state.busy = true;
  render();
  try {
    await reset();
    state.busy = true; render();
    state.recording = null;
    const n = ensureRules();
    setStatus(`Rules booked ${n}. Agent is working on the rest.`);
    render();
    state.abort = new AbortController();
    await runAgent({ ledger: state.ledger, callModel, onEvent, signal: state.abort.signal });
  } catch (e) {
    showPending(false);
    if (e.name === 'AbortError') setStatus('Cancelled.');
    else setStatus(`Agent stopped: ${e.message}${e.code === 'no_key' ? '' : ' Lines it did not reach stay open.'}`, true);
  } finally {
    state.busy = false;
    state.abort = null;
    render();
  }
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportRecon() {
  const rows = [...state.ledger.txns.values()].map((t) => {
    const r = t.resolution || {};
    return {
      bank_line: t.id, date: t.date, description: t.description, amount: fmt(t.amount).replace(/,/g, ''), currency: t.currency, outcome: t.status,
      decided_by: r.actor || '', invoices: (r.allocations || []).map((a) => `${a.invoice_id}:${fmt(a.amount).replace(/,/g, '')}`).join(' '),
      fee: r.fee ? fmt(r.fee).replace(/,/g, '') : '', fee_source: r.fee ? r.fee_source : '', fx_rate: r.fx_rate || '', partial: r.partial ? 'yes' : '',
      reason: r.reason || r.category || '', note: r.note || r.rationale || '',
    };
  });
  download('reconciliation.csv', toCsv(rows, ['bank_line', 'date', 'description', 'amount', 'currency', 'outcome', 'decided_by', 'invoices', 'fee', 'fee_source', 'fx_rate', 'partial', 'reason', 'note']));
}

function exportReview() {
  const rows = [...state.ledger.txns.values()].filter((t) => t.status === 'review').map((t) => ({ bank_line: t.id, date: t.date, description: t.description, amount: fmt(t.amount).replace(/,/g, ''), currency: t.currency, reason: t.resolution.reason, note: t.resolution.note }));
  download('review_queue.csv', toCsv(rows, ['bank_line', 'date', 'description', 'amount', 'currency', 'reason', 'note']));
}

async function readUpload() {
  const read = (el) => (el.files[0] ? el.files[0].text() : Promise.resolve(''));
  const [bankCsv, invoicesCsv, fxCsv] = await Promise.all([read($('#f-bank')), read($('#f-inv')), read($('#f-fx'))]);
  state.files = bankCsv && invoicesCsv ? { bankCsv, invoicesCsv, fxCsv } : null;
  if (state.files) await reset();
  else setStatus('Choose bank.csv and invoices.csv (fx.csv is optional).');
}

async function init() {
  $('#codes').replaceChildren(...CODES.map((c) => h('li', {}, c)));
  try { state.sets = JSON.parse(await fetchText('samples/index.json')); } catch { state.sets = [{ id: 'hollis', title: 'Hollis & Pine Studio' }]; }
  const sel = $('#dataset');
  sel.replaceChildren(...state.sets.map((s) => h('option', { value: s.id }, s.title)), h('option', { value: 'upload' }, 'Upload your own CSV files'));
  sel.addEventListener('change', async () => {
    state.setId = sel.value;
    $('#upload').hidden = state.setId !== 'upload';
    if (state.setId === 'upload') { state.ledger = null; state.files = null; render(); setStatus('Choose bank.csv and invoices.csv.'); return; }
    await reset();
  });
  for (const id of ['#f-bank', '#f-inv', '#f-fx']) $(id).addEventListener('change', readUpload);
  $('#btn-rules').addEventListener('click', doRules);
  $('#btn-replay').addEventListener('click', doReplay);
  $('#btn-live').addEventListener('click', doLive);
  $('#btn-reset').addEventListener('click', reset);
  $('#exp-recon').addEventListener('click', exportRecon);
  $('#exp-review').addEventListener('click', exportReview);
  $('#api-key').addEventListener('input', (e) => { state.key = e.target.value.trim(); render(); });
  try {
    const health = await (await fetch('api/health', { cache: 'no-store' })).json();
    state.hosted = Boolean(health.hosted_key);
  } catch { state.hosted = false; }
  $('#byok-label').textContent = state.hosted ? 'Use your own Anthropic key instead' : 'Live runs need an Anthropic key';
  if (!state.hosted) $('#byok').open = false;
  await reset();
}

init();
