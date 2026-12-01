import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AIMessage } from '../src/ai/aiProvider.js';
import { LanguageService } from '../src/language/service.js';
import { MemoryLayers } from '../src/memory/layers/memoryLayers.js';
import { MemoryManager } from '../src/memory/memoryManager.js';
import { PersonalMemoryStore } from '../src/memory/personalMemoryStore.js';
import { WorkingMemory } from '../src/memory/workingMemory.js';
import {
  ChatPipeline, detectIntent, detectIntentByRules, validateContext, type ModelHandle, type PipelineEvent, type PipelineRequest,
} from '../src/pipeline/index.js';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';

const TOKEN = 'pipeline-owner-token-0123456789abcdef-xyz';

interface Fake { handle: ModelHandle; prompts: AIMessage[][]; calls: number }

function fakeModel(name: string, behaviour: 'ok' | 'fail' | 'hang' | 'fail-after-token', reply = 'fine'): Fake {
  const fake: Fake = { prompts: [], calls: 0, handle: undefined as unknown as ModelHandle };
  fake.handle = {
    id: name, model: name, local: true,
    async *stream(messages, _options, signal) {
      fake.calls += 1;
      fake.prompts.push(messages);
      if (behaviour === 'fail') throw new Error('unavailable');
      if (behaviour === 'hang') await new Promise<void>((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
      yield reply;
      if (behaviour === 'fail-after-token') throw new Error('dropped');
    },
  };
  return fake;
}

const baseRequest = (over: Partial<PipelineRequest> = {}): PipelineRequest => ({
  text: 'What did I decide about the billing project?', conversationId: 'conv-1', deviceId: 'dev-1', source: 'studio', history: [], persona: 'You are JARVIS.', ...over,
});

async function collect(stream: AsyncGenerator<PipelineEvent>): Promise<PipelineEvent[]> {
  const events: PipelineEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test('pipeline runs its steps in order: spell-correct, intent, retrieval, validation, model, sources, learning', async () => {
  const order: string[] = [];
  const model = fakeModel('m1', 'ok', 'Answer using episode:e1');
  const original = model.handle.stream.bind(model.handle);
  model.handle.stream = (messages, options, signal) => { order.push('model'); return original(messages, options, signal); };
  const pipeline = new ChatPipeline({
    language: { correct: (text) => { order.push('spell'); return { corrected: text.replace('billng', 'billing'), changes: [{ from: 'billng', to: 'billing', start: text.indexOf('billng'), reason: 'terminology' }] }; } },
    classifier: async () => { order.push('intent-model'); return 'research'; },
    episodes: () => { order.push('episodes'); return [{ id: 'e1', text: 'Decided to invoice monthly.' }]; },
    graph: () => { order.push('graph'); return [{ label: 'graph:billing', content: 'billing -> invoices' }]; },
    rag: { retrieve: async () => { order.push('rag'); return []; } },
    learning: { recordEvent: (input) => { order.push(`learn:${input.kind}`); return null; } },
    models: () => { order.push('select-model'); return [model.handle]; },
  });
  const events = await collect(pipeline.run(baseRequest({ text: 'maybe sort of billng thing for the whole project that we all talked about together before now' }), new AbortController().signal));
  const meta = events.find((event) => event.type === 'meta');
  assert.ok(meta && meta.type === 'meta');
  assert.equal(meta.meta.corrected, true);
  assert.deepEqual(meta.meta.sources, ['episode:e1', 'graph:billing']);
  assert.ok(order.indexOf('spell') < order.indexOf('intent-model'));
  assert.ok(order.indexOf('intent-model') < order.indexOf('episodes'));
  assert.ok(order.indexOf('graph') < order.indexOf('select-model'));
  assert.ok(order.indexOf('select-model') < order.indexOf('model'));
  assert.ok(order.indexOf('model') < order.indexOf('learn:used_term'));
  const sentUser = model.prompts[0]!.at(-1)!;
  assert.match(sentUser.content, /billing/);
  assert.equal(events.at(-1)!.type, 'done');
});

test('intent rules cover chat, code, research, json and action; the local model only breaks ties and cannot invent labels', async () => {
  assert.equal(detectIntentByRules('```ts\nconst a = 1\n```').intent, 'code');
  assert.equal(detectIntentByRules('open notepad').intent, 'action');
  assert.equal(detectIntentByRules('{"a": 1}').intent, 'json');
  assert.equal(detectIntentByRules('Compare the two billing approaches and cite sources').intent, 'research');
  assert.equal(detectIntentByRules('hello there').intent, 'chat');
  let asked = 0;
  assert.equal(await detectIntent('open notepad', async () => { asked += 1; return 'chat'; }), 'action');
  assert.equal(asked, 0, 'a confident rule result never calls the model');
  const vague = 'I was wondering whether we might want to think about how all of this fits together somehow later';
  assert.equal(await detectIntent(vague, async () => 'research'), 'research');
  assert.equal(await detectIntent(vague, async () => 'nonsense' as never), 'chat');
  assert.equal(await detectIntent(vague, async () => { throw new Error('model down'); }), 'chat');
});

test('only approved context reaches the model; pending, revoked and rejected items are dropped', async () => {
  const model = fakeModel('m1', 'ok');
  const pipeline = new ChatPipeline({
    episodes: () => [
      { id: 'approved-ep', text: 'Billing uses monthly invoices.', status: 'approved' },
      { id: 'pending-ep', text: 'PENDING SECRET PLAN', status: 'pending' },
      { id: 'rejected-ep', text: 'REJECTED CLAIM', status: 'rejected' },
    ],
    models: () => [model.handle],
  });
  const events = await collect(pipeline.run(baseRequest(), new AbortController().signal));
  const prompt = JSON.stringify(model.prompts[0]);
  assert.match(prompt, /Billing uses monthly invoices/);
  assert.doesNotMatch(prompt, /PENDING SECRET PLAN|REJECTED CLAIM/);
  const meta = events[0]!;
  assert.ok(meta.type === 'meta' && meta.meta.sources.length === 1 && meta.meta.notes.some((note) => /dropped/.test(note)));
  const validated = validateContext([
    { label: 'a', content: 'x', kind: 'memory', status: 'approved' }, { label: 'b', content: 'y', kind: 'memory', revoked: true },
    { label: 'c', content: 'z', kind: 'rag', status: 'pending' }, { label: 'd', content: '   ', kind: 'memory' },
  ], { maxContextItems: 10, maxItemChars: 100 });
  assert.deepEqual(validated.items.map((item) => item.label), ['a']);
  assert.equal(validated.dropped, 3);
});

test('no matching evidence for a question about the owner gets the no-invention rule', async () => {
  const model = fakeModel('m1', 'ok');
  const pipeline = new ChatPipeline({ episodes: () => [], models: () => [model.handle] });
  await collect(pipeline.run(baseRequest(), new AbortController().signal));
  assert.match(JSON.stringify(model.prompts[0]), /Do not invent facts/);
});

test('RAG chunks arrive with citation numbers and labels', async () => {
  const model = fakeModel('m1', 'ok');
  const chunk = { id: 'c1', documentId: 'd1', content: 'Refunds take 5 days.', score: 1, scores: {}, meta: {}, citation: { n: 1, source: 'handbook.md', chunk: 2, totalChunks: 4, documentId: 'd1', collection: 'docs' } };
  const pipeline = new ChatPipeline({ rag: { retrieve: async () => [chunk as never] }, models: () => [model.handle] });
  const events = await collect(pipeline.run(baseRequest({ text: 'How do refunds work according to the handbook?' }), new AbortController().signal));
  assert.deepEqual((events[0] as { meta: { sources: string[] } }).meta.sources, ['rag:handbook.md#2']);
  assert.match(model.prompts[0]![1]!.content, /"citation":1/);
});

test('falls back to the next model when the first is unavailable, and reports it', async () => {
  const down = fakeModel('down', 'fail');
  const up = fakeModel('up', 'ok', 'from fallback');
  const events = await collect(new ChatPipeline({ models: () => [down.handle, up.handle] }).run(baseRequest({ text: 'hello there' }), new AbortController().signal));
  assert.equal(down.calls, 1);
  assert.equal(up.calls, 1);
  const done = events.at(-1)!;
  assert.ok(done.type === 'done' && done.model === 'up' && done.fellBack && done.reply === 'from fallback');
});

test('a model that never produces a first token times out and the next model answers', async () => {
  const slow = fakeModel('slow', 'hang');
  const fast = fakeModel('fast', 'ok');
  const pipeline = new ChatPipeline({ models: () => [slow.handle, fast.handle], limits: { firstTokenTimeoutMs: 40 } });
  const events = await collect(pipeline.run(baseRequest({ text: 'hello there' }), new AbortController().signal));
  const done = events.at(-1)!;
  assert.ok(done.type === 'done' && done.model === 'fast' && done.fellBack);
});

test('when every model fails the pipeline reports a timeout or error and stores no fake reply', async () => {
  const slow = fakeModel('slow', 'hang');
  const events = await collect(new ChatPipeline({ models: () => [slow.handle], limits: { firstTokenTimeoutMs: 30 } }).run(baseRequest({ text: 'hello there' }), new AbortController().signal));
  const last = events.at(-1)!;
  assert.ok(last.type === 'error' && last.kind === 'timeout' && last.reply === '');
  const none = await collect(new ChatPipeline({ models: () => [] }).run(baseRequest({ text: 'hello there' }), new AbortController().signal));
  assert.ok(none.at(-1)!.type === 'error');
});

test('an error after the first token is surfaced instead of mixing two models', async () => {
  const flaky = fakeModel('flaky', 'fail-after-token', 'partial');
  const spare = fakeModel('spare', 'ok');
  const events = await collect(new ChatPipeline({ models: () => [flaky.handle, spare.handle] }).run(baseRequest({ text: 'hello there' }), new AbortController().signal));
  const last = events.at(-1)!;
  assert.ok(last.type === 'error' && last.reply === 'partial');
  assert.equal(spare.calls, 0);
});

test('context limit: context and old history are trimmed, the question is kept, and the user is told', async () => {
  const model = fakeModel('m1', 'ok');
  const pipeline = new ChatPipeline({
    episodes: () => Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, text: 'x'.repeat(900) })),
    models: () => [model.handle], limits: { maxPromptChars: 2200, maxItemChars: 900 },
  });
  const history = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `turn ${i} ` + 'y'.repeat(300) }));
  const events = await collect(pipeline.run(baseRequest({ history }), new AbortController().signal));
  const sent = model.prompts[0]!;
  const total = sent.reduce((sum, message) => sum + message.content.length, 0);
  assert.ok(total < 3200, `prompt stays near the budget (${total})`);
  assert.equal(sent.at(-1)!.content, 'What did I decide about the billing project?');
  assert.ok(sent.some((m) => m.content.includes('turn 9')), 'the newest turn survives');
  assert.ok(!sent.some((m) => m.content.includes('turn 0 ')), 'the oldest turn is trimmed');
  const meta = events[0] as { meta: { notes: string[] } };
  assert.ok(meta.meta.notes.some((note) => /trimmed/.test(note)));
});

