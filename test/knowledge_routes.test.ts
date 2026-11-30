import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { JarvisCoreService } from '../src/core/service.js';
import { Permission, type DeviceRecord } from '../src/core/types.js';
import { KnowledgeGraph } from '../src/knowledge/graph.js';
import { KnowledgeLearning } from '../src/knowledge/learning.js';
import { KnowledgeRoutes } from '../src/server/knowledgeRoutes.js';
import type { StudioStore } from '../src/studio/studioStore.js';

// TEMPORARY / TEST DATA: fake owner device, fake conversation, TOTP enabled with the code 123456.
const device = { id: 'dev-owner', permissions: [Permission.DEVICE_MANAGE] } as unknown as DeviceRecord;
const audit: string[] = [];
const jarvis = {
  audit: { record: (event: string) => { audit.push(event); } },
  deviceSecurity: { getTotpStatus: () => 'ENABLED', verifyStepUp: (_d: DeviceRecord, code: string) => code === '123456' },
} as unknown as JarvisCoreService;
const studioStore = { get: (id: string) => id === 'c1' ? { id: 'c1', messages: [
  { id: 'u1', role: 'user', content: 'Who owns the billing service?' }, { id: 'a1', role: 'assistant', content: 'The finance team owns it.' },
] } : undefined } as unknown as StudioStore;

function harness() {
  const graph = new KnowledgeGraph();
  const learning = new KnowledgeLearning(graph);
  const routes = new KnowledgeRoutes({
    jarvis, graph, learning, studioStore,
    readJsonBody: async (req) => (req as unknown as { body: unknown }).body,
    authorize: () => ({ valid: true, device }),
    json: () => undefined,
  });
  async function call(method: string, path: string, body?: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
    let result = { status: 0, data: {} as Record<string, unknown> };
    const deps = (routes as unknown as { deps: { json: unknown } }).deps;
    deps.json = (_res: ServerResponse, status: number, data: Record<string, unknown>) => { result = { status, data }; };
    const req = { method, headers: { 'x-session-id': 's1' }, body } as unknown as IncomingMessage;
    await routes.handle(req, {} as ServerResponse, new URL('http://127.0.0.1' + path));
    return result;
  }
  return { graph, learning, call };
}

test('a chat correction becomes a pending proposal; approval needs a fresh authenticator code', async () => {
  const { graph, call } = harness();
  const made = await call('POST', '/api/knowledge/corrections', { conversationId: 'c1', messageId: 'a1', correction: 'The platform team owns the billing service.' });
  assert.equal(made.status, 201);
  const proposal = made.data['proposal'] as { id: string; status: string; provenance: { question: string } };
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.provenance.question, 'Who owns the billing service?');
  assert.equal(graph.stats().nodes, 0, 'nothing enters the graph while pending');

  const noCode = await call('POST', `/api/knowledge/proposals/${proposal.id}/approve`, {});
  assert.equal(noCode.status, 401);
  const wrong = await call('POST', `/api/knowledge/proposals/${proposal.id}/approve`, { totpCode: '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(graph.stats().nodes, 0);

  const ok = await call('POST', `/api/knowledge/proposals/${proposal.id}/approve`, { totpCode: '123456' });
  assert.equal(ok.status, 200);
  assert.equal(graph.stats().nodes, 1);

  const revokeNoCode = await call('POST', `/api/knowledge/proposals/${proposal.id}/revoke`, {});
  assert.equal(revokeNoCode.status, 401);
  const revoked = await call('POST', `/api/knowledge/proposals/${proposal.id}/revoke`, { totpCode: '123456' });
  assert.equal(revoked.status, 200);
  assert.equal(graph.stats().nodes, 0, 'revoke cascades out of the graph');
  assert.ok(audit.includes('KNOWLEDGE_PROPOSED') && audit.includes('KNOWLEDGE_APPROVED') && audit.includes('KNOWLEDGE_REVOKED'));
});

test('rejecting needs no code and unknown conversations or credential-like corrections are refused', async () => {
  const { call, learning } = harness();
  const made = await call('POST', '/api/knowledge/answers', { conversationId: 'c1', messageId: 'a1' });
  const id = (made.data['proposal'] as { id: string }).id;
  assert.equal((await call('POST', `/api/knowledge/proposals/${id}/reject`, {})).status, 200);
  assert.equal(learning.get(id)?.status, 'rejected');
  assert.equal((await call('POST', '/api/knowledge/corrections', { conversationId: 'nope', messageId: 'a1', correction: 'x' })).status, 404);
  assert.equal((await call('POST', '/api/knowledge/corrections', { conversationId: 'c1', messageId: 'u1', correction: 'x' })).status, 404, 'only assistant messages can be corrected');
  assert.equal((await call('POST', '/api/knowledge/corrections', { conversationId: 'c1', messageId: 'a1', correction: 'token=abcd1234efgh5678' })).status, 400);
});
