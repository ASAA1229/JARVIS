import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BulkApprovalError, BulkApprovalService, UNDO_WINDOW_MS } from '../src/approvals/bulkApproval.js';
import { ApprovalQueueRegistry, approvalQueues, registerApprovalQueue, type ApprovalQueue, type QueueItem } from '../src/approvals/queueRegistry.js';
import { createEpisodeQueue, createMemoryCandidateQueue, createTaskQueue, type TaskApprovalHost } from '../src/approvals/queues.js';
import { classifyTaskRisk } from '../src/approvals/taskRisk.js';
import { EpisodeStore } from '../src/learning/episodeStore.js';
import { MemoryLayers } from '../src/memory/layers/memoryLayers.js';
import { MemoryManager } from '../src/memory/memoryManager.js';
import { PersonalMemoryStore } from '../src/memory/personalMemoryStore.js';
import { WorkingMemory } from '../src/memory/workingMemory.js';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';

const TOKEN = 'bulk-owner-token-0123456789abcdef-xyz';
const ctx = { actor: 'dev-owner', sessionId: 'sess-1' };

function setup(now: () => number = Date.now) {
  const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
  const registry = new ApprovalQueueRegistry();
  const audit: Array<{ type: string; details: Record<string, unknown> }> = [];
  let stepUps = 0;
  const bulk = new BulkApprovalService({
    repo, registry, now,
    audit: { record: (type, details) => { audit.push({ type, details }); } },
    totpEnabled: () => true,
    verifyStepUp: (code) => { stepUps += 1; return code === '123456'; },
  });
  return { repo, registry, audit, bulk, stepUps: () => stepUps };
}

function fakeQueue(id: string, items: QueueItem[], extra: Partial<ApprovalQueue> = {}) {
  const state = new Map(items.map((item) => [item.id, 'pending']));
  const queue: ApprovalQueue = {
    id, label: id, kind: 'learning',
    list: () => items.filter((item) => state.get(item.id) === 'pending'),
    approve: (itemId) => { state.set(itemId, 'approved'); return { was: 'approved' }; },
    reject: (itemId) => { state.set(itemId, 'rejected'); return { was: 'rejected' }; },
    undo: (itemId) => { state.set(itemId, 'pending'); },
    ...extra,
  };
  return { queue, state };
}

const item = (id: string, source: string, project: string | undefined, createdAt: number, extra: Partial<QueueItem> = {}): QueueItem => ({ id, title: 'item ' + id, source, project, createdAt, ...extra });

test('queue registry: register, duplicate refusal, unregister, parent visibility', () => {
  const registry = new ApprovalQueueRegistry();
  const { queue } = fakeQueue('browser-pages', []);
  const off = registry.register(queue);
  assert.equal(registry.get('browser-pages'), queue);
  assert.throws(() => registry.register(queue), /already registered/);
  assert.throws(() => registry.register({ ...queue, id: 'Bad Id' }), /Queue id/);
  assert.throws(() => registry.register({ id: 'nofns', label: 'x' } as unknown as ApprovalQueue), /list, approve and reject/);
  off();
  assert.equal(registry.get('browser-pages'), undefined);
  const global = fakeQueue('terminology-terms', []).queue;
  const unregister = registerApprovalQueue(global);
  try {
    const child = new ApprovalQueueRegistry(approvalQueues);
    assert.equal(child.get('terminology-terms'), global);
    assert.ok(child.all().includes(global));
  } finally { unregister(); }
});

