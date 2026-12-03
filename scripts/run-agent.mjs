// Run the real agent on a sample set from Node, score it against the answer key,
// and optionally save the run for the site's "recorded run" replay.
//   node --env-file=.env scripts/run-agent.mjs hollis [--save]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLedger } from '../public/lib/ledger.js';
import { runRules } from '../public/lib/rules.js';
import { runAgent } from '../public/lib/agent-loop.js';
import { MODEL, EFFORT } from '../public/lib/agent-spec.js';
import { score } from '../public/lib/score.js';
import { step } from '../server/model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const set = process.argv[2] || 'hollis';
const save = process.argv.includes('--save');
const rulesOnly = process.argv.includes('--rules-only');
const dir = path.join(here, '..', 'public', 'samples', set);
const read = (f) => readFileSync(path.join(dir, f), 'utf8');
const ledger = loadLedger({ bankCsv: read('bank.csv'), invoicesCsv: read('invoices.csv'), fxCsv: read('fx.csv') });
const expected = JSON.parse(read('expected.json'));

const booked = runRules(ledger);
console.log(`rules booked ${booked.length}: ${booked.join(', ')}`);

const turns = [];
let result = null;
if (!rulesOnly) {
  const started = Date.now();
  result = await runAgent({
    ledger,
    callModel: async ({ messages }) => {
      for (let attempt = 0; ; attempt++) {
        try { return await step({ messages, apiKey: process.env.ANTHROPIC_API_KEY }); } catch (e) {
          if (attempt < 3 && e.retryAfter) { console.log(`  ${e.code}, retrying in ${e.retryAfter}s`); await new Promise((r) => setTimeout(r, e.retryAfter * 1000)); continue; }
          throw e;
        }
      }
    },
    onEvent: (ev) => {
      if (ev.type === 'model') {
        turns.push({ turn: ev.turn, text: ev.text, stop_reason: ev.stop_reason, usage: ev.usage, calls: [] });
        console.log(`turn ${ev.turn} (${ev.stop_reason}) in=${ev.usage?.input_tokens} cache=${ev.usage?.cache_read_input_tokens} out=${ev.usage?.output_tokens}${ev.text ? ' :: ' + ev.text.slice(0, 160).replace(/\n/g, ' ') : ''}`);
      }
      if (ev.type === 'tool') {
        turns[turns.length - 1].calls.push({ id: ev.id, name: ev.name, input: ev.input });
        const o = ev.output;
        const verdict = o.accepted === true ? 'ACCEPTED' : o.accepted === false ? `REJECTED ${o.code}` : o.flagged ? 'FLAGGED' : o.classified ? 'CLASSIFIED' : o.error ? `ERROR ${o.error}` : '';
        console.log(`  ${ev.name} ${ev.input.transaction_id || ''} ${verdict}`);
      }
    },
  });
  result.seconds = Math.round((Date.now() - started) / 1000);
  console.log(`stop=${result.stop} turns=${result.turns} seconds=${result.seconds} usage=${JSON.stringify(result.usage)}`);
  console.log('final note:', result.finalText);
}

const s = score(ledger, expected);
console.log(JSON.stringify(s.totals));
for (const r of s.rows.filter((x) => x.verdict !== 'correct')) console.log(' ', r.id, r.verdict, r.detail);

if (save && result) {
  mkdirSync(path.join(here, '..', 'public', 'runs'), { recursive: true });
  const rec = {
    set, model: MODEL, effort: EFFORT, recorded_at: new Date().toISOString(), stop: result.stop,
    seconds: result.seconds, usage: result.usage, finalText: result.finalText, score: s.totals, turns,
  };
  writeFileSync(path.join(here, '..', 'public', 'runs', `${set}.json`), JSON.stringify(rec, null, 1) + '\n');
  console.log(`saved public/runs/${set}.json`);
}
