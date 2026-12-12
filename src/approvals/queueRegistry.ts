/**
 * Approval queue registry (E3:D4.26).
 *
 * Any module that holds items waiting for the owner (memory candidates, VS Code episodes, browser pages,
 * terminology terms, corrections, task approvals ...) registers a queue here. The bulk approval service
 * ("Approve all" / "Reject all" with filters, confirmation, batch audit and rollback) works on any
 * registered queue without knowing what it holds.
 *
 *   registerApprovalQueue({ id, label, list, approve, reject, undo })
 */

export type QueueKind = 'learning' | 'task';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface QueueItem {
  id: string;
  title: string;
  summary?: string | undefined;
  /** Where the item came from (for filtering), for example `vscode`, `feedback`, `browser`. */
  source?: string | undefined;
  project?: string | undefined;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Task queues only. High and critical items are excluded from bulk approval by default. */
  risk?: RiskLevel | undefined;
  riskReasons?: string[] | undefined;
}

export interface ApprovalContext {
  /** Who is acting (the owner device id). */
  actor: string;
  /** The authenticated device session, needed by task approvals. */
  sessionId?: string | undefined;
  /** Typed confirmation word, required by operations that need the exact approval word (email). */
  confirmation?: string | undefined;
}

export interface ApprovalQueue {
  /** Lowercase identifier, for example `memory-candidates`. */
  id: string;
  label: string;
  /** 'learning' queues are reversible within the undo window; 'task' queues execute operations. Default 'learning'. */
  kind?: QueueKind | undefined;
  /** Pending items only. */
  list(): QueueItem[] | Promise<QueueItem[]>;
  /** Approve one item. May return opaque, JSON-serialisable data that undo() needs. */
  approve(id: string, context: ApprovalContext): unknown | Promise<unknown>;
  /** Reject one item. May return data (for example the text before it is discarded) that undo() needs. */
  reject(id: string, context: ApprovalContext): unknown | Promise<unknown>;
  /**
   * Return an approved or rejected item to pending and remove everything the approval created from
   * indexes and memory (cascade). Omit for queues that cannot be undone.
   */
  undo?(id: string, undoData: unknown, decision: 'approve' | 'reject', context: ApprovalContext): void | Promise<void>;
}

const QUEUE_ID = /^[a-z][a-z0-9-]{0,39}$/;

export class ApprovalQueueRegistry {
  private readonly queues = new Map<string, ApprovalQueue>();

  /** An optional parent registry whose queues are also visible here (the process-wide registry). */
  constructor(private readonly parent?: ApprovalQueueRegistry) {}

  /** Register a queue. Returns a function that unregisters it. A duplicate id is an error. */
  register(queue: ApprovalQueue): () => void {
    if (!queue || typeof queue.id !== 'string' || !QUEUE_ID.test(queue.id)) throw new Error('Queue id must be 1-40 lowercase letters, digits or hyphens.');
    if (typeof queue.list !== 'function' || typeof queue.approve !== 'function' || typeof queue.reject !== 'function') throw new Error('A queue needs list, approve and reject functions.');
    if (this.queues.has(queue.id)) throw new Error(`An approval queue named "${queue.id}" is already registered.`);
    this.queues.set(queue.id, queue);
    return () => { if (this.queues.get(queue.id) === queue) this.queues.delete(queue.id); };
  }

  get(id: string): ApprovalQueue | undefined { return this.queues.get(id) ?? this.parent?.get(id); }
  all(): ApprovalQueue[] {
    const own = [...this.queues.values()];
    return [...own, ...(this.parent?.all() ?? []).filter((queue) => !this.queues.has(queue.id))];
  }
}

/** Process-wide registry that other modules (browser pages, terminology, corrections ...) can register into. */
export const approvalQueues = new ApprovalQueueRegistry();

export function registerApprovalQueue(queue: ApprovalQueue, registry: ApprovalQueueRegistry = approvalQueues): () => void {
  return registry.register(queue);
}
