/**
 * Bulk approval (E3:D4.26): "Approve all" / "Reject all" over any registered approval queue.
 *
 * Safety model
 *  - The owner sees a preview (count + sample) and the executing call must repeat that exact count
 *    (`expectedCount`); if the queue changed in between, nothing runs (409 count_changed).
 *  - One batch id + one audit entry per batch; per-item outcomes are kept (undo data encrypted at rest).
 *  - Learning queues can be rolled back within 24 hours: items return to pending and everything the approval
 *    created is removed from memory and indexes (cascade, done by the queue's undo()).
 *  - Task queues EXECUTE operations. Approving a task batch needs ONE fresh authenticator (TOTP) step-up for the
 *    whole batch, and is refused outright when no authenticator is enrolled. HIGH/CRITICAL or destructive items are
 *    excluded unless the owner explicitly includes them AND types a second confirmation. Executed tasks are not
 *    rolled back: only operations with an inverse (memory/learning items, workspace trash) could be, and none of
 *    the task operations is registered as reversible yet.
 */
import { randomBytes } from 'node:crypto';
import type { BatchAction, BatchItemResult, BatchRecord, StorageRepository } from '../storage/repository.js';
import type { ApprovalContext, ApprovalQueue, ApprovalQueueRegistry, QueueItem } from './queueRegistry.js';

export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_LEARNING_BATCH = 500;
export const MAX_TASK_BATCH = 50;
const PREVIEW_LIMIT = 20;

export type BulkErrorCode =
  | 'unknown_queue' | 'invalid_request' | 'nothing_to_do' | 'count_changed' | 'step_up_unavailable' | 'step_up_failed'
  | 'high_risk_confirmation_required' | 'batch_too_large' | 'batch_not_found' | 'already_undone' | 'not_reversible'
  | 'undo_window_expired' | 'queue_cannot_undo';

export class BulkApprovalError extends Error {
  constructor(readonly code: BulkErrorCode, message: string, readonly status = 400, readonly detail?: Record<string, unknown>) {
    super(message);
  }
}

export interface BulkFilter {
  source?: string | undefined;
  project?: string | undefined;
  /** Epoch ms, inclusive. */
  from?: number | undefined;
  /** Epoch ms, inclusive. */
  to?: number | undefined;
  /** Restrict to these item ids. */
  ids?: string[] | undefined;
}

export interface BulkDeps {
  repo: StorageRepository;
  registry: ApprovalQueueRegistry;
  audit: { record(eventType: string, details: Record<string, unknown>, deviceId?: string): unknown };
  /** True when an authenticator is enrolled. Task batches are refused otherwise. */
  totpEnabled?: () => boolean;
  /** Verifies and consumes ONE fresh authenticator code. */
  verifyStepUp?: (code: string, context: ApprovalContext) => boolean;
  now?: () => number;
  undoWindowMs?: number;
}

export interface BulkPreview {
  queueId: string;
  label: string;
  kind: 'learning' | 'task';
  action: BatchAction;
  count: number;
  /** Task approvals: how many of the counted items are HIGH/CRITICAL (only non-zero when included on request). */
  highRiskCount: number;
  sample: QueueItem[];
  excluded: { count: number; sample: QueueItem[]; reason: string } | null;
  reversible: boolean;
  requiresStepUp: boolean;
  undoWindowHours: number | null;
  note: string;
}

export interface BulkExecuteRequest {
  queueId: string;
  action: BatchAction;
  filter?: BulkFilter;
  /** The count the owner confirmed in the preview. */
  expectedCount: number;
  confirm: boolean;
  context: ApprovalContext;
  /** Task approvals: one fresh authenticator code for the whole batch. */
  totpCode?: string | undefined;
  /** Task approvals: also approve HIGH/CRITICAL items. Needs highRiskConfirmation. */
  includeHighRisk?: boolean | undefined;
  /** Must equal `APPROVE <n> HIGH-RISK` where n is the number of high-risk items included. */
  highRiskConfirmation?: string | undefined;
}

