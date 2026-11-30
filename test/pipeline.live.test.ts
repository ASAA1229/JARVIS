/**
 * LIVE verification of the shared reasoning pipeline against the real local Ollama (PR #111 follow-up).
 * Runs only when JARVIS_LIVE_OLLAMA=1 (optional JARVIS_LIVE_OLLAMA_MODEL, default llama3.2; OLLAMA_URL default
 * http://127.0.0.1:11434). When enabled it FAILS if Ollama or the model is missing; without the flag it registers a
 * skipped suite (a skip is not a pass). Uses real SQLite-backed memory layers; no network beyond loopback Ollama.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { OllamaProvider } from '../src/ai/ollamaProvider.js';
import type { AIMessage } from '../src/ai/aiProvider.js';
import { MemoryLayers } from '../src/memory/layers/memoryLayers.js';
import { MemoryManager } from '../src/memory/memoryManager.js';
import { PersonalMemoryStore } from '../src/memory/personalMemoryStore.js';
import { WorkingMemory } from '../src/memory/workingMemory.js';
import { ChatPipeline, type ModelHandle, type PipelineEvent, type PipelineRequest } from '../src/pipeline/index.js';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';

const LIVE = process.env.JARVIS_LIVE_OLLAMA === '1';
const MODEL = process.env.JARVIS_LIVE_OLLAMA_MODEL || 'llama3.2';
const URL_BASE = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const TOKEN = 'live-pipeline-owner-token-0123456789abcdef';

function handle(model: string, record?: AIMessage[][]): ModelHandle {
  const provider = new OllamaProvider({ baseUrl: URL_BASE, model, timeoutMs: 120_000 });
  return {
    id: 'ollama', model, local: true,
    async *stream(messages, options, signal) { record?.push(messages); yield* provider.stream(messages, { ...options, temperature: 0 }, signal); },
  };
}
async function collect(stream: AsyncGenerator<PipelineEvent>): Promise<PipelineEvent[]> { const out: PipelineEvent[] = []; for await (const e of stream) out.push(e); return out; }
const request = (over: Partial<PipelineRequest> = {}): PipelineRequest => ({
  text: 'On which day of the week do I deploy billing? Answer with just the day.', conversationId: 'live-conv', deviceId: 'dev-1', source: 'studio', history: [],
  persona: 'You are JARVIS, a concise local assistant.', ...over,
});

describe('live: reasoning pipeline against local Ollama', { skip: !LIVE && 'set JARVIS_LIVE_OLLAMA=1 to run against the real local Ollama' }, () => {
  test('Ollama is reachable and the model is installed', async () => {
    const health = await new OllamaProvider({ baseUrl: URL_BASE, model: MODEL }).healthCheck();
    assert.equal(health.available, true, 'Ollama must be running');
    assert.equal(health.modelAvailable, true, `${MODEL} must be installed (ollama list)`);
  });

  test('Studio and IDE share approved memory; pending and short-term never reach the prompt as facts; the real model answers from approved memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-live-pipeline-'));
    const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
    const layers = new MemoryLayers(repo, new MemoryManager(new PersonalMemoryStore(join(dir, 'mem.enc'), TOKEN), new WorkingMemory(), join(dir, 'cand.enc'), TOKEN));
    try {
      const approved = layers.remember('long_term', { content: 'The owner deploys billing on Fridays' });
      layers.approve(approved.id, 'owner');
      layers.remember('long_term', { content: 'The owner deploys billing on Mondays' }); // pending
      layers.remember('short_term', { content: 'billing deployment happens on Wednesday', conversationId: 'someone-else' });
      const prompts: AIMessage[][] = [];
      const pipeline = new ChatPipeline({ layers, models: () => [handle(MODEL, prompts)] });
      const web = await collect(pipeline.run(request({ source: 'studio', conversationId: 'live-web' }), new AbortController().signal));
      const ide = await collect(pipeline.run(request({ source: 'ide', conversationId: 'ide:key-1' }), new AbortController().signal));
      for (const events of [web, ide]) {
        const meta = events[0] as { meta: { sources: string[] } };
        assert.deepEqual(meta.meta.sources, ['memory:long_term'], 'same approved source for both access points');
        const done = events.at(-1) as { type: string; reply: string; local: boolean };
        assert.equal(done.type, 'done');
        assert.equal(done.local, true);
        assert.match(done.reply, /friday/i, `real model reply should use the approved fact, got: ${done.reply.slice(0, 120)}`);
        assert.doesNotMatch(done.reply, /monday|wednesday/i, 'pending or short-term text must not leak into the answer');
      }
      const sent = JSON.stringify(prompts);
      assert.match(sent, /Fridays/);
      assert.doesNotMatch(sent, /Mondays|Wednesday/);
      assert.equal(layers.counts().pending, 1, 'the pipeline never approves or adds durable memory');
    } finally { repo.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('short-term window stays out of factual recall after real turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-live-pipeline-'));
    const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
    const layers = new MemoryLayers(repo, new MemoryManager(new PersonalMemoryStore(join(dir, 'mem.enc'), TOKEN), new WorkingMemory(), join(dir, 'cand.enc'), TOKEN));
    try {
      const pipeline = new ChatPipeline({ layers, models: () => [handle(MODEL)] });
      await collect(pipeline.run(request({ text: 'Remember that my favourite colour is turquoise. Reply with OK.', conversationId: 'c-short' }), new AbortController().signal));
      assert.ok(layers.summarizeShortTerm('c-short').includes('turquoise'), 'turn recorded in short-term');
      assert.equal(layers.recall('turquoise', { layers: ['long_term', 'preference', 'project', 'organizational'] }).length, 0, 'not recallable as a fact');
      const prompts: AIMessage[][] = [];
      const second = new ChatPipeline({ layers, models: () => [handle(MODEL, prompts)] });
      const events = await collect(second.run(request({ text: 'What is my favourite colour? If you have no record, say "no record".', conversationId: 'other-conv' }), new AbortController().signal));
      assert.deepEqual((events[0] as { meta: { sources: string[] } }).meta.sources, []);
      assert.doesNotMatch(JSON.stringify(prompts), /turquoise/, 'another conversation never sees it');
    } finally { repo.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('streaming delivers several deltas before done', async () => {
    const pipeline = new ChatPipeline({ models: () => [handle(MODEL)] });
    const events = await collect(pipeline.run(request({ text: 'Count from one to ten in words, separated by commas.' }), new AbortController().signal));
    const deltas = events.filter((e) => e.type === 'delta');
    assert.ok(deltas.length >= 3, `expected a streamed reply, got ${deltas.length} deltas`);
    const done = events.at(-1) as { type: string; reply: string; stopped: boolean };
    assert.equal(done.type, 'done'); assert.equal(done.stopped, false);
    assert.equal(done.reply, deltas.map((d) => (d as { text: string }).text).join(''));
  });

  test('cancellation stops a real generation promptly and reports stopped', async () => {
    const pipeline = new ChatPipeline({ models: () => [handle(MODEL)] });
    const controller = new AbortController();
    let seen = 0; let abortedAt = 0; let last: PipelineEvent | undefined;
    for await (const event of pipeline.run(request({ text: 'Write a very long story about a robot, at least 800 words.' }), controller.signal)) {
      last = event;
      if (event.type === 'delta' && ++seen === 2) { abortedAt = Date.now(); controller.abort(); }
    }
    assert.ok(abortedAt > 0, 'got at least two deltas');
    assert.ok(Date.now() - abortedAt < 5000, 'stream ended within 5 s of the abort');
    assert.equal(last?.type, 'done');
    assert.equal((last as { stopped: boolean }).stopped, true);
  });

  test('model fallback: a missing first model falls back to the installed model before any token', async () => {
    const pipeline = new ChatPipeline({ models: () => [handle('jarvis-no-such-model-xyz'), handle(MODEL)] });
    const events = await collect(pipeline.run(request({ text: 'Reply with the single word: ready' }), new AbortController().signal));
    const done = events.at(-1) as { type: string; fellBack: boolean; model: string; reply: string };
    assert.equal(done.type, 'done');
    assert.equal(done.fellBack, true);
    assert.equal(done.model, MODEL);
    assert.ok(done.reply.length > 0);
  });

  test('all models unavailable ends in a typed error, not a hang', async () => {
    const pipeline = new ChatPipeline({ models: () => [handle('jarvis-no-such-model-1'), handle('jarvis-no-such-model-2')] });
    const events = await collect(pipeline.run(request({ text: 'hello' }), new AbortController().signal));
    assert.equal(events.at(-1)?.type, 'error');
  });
});
