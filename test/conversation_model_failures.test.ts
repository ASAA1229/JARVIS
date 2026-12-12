import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProviderRouter, providerRouter, TIMEOUTS_BEFORE_COOLDOWN } from '../src/ai/providerRouter.js';
import { CONVERSATION_RESPONSE_SCHEMA } from '../src/conversation/promptContract.js';
import {
  answerConversationalMessageResult, CONVERSATION_CONTEXT_TOKENS, CONVERSATION_HISTORY_CHAR_BUDGET, CONVERSATION_PROMPT_CHAR_BUDGET, CONVERSATION_REPLY_TOKENS,
  conversationFailureMessage, fitHistoryToBudget,
} from '../src/conversation/conversationalAssistant.js';

/** HUD "Ollama is not running" reports: each failure gets its real reason, slow replies do not lock Ollama out. */
type Mode = 'ok' | 'bad-shape' | 'not-json' | 'slow' | 'http-404';
let mode: Mode = 'ok';
const bodies: Array<{ messages: Array<{ role: string; content: string }>; options?: Record<string, unknown>; format?: unknown }> = [];
let server: Server;
const QUESTION = 'Compose a short haiku about rivers';
const VALID = { intent: 'conversation', answer: 'Water finds its way.', needsClarification: false, followUpQuestion: null, confidence: 0.8, safetyNotes: [] };

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      const reply = (content: string) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ message: { role: 'assistant', content }, done: true })); };
      if (mode === 'http-404') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"model not found"}'); return; }
      if (mode === 'slow') { setTimeout(() => { if (!res.destroyed) reply(JSON.stringify(VALID)); }, 1600); return; }
      if (mode === 'bad-shape') return reply('{"answer":"hi"}');
      if (mode === 'not-json') return reply('Sure! Here is a haiku.');
      return reply(JSON.stringify(VALID));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.OLLAMA_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.OLLAMA_MODEL = 'llama3.2:1b';
  process.env.OLLAMA_TIMEOUT = '1';
});
after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => { mode = 'ok'; bodies.length = 0; providerRouter.reportSuccess('local'); });

const ask = (history: Array<{ role: 'user' | 'assistant'; content: string }> = []) => answerConversationalMessageResult(QUESTION, [], history);

test('a valid reply is returned; the request pins the context window, reply size and response schema', async () => {
  const result = await ask();
  assert.equal(result?.answer, 'Water finds its way.');
  assert.equal(result?.failure, undefined);
  assert.equal(bodies[0]?.options?.num_ctx, CONVERSATION_CONTEXT_TOKENS);
  assert.equal(bodies[0]?.options?.num_predict, CONVERSATION_REPLY_TOKENS);
  assert.deepEqual(bodies[0]?.format, JSON.parse(JSON.stringify(CONVERSATION_RESPONSE_SCHEMA)), 'the reply is constrained to the response schema');
});

test('a long conversation is trimmed to fit the context window, newest turns kept', async () => {
  const history = Array.from({ length: 20 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `turn ${i} ` + 'x'.repeat(1500) }));
  await ask(history);
  const sent = bodies[0]!.messages.reduce((total, m) => total + m.content.length, 0);
  assert.ok(sent <= CONVERSATION_PROMPT_CHAR_BUDGET, `prompt ${sent} chars exceeds ${CONVERSATION_PROMPT_CHAR_BUDGET}`);
  const user = JSON.parse(bodies[0]!.messages.at(-1)!.content) as { conversation_history: Array<{ content: string }> };
  assert.ok(user.conversation_history.length > 0 && user.conversation_history.length < 20);
  assert.ok(JSON.stringify(user.conversation_history).length <= CONVERSATION_HISTORY_CHAR_BUDGET + 2, 'history stays within its own budget');
  assert.match(user.conversation_history.at(-1)!.content, /^turn 19 /);
});