export interface BulkResult {
  batchId: string;
  queueId: string;
  action: BatchAction;
  succeeded: number;
  failed: number;
  excluded: number;
  reversible: boolean;
  undoUntil: number | null;
  results: Array<{ id: string; ok: boolean; error?: string | undefined }>;
}

export interface BatchSummary {
  id: string;
  queue: string;
  queueKind: 'learning' | 'task';
  action: BatchAction;
  status: BatchRecord['status'];
  actor: string;
  createdAt: number;
  expiresAt: number;
  undoneAt?: number | undefined;
  requested: number;
  succeeded: number;
  failed: number;
  excluded: number;
  reversible: boolean;
  canUndo: boolean;
  note: string;
}

function applyFilter(items: QueueItem[], filter: BulkFilter | undefined): QueueItem[] {
  if (!filter) return items;
  const ids = filter.ids ? new Set(filter.ids) : undefined;
  return items.filter((item) =>
    (!filter.source || item.source === filter.source) &&
    (!filter.project || item.project === filter.project) &&
    (filter.from === undefined || item.createdAt >= filter.from) &&
    (filter.to === undefined || item.createdAt <= filter.to) &&
    (!ids || ids.has(item.id)));
}

const isHighRisk = (item: QueueItem): boolean => item.risk === 'high' || item.risk === 'critical';
const clean = (filter: BulkFilter | undefined): Record<string, unknown> => JSON.parse(JSON.stringify(filter ?? {})) as Record<string, unknown>;

export class BulkApprovalService {
  private readonly now: () => number;
  private readonly undoWindow: number;

  constructor(private readonly deps: BulkDeps) {
    this.now = deps.now ?? Date.now;
    this.undoWindow = deps.undoWindowMs ?? UNDO_WINDOW_MS;
  }

  private queue(id: string): ApprovalQueue {
    const queue = this.deps.registry.get(id);
    if (!queue) throw new BulkApprovalError('unknown_queue', `No approval queue named "${String(id)}".`, 404);
    return queue;
  }

  async listQueues(): Promise<Array<{ id: string; label: string; kind: 'learning' | 'task'; pending: number; reversible: boolean }>> {
    const out = [];
    for (const queue of this.deps.registry.all()) {
      let pending = 0;
      try { pending = (await queue.list()).length; } catch { /* a broken queue must not hide the others */ }
      const kind = queue.kind ?? 'learning';
      out.push({ id: queue.id, label: queue.label, kind, pending, reversible: kind === 'learning' && typeof queue.undo === 'function' });
    }
    return out;
  }

  /** Pending items matching the filter, split into included and (task queues) excluded high-risk ones. */
  private async select(queue: ApprovalQueue, action: BatchAction, filter: BulkFilter | undefined, includeHighRisk: boolean) {
    const matching = applyFilter(await queue.list(), filter);
    const kind = queue.kind ?? 'learning';
    // Rejecting is always safe; only approving a task can cause an effect.
    const guarded = kind === 'task' && action === 'approve' && !includeHighRisk;
    const excluded = guarded ? matching.filter(isHighRisk) : [];
    const included = guarded ? matching.filter((item) => !isHighRisk(item)) : matching;
    return { kind, included, excluded, highRiskIncluded: kind === 'task' && action === 'approve' ? included.filter(isHighRisk) : [] };
  }

  async preview(queueId: string, action: BatchAction, filter?: BulkFilter, includeHighRisk = false): Promise<BulkPreview> {
    if (action !== 'approve' && action !== 'reject') throw new BulkApprovalError('invalid_request', 'action must be approve or reject.');
    const queue = this.queue(queueId);
    const { kind, included, excluded } = await this.select(queue, action, filter, includeHighRisk);
    const reversible = kind === 'learning' && typeof queue.undo === 'function';
    return {
      queueId, label: queue.label, kind, action, count: included.length, highRiskCount: kind === 'task' && action === 'approve' ? included.filter(isHighRisk).length : 0,
      sample: included.slice(0, PREVIEW_LIMIT),
      excluded: excluded.length ? { count: excluded.length, sample: excluded.slice(0, PREVIEW_LIMIT), reason: 'High-risk or destructive operations are excluded from bulk approval. Approve them one by one, or include them with a second confirmation.' } : null,
      reversible,
      requiresStepUp: kind === 'task' && action === 'approve',
      undoWindowHours: reversible ? this.undoWindow / 3_600_000 : null,
      note: kind === 'task'
        ? 'Executed tasks cannot be rolled back. Rollback exists only for memory and learning items.'
        : reversible ? 'You can undo this batch for 24 hours; items return to pending and are removed from memory and indexes.' : 'This queue does not support undo.',
    };
  }

