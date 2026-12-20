import test from 'node:test';
import assert from 'node:assert/strict';
import { isLocalModelHost, localModelHosts, ollamaEnabled } from '../src/ai/modelHosts.js';
import { loadProviders, ProviderRouter } from '../src/ai/providerRouter.js';
import { loadBackends } from '../src/ai/providerEnv.js';
import { resolveLocalEmbeddingEndpoint } from '../src/memory/semanticIndex.js';
import { conversationFailureMessage } from '../src/conversation/conversationalAssistant.js';

const VM = { OLLAMA_URL: 'http://ollama:11434', JARVIS_AI_LOCAL_HOSTS: 'ollama', OLLAMA_MODEL: 'llama3.2:3b' };

test('only loopback and declared single-label service names count as local model hosts', () => {
  assert.equal(isLocalModelHost('127.0.0.1', {}), true);
  assert.equal(isLocalModelHost('ollama', {}), false);
  assert.equal(isLocalModelHost('ollama', VM), true);
  assert.equal(isLocalModelHost('OLLAMA', VM), true);
  // Public DNS names and IPs cannot be declared local.
  assert.deepEqual([...localModelHosts({ JARVIS_AI_LOCAL_HOSTS: 'ollama, api.openai.com, 10.0.0.5, bad_name, model-1' })], ['ollama', 'model-1']);
});

test('the ollama sidecar on the VM is routed as local (private data allowed, free)', () => {
  const local = loadProviders(VM).find((provider) => provider.id === 'local');
  assert.equal(local?.local, true);
  assert.equal(local?.cost, 'free');
  assert.equal(local?.baseUrl, 'http://ollama:11434');
  const decision = new ProviderRouter(() => VM).route({ taskType: 'conversation', containsPrivateData: true });
  assert.equal(decision.provider?.id, 'local');
  assert.equal(resolveLocalEmbeddingEndpoint(VM)?.url, 'http://ollama:11434/api/embed');
  assert.equal(loadBackends(VM).find((backend) => backend.id === 'ollama')?.local, true);
  // Without the declaration the same URL stays remote: refused unless JARVIS_AI_ALLOW_REMOTE, never for private data.
  const undeclared = { OLLAMA_URL: 'http://ollama:11434' };
  assert.equal(loadProviders(undeclared).some((provider) => provider.id === 'local'), false);
  assert.equal(resolveLocalEmbeddingEndpoint(undeclared), null);
});

test('JARVIS_AI_PROVIDER=none runs without a model and says so', () => {
  const none = { ...VM, JARVIS_AI_PROVIDER: 'none' };
  assert.equal(ollamaEnabled(none), false);
  assert.equal(ollamaEnabled({}), true);
  assert.equal(loadProviders(none).length, 0);
  assert.equal(loadBackends(none).length, 0);
  const decision = new ProviderRouter(() => none).route({ taskType: 'conversation', containsPrivateData: true });
  assert.equal(decision.provider, null);
  const saved = process.env.JARVIS_AI_PROVIDER;
  try {
    process.env.JARVIS_AI_PROVIDER = 'none';
    assert.match(conversationFailureMessage('not_configured'), /without a language model \(degraded mode\)/);
    delete process.env.JARVIS_AI_PROVIDER;
    assert.match(conversationFailureMessage('not_configured'), /No AI provider is available/);
  } finally {
    if (saved === undefined) delete process.env.JARVIS_AI_PROVIDER; else process.env.JARVIS_AI_PROVIDER = saved;
  }
});