test('bulk approve with filters, confirmation count, batch id and audit entry', async () => {
  const { registry, bulk, audit, repo } = setup();
  const day = 86_400_000;
  const { queue, state } = fakeQueue('q', [
    item('1', 'vscode', 'alpha', 1 * day), item('2', 'vscode', 'beta', 2 * day), item('3', 'feedback', 'alpha', 3 * day), item('4', 'vscode', 'alpha', 4 * day),
  ]);
  registry.register(queue);
  const preview = await bulk.preview('q', 'approve', { source: 'vscode', project: 'alpha' });
  assert.equal(preview.count, 2);
  assert.equal(preview.reversible, true);
  assert.equal((await bulk.preview('q', 'approve', { from: 3 * day })).count, 2);
  assert.equal((await bulk.preview('q', 'approve', { to: 2 * day })).count, 2);

  await assert.rejects(bulk.execute({ queueId: 'q', action: 'approve', filter: { source: 'vscode' }, expectedCount: 99, confirm: true, context: ctx }), (e: unknown) => e instanceof BulkApprovalError && e.code === 'count_changed');
  await assert.rejects(bulk.execute({ queueId: 'q', action: 'approve', filter: { source: 'vscode' }, expectedCount: 3, confirm: false, context: ctx }), /confirmation/i);
  assert.equal(state.get('1'), 'pending');

  const result = await bulk.execute({ queueId: 'q', action: 'approve', filter: { source: 'vscode', project: 'alpha' }, expectedCount: 2, confirm: true, context: ctx });
  assert.equal(result.succeeded, 2);
  assert.equal(state.get('1'), 'approved');
  assert.equal(state.get('4'), 'approved');
  assert.equal(state.get('2'), 'pending');
  const entries = audit.filter((entry) => entry.type === 'BULK_APPROVAL_BATCH_EXECUTED');
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.details['batchId'], result.batchId);
  assert.deepEqual(entries[0]?.details['itemIds'], ['1', '4']);
  assert.equal(repo.batches.get(result.batchId)?.items.length, 2);
  assert.equal(bulk.listBatches()[0]?.canUndo, true);
});

test('bulk reject, then undo within the window and refusal after it', async () => {
  let clock = 1_000_000;
  const { registry, bulk, repo } = setup(() => clock);
  const { queue, state } = fakeQueue('q', [item('1', 's', undefined, 1), item('2', 's', undefined, 2)]);
  registry.register(queue);
  const rejected = await bulk.execute({ queueId: 'q', action: 'reject', expectedCount: 2, confirm: true, context: ctx });
  assert.equal(state.get('1'), 'rejected');
  clock += UNDO_WINDOW_MS - 1000;
  const undone = await bulk.undo(rejected.batchId, ctx);
  assert.equal(undone.restored, 2);
  assert.equal(state.get('1'), 'pending');
  assert.equal(repo.batches.get(rejected.batchId)?.status, 'undone');
  await assert.rejects(bulk.undo(rejected.batchId, ctx), (e: unknown) => e instanceof BulkApprovalError && e.code === 'already_undone');

  const second = await bulk.execute({ queueId: 'q', action: 'approve', expectedCount: 2, confirm: true, context: ctx });
  clock += UNDO_WINDOW_MS + 1;
  await assert.rejects(bulk.undo(second.batchId, ctx), (e: unknown) => e instanceof BulkApprovalError && e.code === 'undo_window_expired');
  assert.equal(state.get('1'), 'approved');
  assert.equal(bulk.listBatches().find((b) => b.id === second.batchId)?.canUndo, false);
});

test('one failing item does not stop the batch and is not undone', async () => {
  const { registry, bulk } = setup();
  const { queue } = fakeQueue('q', [item('1', 's', undefined, 1), item('2', 's', undefined, 2)], {
    approve: (id) => { if (id === '1') throw new Error('boom'); return undefined; },
  });
  registry.register(queue);
  const result = await bulk.execute({ queueId: 'q', action: 'approve', expectedCount: 2, confirm: true, context: ctx });
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
});