  async execute(request: BulkExecuteRequest): Promise<BulkResult> {
    const { queueId, action, context } = request;
    if (action !== 'approve' && action !== 'reject') throw new BulkApprovalError('invalid_request', 'action must be approve or reject.');
    if (request.confirm !== true) throw new BulkApprovalError('invalid_request', 'Explicit confirmation is required.');
    if (!Number.isInteger(request.expectedCount) || request.expectedCount < 0) throw new BulkApprovalError('invalid_request', 'expectedCount (the count shown in the preview) is required.');
    if (!context?.actor) throw new BulkApprovalError('invalid_request', 'An acting device is required.');
    const queue = this.queue(queueId);
    const includeHighRisk = request.includeHighRisk === true;
    const { kind, included, excluded, highRiskIncluded } = await this.select(queue, action, request.filter, includeHighRisk);

    if (!included.length) throw new BulkApprovalError('nothing_to_do', 'Nothing in this queue matches the filter.', 409);
    if (included.length !== request.expectedCount) {
      throw new BulkApprovalError('count_changed', `The queue changed: ${included.length} item(s) match now, but ${request.expectedCount} were confirmed. Review the preview again.`, 409, { count: included.length });
    }
    const cap = kind === 'task' ? MAX_TASK_BATCH : MAX_LEARNING_BATCH;
    if (included.length > cap) throw new BulkApprovalError('batch_too_large', `A batch is limited to ${cap} items; narrow the filter.`, 413, { cap });

    if (kind === 'task' && action === 'approve') {
      if (highRiskIncluded.length) {
        const expected = `APPROVE ${highRiskIncluded.length} HIGH-RISK`;
        if (request.highRiskConfirmation !== expected) {
          throw new BulkApprovalError('high_risk_confirmation_required', `Including high-risk items needs a second confirmation: type "${expected}".`, 400, { expected });
        }
      }
      // ONE fresh step-up for the whole batch. Refused when no authenticator exists: never fall back to no check.
      if (!this.deps.totpEnabled?.() || !this.deps.verifyStepUp) {
        throw new BulkApprovalError('step_up_unavailable', 'Bulk task approval needs an enrolled authenticator for a fresh code. Approve tasks one at a time instead.', 403);
      }
      if (typeof request.totpCode !== 'string' || !this.deps.verifyStepUp(request.totpCode, context)) {
        throw new BulkApprovalError('step_up_failed', 'Fresh authenticator verification required', 401);
      }
    }

    const createdAt = this.now();
    const reversible = kind === 'learning' && typeof queue.undo === 'function';
    const batch: BatchRecord = {
      id: randomBytes(10).toString('hex'), queue: queue.id, queueKind: kind, action, status: 'applied', actor: context.actor,
      createdAt, expiresAt: createdAt + this.undoWindow, filter: clean(request.filter), requested: included.length, excluded: excluded.length,
      reversible, items: [],
    };
    this.deps.repo.batches.put(batch);
    const results: BulkResult['results'] = [];
    for (const item of included) {
      let outcome: BatchItemResult;
      try {
        const undo = action === 'approve' ? await queue.approve(item.id, context) : await queue.reject(item.id, context);
        outcome = { id: item.id, ok: true, ...(undo !== undefined ? { undo } : {}) };
      } catch (error) {
        outcome = { id: item.id, ok: false, error: error instanceof Error ? error.message.slice(0, 200) : 'failed' };
      }
      batch.items.push(outcome);
      results.push({ id: outcome.id, ok: outcome.ok, ...(outcome.error ? { error: outcome.error } : {}) });
      this.deps.repo.batches.put(batch); // keep undo data durable as we go
      try {
        this.deps.repo.approvals.put({
          id: `${batch.id}:${item.id}`, queue: queue.id, itemId: item.id, status: outcome.ok ? (action === 'approve' ? 'approved' : 'rejected') : 'pending',
          batchId: batch.id, summary: item.title.slice(0, 200), createdAt: this.now(),
        });
      } catch { /* the batch record is authoritative */ }
    }
    const succeeded = results.filter((r) => r.ok).length;
    this.deps.audit.record('BULK_APPROVAL_BATCH_EXECUTED', {
      batchId: batch.id, queue: queue.id, kind, action, requested: included.length, succeeded, failed: results.length - succeeded,
      excludedHighRisk: excluded.length, includedHighRisk: highRiskIncluded.length, filter: batch.filter,
      itemIds: results.filter((r) => r.ok).map((r) => r.id), reversible, stepUp: kind === 'task' && action === 'approve',
    }, context.actor);
    return {
      batchId: batch.id, queueId: queue.id, action, succeeded, failed: results.length - succeeded, excluded: excluded.length,
      reversible, undoUntil: reversible ? batch.expiresAt : null, results,
    };
  }