test('aborting (Stop) ends with stopped=true and keeps the partial reply', async () => {
  const controller = new AbortController();
  const streaming: ModelHandle = {
    id: 's', model: 's', local: true,
    async *stream() { yield 'one '; controller.abort(); yield 'two'; },
  };
  const events = await collect(new ChatPipeline({ models: () => [streaming] }).run(baseRequest({ text: 'hello there' }), controller.signal));
  const done = events.at(-1)!;
  assert.ok(done.type === 'done' && done.stopped && done.reply.startsWith('one'));
});

test('web and IDE share one memory service: approved long-term memory is visible to both, pending and short-term are not facts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pipeline-'));
  const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
  const manager = new MemoryManager(new PersonalMemoryStore(join(dir, 'mem.enc'), TOKEN), new WorkingMemory(), join(dir, 'cand.enc'), TOKEN);
  const layers = new MemoryLayers(repo, manager);
  try {
    const approved = layers.remember('long_term', { content: 'The owner deploys billing on Fridays' });
    layers.approve(approved.id, 'owner');
    layers.remember('long_term', { content: 'The owner secretly deploys billing on Mondays' }); // stays pending
    layers.remember('short_term', { content: 'billing chatter from a conversation', conversationId: 'other' });
    const model = fakeModel('m1', 'ok', 'reply');
    const learned: string[] = [];
    const pipeline = new ChatPipeline({ layers, learning: { recordEvent: (input) => { learned.push(input.kind); return null; } }, models: () => [model.handle] });
    const web = await collect(pipeline.run(baseRequest({ text: 'When do I deploy billing?', source: 'studio', conversationId: 'conv-web' }), new AbortController().signal));
    const ide = await collect(pipeline.run(baseRequest({ text: 'When do I deploy billing?', source: 'ide', conversationId: 'ide:key-1' }), new AbortController().signal));
    for (const events of [web, ide]) {
      const meta = events[0] as { meta: { sources: string[] } };
      assert.deepEqual(meta.meta.sources, ['memory:long_term']);
    }
    const prompts = JSON.stringify(model.prompts);
    assert.match(prompts, /deploys billing on Fridays/);
    assert.doesNotMatch(prompts, /Mondays|billing chatter/);
    // Short-term is stored per conversation, in its own layer, and is not recalled as a long-term fact.
    assert.ok(layers.summarizeShortTerm('conv-web').includes('assistant: reply'));
    assert.ok(layers.summarizeShortTerm('ide:key-1').includes('user: When do I deploy billing?'));
    assert.equal(layers.recall('reply', { layers: ['long_term'] }).length, 0);
    assert.equal(layers.counts().pending, 1, 'the pipeline never approves or adds durable memory');
    assert.deepEqual(learned, [], 'no corrections happened, so no learning events');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approved terms are corrected; generic dictionary guesses, code and URLs are left alone; learning events stay events', async () => {
  const language = new LanguageService();
  language.terms.add({ term: 'Kubernetes', expansion: 'container orchestrator', scope: 'user' });
  language.terms.add({ term: 'Zorblaxer', expansion: 'unapproved term', scope: 'user' }, 'pending');
  const model = fakeModel('m1', 'ok');
  const events: Array<{ kind: string; text: string }> = [];
  const pipeline = new ChatPipeline({ language, learning: { recordEvent: (input) => { events.push({ kind: input.kind, text: input.text }); return null; } }, models: () => [model.handle] });
  await collect(pipeline.run(baseRequest({ text: 'explain teh recipe and the kubernets zorblaxr in `teh.ts` at https://x.io/teh' }), new AbortController().signal));
  const sent = model.prompts[0]!.at(-1)!.content;
  assert.match(sent, /`teh\.ts`/);
  assert.match(sent, /https:\/\/x\.io\/teh/);
  assert.match(sent, /^explain /, 'generic capitalisation guess is not applied');
  assert.match(sent, /recipe(?!s)/, 'generic spelling guess is not applied');
  assert.match(sent, /Kubernetes/, 'an approved term is corrected');
  assert.doesNotMatch(sent, /Zorblaxer/, 'a pending term is never applied');
  assert.ok(events.some((event) => event.text === 'Kubernetes'));
  for (const event of events) assert.equal(event.kind, 'used_term');
});