test('an unusable reply says so instead of claiming Ollama is not running, and does not pause Ollama', async () => {
  for (const m of ['bad-shape', 'not-json'] as const) {
    mode = m;
    const result = await ask();
    assert.equal(result?.failure, 'unusable_reply');
    assert.doesNotMatch(result!.answer, /not running/i);
    assert.equal(providerRouter.retryInSeconds('local'), 0);
  }
});

test('one timeout reports the real reason, is not retried, and does not start the cooldown', async () => {
  mode = 'slow';
  const result = await ask();
  assert.equal(result?.failure, 'timeout');
  assert.match(result!.answer, /running but did not answer within 1 seconds/);
  assert.equal(bodies.length, 1, 'a timed-out request is not repeated');
  assert.equal(providerRouter.retryInSeconds('local'), 0);
  mode = 'ok';
  assert.equal((await ask())?.answer, 'Water finds its way.', 'the next question goes straight to Ollama');
});

test('repeated timeouts start the cooldown, and the HUD says how long it lasts', async () => {
  mode = 'slow';
  for (let i = 0; i < TIMEOUTS_BEFORE_COOLDOWN; i += 1) assert.equal((await ask())?.failure, 'timeout');
  const sentBefore = bodies.length;
  const paused = await ask();
  assert.equal(paused?.failure, 'cooldown');
  assert.match(paused!.answer, /pausing it for \d+ more seconds/);
  assert.equal(bodies.length, sentBefore, 'no request is sent during the cooldown');
});

test('a missing model reports the HTTP error, and an unreachable Ollama says it could not be reached', async () => {
  mode = 'http-404';
  const missing = await ask();
  assert.equal(missing?.failure, 'http_error');
  assert.match(missing!.answer, /HTTP 404/);
  providerRouter.reportSuccess('local');
  const saved = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://127.0.0.1:9';
  try {
    const down = await ask();
    assert.equal(down?.failure, 'unreachable');
    assert.match(down!.answer, /could not reach Ollama/);
  } finally { process.env.OLLAMA_URL = saved; }
});

test('router: only consecutive timeouts trigger the cooldown; other failures still do immediately', () => {
  let now = 0;
  const router = new ProviderRouter(() => ({}), () => now);
  router.reportFailure('local', 'timeout');
  assert.equal(router.retryInSeconds('local'), 0);
  router.reportSuccess('local');
  router.reportFailure('local', 'timeout');
  assert.equal(router.retryInSeconds('local'), 0, 'a success in between resets the count');
  router.reportFailure('local', 'timeout');
  assert.equal(router.retryInSeconds('local'), 60);
  now = 30_000;
  assert.equal(router.retryInSeconds('local'), 30);
  now = 61_000;
  assert.equal(router.retryInSeconds('local'), 0);
  router.reportFailure('local', 'network');
  assert.equal(router.retryInSeconds('local'), 60);
  router.reportSuccess('local');
  router.reportFailure('local');
  assert.equal(router.retryInSeconds('local'), 60, 'callers that pass no kind keep the old behaviour');
});

test('fitHistoryToBudget keeps whole newest messages in order and never exceeds the budget', () => {
  const h = [{ role: 'user' as const, content: 'a'.repeat(100) }, { role: 'assistant' as const, content: 'b'.repeat(100) }, { role: 'user' as const, content: 'c'.repeat(100) }];
  assert.deepEqual(fitHistoryToBudget(h, 10_000), h);
  assert.deepEqual(fitHistoryToBudget(h, 300).map((m) => m.content[0]), ['b', 'c']);
  assert.deepEqual(fitHistoryToBudget(h, 50), []);
  assert.deepEqual(fitHistoryToBudget(h, -5), []);
});

test('every failure reason has its own message', () => {
  const reasons = ['timeout', 'unreachable', 'cooldown', 'unusable_reply', 'http_error', 'rate_limited', 'not_configured'] as const;
  const texts = reasons.map((r) => conversationFailureMessage(r, { seconds: 7, status: 404 }));
  assert.equal(new Set(texts).size, reasons.length);
  assert.equal(texts.filter((t) => /Check that Ollama is running/.test(t)).length, 1, 'only "unreachable" tells the owner to check Ollama is running');
});