  async undo(batchId: string, context: ApprovalContext): Promise<{ batchId: string; restored: number; failed: number }> {
    const batch = this.deps.repo.batches.get(batchId);
    if (!batch) throw new BulkApprovalError('batch_not_found', 'No batch with that id.', 404);
    if (batch.status === 'undone') throw new BulkApprovalError('already_undone', 'This batch was already undone.', 409);
    if (batch.queueKind === 'task' || !batch.reversible) {
      throw new BulkApprovalError('not_reversible', 'Executed tasks cannot be rolled back. Rollback is only available for memory and learning items.', 409);
    }
    if (this.now() > batch.expiresAt) throw new BulkApprovalError('undo_window_expired', 'The 24-hour undo window for this batch has passed.', 410);
    const queue = this.deps.registry.get(batch.queue);
    if (!queue?.undo) throw new BulkApprovalError('queue_cannot_undo', 'The queue for this batch is no longer available to undo it.', 409);
    let restored = 0;
    let failed = 0;
    for (const item of batch.items) {
      if (!item.ok || item.undone) continue;
      try {
        await queue.undo(item.id, item.undo, batch.action, context);
        item.undone = true;
        delete item.undo; // the snapshot is no longer needed (and a rejected item's text should not linger)
        restored += 1;
      } catch (error) {
        failed += 1;
        item.error = `undo failed: ${error instanceof Error ? error.message.slice(0, 160) : 'error'}`;
      }
      this.deps.repo.batches.put(batch);
    }
    if (failed === 0) { batch.status = 'undone'; batch.undoneAt = this.now(); }
    this.deps.repo.batches.put(batch);
    this.deps.audit.record('BULK_APPROVAL_BATCH_UNDONE', { batchId, queue: batch.queue, action: batch.action, restored, failed }, context.actor);
    return { batchId, restored, failed };
  }

  listBatches(limit = 30): BatchSummary[] {
    const now = this.now();
    return this.deps.repo.batches.list({ desc: true, limit: Math.min(Math.max(limit, 1), 200) }).map((batch) => {
      const succeeded = batch.items.filter((item) => item.ok).length;
      const canUndo = batch.status === 'applied' && batch.reversible && now <= batch.expiresAt && batch.items.some((item) => item.ok && !item.undone);
      return {
        id: batch.id, queue: batch.queue, queueKind: batch.queueKind, action: batch.action, status: batch.status, actor: batch.actor,
        createdAt: batch.createdAt, expiresAt: batch.expiresAt, ...(batch.undoneAt ? { undoneAt: batch.undoneAt } : {}),
        requested: batch.requested, succeeded, failed: batch.items.length - succeeded, excluded: batch.excluded, reversible: batch.reversible, canUndo,
        note: batch.queueKind === 'task' ? 'Executed tasks cannot be rolled back.' : batch.status === 'undone' ? 'Undone.' : now > batch.expiresAt ? 'Undo window passed.' : 'Undo available for 24 hours.',
      };
    });
  }
}
