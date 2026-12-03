// One model turn. Used by the Vercel function and by local scripts. System prompt, tools and
// model are fixed here, so the endpoint cannot be used as a general-purpose Claude proxy.

import Anthropic from '@anthropic-ai/sdk';
import { MODEL, EFFORT, MAX_TOKENS, MAX_TURNS, SYSTEM, TOOLS } from '../public/lib/agent-spec.js';

export class StepError extends Error {
  constructor(code, status, message, retryAfter = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const KICKOFF = /^Rules have booked \d{1,4} bank line\(s\)\. \d{1,4} inflow\(s\) are still open\. Resolve each one: book it with propose_match, flag it, or classify it\. Start with list_open_transactions\.$/;
const ASSISTANT_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'fallback']);
export const MAX_BODY_BYTES = 600 * 1024;

// Only conversations this app produces are forwarded: the fixed kickoff, then assistant turns
// and tool results.
export function validateMessages(messages) {
  const bad = (m) => { throw new StepError('bad_request', 400, m); };
  if (!Array.isArray(messages) || !messages.length) bad('messages must be a non-empty array');
  if (messages.length > MAX_TURNS * 2 + 1) bad('conversation is longer than the turn limit');
  messages.forEach((m, i) => {
    const want = i % 2 === 0 ? 'user' : 'assistant';
    if (!m || m.role !== want) bad(`message ${i} must have role ${want}`);
    if (i === 0) {
      if (typeof m.content !== 'string' || !KICKOFF.test(m.content)) bad('first message must be the Ledgerline kickoff');
      return;
    }
    if (!Array.isArray(m.content) || !m.content.length) bad(`message ${i} content must be an array`);
    for (const b of m.content) {
      if (!b || typeof b !== 'object') bad(`message ${i} has a bad block`);
      if (want === 'user') {
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || typeof b.content !== 'string') bad(`message ${i}: user turns may only carry tool results`);
        if (b.content.length > 40000) bad(`message ${i}: tool result too large`);
      } else if (!ASSISTANT_BLOCKS.has(b.type)) bad(`message ${i}: unexpected block ${b.type}`);
    }
  });
  if (messages.length % 2 === 0) bad('the last message must be from the user');
}

export async function step({ messages, apiKey, client }) {
  validateMessages(messages);
  const anthropic = client || new Anthropic({ apiKey, maxRetries: 1, timeout: 240_000 });
  try {
    const res = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system: SYSTEM,
      tools: TOOLS,
      messages,
      output_config: { effort: EFFORT },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    return { content: res.content, stop_reason: res.stop_reason, usage: res.usage, model: res.model };
  } catch (e) {
    if (e instanceof StepError) throw e;
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new StepError('bad_key', 401, 'The API key was rejected.');
    if (e instanceof Anthropic.RateLimitError) throw new StepError('rate_limited', 429, 'The model API is rate limiting this key.', Number(e.headers?.get?.('retry-after')) || 20);
    if (e instanceof Anthropic.BadRequestError) throw new StepError('upstream_rejected', 400, `The model API rejected the request: ${e.message}`.slice(0, 300));
    if (e instanceof Anthropic.InternalServerError) throw new StepError('upstream_busy', 503, 'The model API is overloaded or failing; try again shortly.', 15);
    if (e instanceof Anthropic.APIConnectionError) throw new StepError('upstream_unreachable', 502, 'Could not reach the model API.', 10);
    if (e instanceof Anthropic.APIError) throw new StepError('upstream_error', 502, `Model API error ${e.status ?? ''}`.trim(), 10);
    throw e;
  }
}
