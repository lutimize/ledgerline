// The agent loop. The ledger and the tools stay on this side; each model turn is one stateless
// call through `callModel` (the /api/step proxy in the browser, the SDK in Node scripts).

import { MAX_TURNS, TOOL_NAMES } from './agent-spec.js';
import { executeTool } from './agent-tools.js';
import { summary } from './ledger.js';

export class AgentStopped extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function kickoff(ledger) {
  const s = summary(ledger);
  return `Rules have booked ${s.by_rules} bank line(s). ${s.open} inflow(s) are still open. Resolve each one: book it with propose_match, flag it, or classify it. Start with list_open_transactions.`;
}

export async function runAgent({ ledger, callModel, onEvent = () => {}, maxTurns = MAX_TURNS, signal }) {
  const messages = [{ role: 'user', content: kickoff(ledger) }];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let finalText = '';
  let turns = 0;
  let stop = 'done';

  while (turns < maxTurns) {
    if (signal?.aborted) { stop = 'cancelled'; break; }
    turns++;
    onEvent({ type: 'thinking', turn: turns });
    const res = await callModel({ messages, signal });
    for (const k of Object.keys(usage)) usage[k] += res.usage?.[k] || 0;
    const content = res.content || [];
    messages.push({ role: 'assistant', content });
    const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    onEvent({ type: 'model', turn: turns, text, stop_reason: res.stop_reason, usage: res.usage, model: res.model });

    if (res.stop_reason === 'refusal') { stop = 'refusal'; break; }
    if (res.stop_reason === 'max_tokens') { stop = 'max_tokens'; break; }
    if (res.stop_reason === 'pause_turn') continue;

    const calls = content.filter((b) => b.type === 'tool_use');
    if (!calls.length) { finalText = text; break; }

    const results = [];
    for (const call of calls) {
      let output;
      if (!TOOL_NAMES.has(call.name)) output = { error: `Unknown tool ${call.name}` };
      else if (!call.input || typeof call.input !== 'object') output = { error: 'Tool input must be an object' };
      else output = executeTool(ledger, call.name, call.input);
      onEvent({ type: 'tool', turn: turns, id: call.id, name: call.name, input: call.input, output });
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(output), ...(output.error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
    if (turns === maxTurns) stop = 'turn_limit';
  }

  const s = summary(ledger);
  onEvent({ type: 'done', stop, turns, usage, summary: s, text: finalText });
  return { stop, turns, usage, finalText, summary: s, messages };
}

// Replay a recorded run: the recorded model outputs go through the real tools and verifier again,
// so every acceptance or rejection on screen is recomputed, not stored.
export async function replayRun({ ledger, recording, onEvent = () => {}, delayMs = 0 }) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const turn of recording.turns) {
    onEvent({ type: 'thinking', turn: turn.turn });
    if (delayMs) await wait(delayMs);
    onEvent({ type: 'model', turn: turn.turn, text: turn.text, stop_reason: turn.stop_reason, usage: turn.usage, model: recording.model, replay: true });
    for (const call of turn.calls) {
      const output = TOOL_NAMES.has(call.name) ? executeTool(ledger, call.name, call.input) : { error: `Unknown tool ${call.name}` };
      onEvent({ type: 'tool', turn: turn.turn, id: call.id, name: call.name, input: call.input, output, replay: true });
      if (delayMs) await wait(delayMs / 3);
    }
  }
  const s = summary(ledger);
  onEvent({ type: 'done', stop: recording.stop, turns: recording.turns.length, usage: recording.usage, summary: s, text: recording.finalText, replay: true });
  return s;
}