test('cascade: undoing a memory-candidate batch removes memory, index and returns candidates to pending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bulk-'));
  try {
    const longTerm = new PersonalMemoryStore(join(dir, 'mem.enc'), TOKEN);
    const manager = new MemoryManager(longTerm, new WorkingMemory(), join(dir, 'cand.enc'), TOKEN);
    manager.propose('dev', 'preference', 'I like dark roast coffee in the morning', { kind: 'feedback' });
    manager.propose('dev', 'general', 'My team stand-up is at nine', { kind: 'conversation' });
    const { registry, bulk } = setup();
    registry.register(createMemoryCandidateQueue(manager));
    const approved = await bulk.execute({ queueId: 'memory-candidates', action: 'approve', expectedCount: 2, confirm: true, context: ctx });
    assert.equal(longTerm.active().length, 2);
    const memoryIds = longTerm.active().map((m) => m.id);
    await bulk.undo(approved.batchId, ctx);
    assert.equal(longTerm.active().length, 0);
    for (const id of memoryIds) assert.equal(manager.index.verifyRemoved(id), true);
    assert.equal(manager.listCandidates('pending').length, 2);
    assert.match(manager.listCandidates('pending')[0]!.content, /coffee|stand-up/);

    // Reject then undo restores the discarded text.
    const rejected = await bulk.execute({ queueId: 'memory-candidates', action: 'reject', expectedCount: 2, confirm: true, context: ctx });
    assert.equal(manager.listCandidates('pending').length, 0);
    await bulk.undo(rejected.batchId, ctx);
    assert.ok(manager.listCandidates('pending').some((c) => c.content.includes('dark roast coffee')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cascade: undoing an episode batch un-indexes documents and removes project memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bulk-ep-'));
  try {
    const store = new EpisodeStore(join(dir, 'ep.enc'), TOKEN);
    for (const [i, ws] of ['repo-a', 'repo-b'].entries()) {
      store.ingest({ schemaVersion: 1, id: `episode-id-000${i}`, source: 'vscode', startedAt: '2026-11-01T10:00:00Z', assistantGenerated: false, workspace: ws, prompt: `fix the ${ws} build`, steps: [] }, 'key1');
    }
    const { registry, bulk, repo } = setup();
    const layers = new MemoryLayers(repo);
    const indexed: string[] = [];
    const removed: string[] = [];
    registry.register(createEpisodeQueue(store, {
      layers, index: (_d, stored) => { const id = 'doc-' + stored.id; indexed.push(id); return id; }, unindex: (_d, ids) => { removed.push(...ids); },
    }));
    const approved = await bulk.execute({ queueId: 'vscode-episodes', action: 'approve', filter: { project: 'repo-a' }, expectedCount: 1, confirm: true, context: ctx });
    assert.equal(store.list('approved').length, 1);
    assert.equal(layers.recall('build', { layers: ['project'], project: 'repo-a' }).length, 1);
    assert.equal(layers.recall('build', { layers: ['project'], project: 'repo-b' }).length, 0);
    await bulk.undo(approved.batchId, ctx);
    assert.equal(store.list('pending').length, 2);
    assert.deepEqual(removed, indexed);
    assert.equal(layers.recall('build').length, 0);
    assert.equal(repo.memoryItems.count({ layer: 'project' }), 0);

    const rejected = await bulk.execute({ queueId: 'vscode-episodes', action: 'reject', expectedCount: 2, confirm: true, context: ctx });
    assert.equal(store.list('rejected').length, 2);
    await bulk.undo(rejected.batchId, ctx);
    assert.equal(store.list('pending').length, 2);
    assert.match(store.get('episode-id-0000')!.episode.prompt ?? '', /repo-a/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function taskHost(tasks: Array<{ approvalId: string; operation: string; tier: string; parameters?: Record<string, unknown> }>) {
  const approved: string[] = [];
  const rejected: string[] = [];
  const host: TaskApprovalHost = {
    listTasks: () => tasks.filter((t) => !approved.includes(t.approvalId) && !rejected.includes(t.approvalId)).map((t) => ({
      id: 'task-' + t.approvalId, state: 'AWAITING_APPROVAL', operation: t.operation, createdAt: 1, requestText: 'do ' + t.operation, approvalId: t.approvalId, ...(t.parameters ? { parameters: t.parameters } : {}),
    })),
    approveTask: async (id) => { approved.push(id); return { success: true, state: 'COMPLETED' }; },
    rejectTask: async (id) => { rejected.push(id); },
    approvalRiskTier: (id) => tasks.find((t) => t.approvalId === id)?.tier,
  };
  return { host, approved, rejected };
}

test('task approval batch needs one fresh TOTP, excludes high-risk by default and is not reversible', async () => {
  const { registry, bulk, stepUps } = setup();
  const { host, approved } = taskHost([
    { approvalId: 'a1', operation: 'app:launch', tier: 'MEDIUM' },
    { approvalId: 'a2', operation: 'system:get_os_info', tier: 'LOW' },
    { approvalId: 'a3', operation: 'workspace:delete', tier: 'MEDIUM', parameters: { root: 'r', path: 'x.txt' } },
    { approvalId: 'a4', operation: 'ai:model_build', tier: 'HIGH' },
    { approvalId: 'a5', operation: 'gateway:site_create', tier: 'HIGH' },
  ]);
  registry.register(createTaskQueue(host));
  const preview = await bulk.preview('task-approvals', 'approve');
  assert.equal(preview.count, 2);
  assert.equal(preview.excluded?.count, 3);
  assert.equal(preview.requiresStepUp, true);
  assert.equal(preview.reversible, false);
  assert.match(preview.note, /cannot be rolled back/);

  // No code / wrong code: nothing approved.
  await assert.rejects(bulk.execute({ queueId: 'task-approvals', action: 'approve', expectedCount: 2, confirm: true, context: ctx }), (e: unknown) => e instanceof BulkApprovalError && e.code === 'step_up_failed');
  await assert.rejects(bulk.execute({ queueId: 'task-approvals', action: 'approve', expectedCount: 2, confirm: true, totpCode: '000000', context: ctx }), (e: unknown) => e instanceof BulkApprovalError && e.code === 'step_up_failed');
  assert.deepEqual(approved, []);

  const before = stepUps();
  const result = await bulk.execute({ queueId: 'task-approvals', action: 'approve', expectedCount: 2, confirm: true, totpCode: '123456', context: ctx });
  assert.equal(stepUps() - before, 1, 'exactly one step-up for the whole batch');
  assert.deepEqual(approved.sort(), ['a1', 'a2']);
  assert.equal(result.excluded, 3);
  assert.equal(result.reversible, false);
  assert.equal(result.undoUntil, null);
  await assert.rejects(bulk.undo(result.batchId, ctx), (e: unknown) => e instanceof BulkApprovalError && e.code === 'not_reversible');
});

test('including high-risk items needs a second confirmation phrase plus the TOTP', async () => {
  const { registry, bulk } = setup();
  const { host, approved } = taskHost([
    { approvalId: 'a1', operation: 'app:launch', tier: 'MEDIUM' },
    { approvalId: 'a4', operation: 'ai:model_build', tier: 'HIGH' },
  ]);
  registry.register(createTaskQueue(host));
  const base = { queueId: 'task-approvals', action: 'approve' as const, expectedCount: 2, confirm: true, totpCode: '123456', includeHighRisk: true, context: ctx };
  await assert.rejects(bulk.execute(base), (e: unknown) => e instanceof BulkApprovalError && e.code === 'high_risk_confirmation_required');
  assert.deepEqual(approved, []);
  await bulk.execute({ ...base, highRiskConfirmation: 'APPROVE 1 HIGH-RISK' });
  assert.deepEqual(approved.sort(), ['a1', 'a4']);
});

test('task batches are refused when no authenticator is enrolled; rejecting needs no code', async () => {
  const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
  const registry = new ApprovalQueueRegistry();
  const bulk = new BulkApprovalService({ repo, registry, audit: { record: () => undefined }, totpEnabled: () => false, verifyStepUp: () => true });
  const { host, approved, rejected } = taskHost([{ approvalId: 'a1', operation: 'app:launch', tier: 'MEDIUM' }]);
  registry.register(createTaskQueue(host));
  await assert.rejects(bulk.execute({ queueId: 'task-approvals', action: 'approve', expectedCount: 1, confirm: true, totpCode: '123456', context: ctx }), (e: unknown) => e instanceof BulkApprovalError && e.code === 'step_up_unavailable');
  assert.deepEqual(approved, []);
  await bulk.execute({ queueId: 'task-approvals', action: 'reject', expectedCount: 1, confirm: true, context: ctx });
  assert.deepEqual(rejected, ['a1']);
});

test('risk classifier is conservative', () => {
  assert.equal(classifyTaskRisk({ operation: 'system:get_os_info', riskTier: 'LOW' }).level, 'low');
  assert.equal(classifyTaskRisk({ operation: 'app:launch', riskTier: 'MEDIUM' }).level, 'medium');
  for (const operation of ['file:delete', 'workspace:delete', 'ai:model_build', 'gateway:site_create', 'terminal:run', 'gateway:site_reveal']) {
    assert.equal(classifyTaskRisk({ operation, riskTier: 'MEDIUM' }).level, 'high', operation);
  }
  assert.equal(classifyTaskRisk({ operation: 'x:y', riskTier: 'CRITICAL' }).level, 'critical');
  assert.equal(classifyTaskRisk({ operation: 'workspace:write', riskTier: 'MEDIUM', parameters: { root: 'other', path: 'a.txt' }, approvedRoots: ['mine'] }).level, 'high');
  assert.equal(classifyTaskRisk({ operation: 'workspace:write', riskTier: 'MEDIUM', parameters: { root: 'mine', path: '../a.txt' }, approvedRoots: ['mine'] }).level, 'high');
  assert.equal(classifyTaskRisk({ operation: 'workspace:write', riskTier: 'MEDIUM', parameters: { root: 'mine', path: 'src/a.txt' }, approvedRoots: ['mine'] }).level, 'medium');
  assert.equal(classifyTaskRisk({ operation: '' }).level, 'high');
});
