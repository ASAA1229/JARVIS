/**
 * Approval queue adapters for the queues JARVIS ships: memory candidates, VS Code episodes, memory-layer
 * items and task approvals. Other modules (browser pages, terminology terms, corrections) register their own
 * with registerApprovalQueue().
 */
import type { Episode, EpisodeStore, StoredEpisode } from '../learning/episodeStore.js';
import { episodeToText } from '../learning/episodeStore.js';
import type { MemoryLayers } from '../memory/layers/memoryLayers.js';
import type { MemoryManager } from '../memory/memoryManager.js';
import type { ApprovalQueue, QueueItem, RiskLevel } from './queueRegistry.js';
import { classifyTaskRisk } from './taskRisk.js';

const RISK_ORDER: readonly RiskLevel[] = ['low', 'medium', 'high', 'critical'];
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) + '...' : text);

// ---- memory candidates (consent-based learning) ----

export function createMemoryCandidateQueue(manager: MemoryManager): ApprovalQueue {
  return {
    id: 'memory-candidates',
    label: 'Memory candidates',
    kind: 'learning',
    list: () => manager.listCandidates('pending').map((candidate): QueueItem => ({
      id: candidate.id, title: clip(candidate.content, 120), summary: candidate.content, source: candidate.source.kind,
      project: candidate.category === 'project' ? candidate.source.ref : undefined, createdAt: candidate.createdAt,
    })),
    approve: (id) => ({ memoryId: manager.approve(id).memory.id }),
    // A rejection discards the text, so the queue keeps it (encrypted, in the batch record) for undo.
    reject: (id) => {
      const content = manager.listCandidates('pending').find((candidate) => candidate.id === id)?.content;
      manager.reject(id);
      return { content };
    },
    undo: (id, undo) => { manager.revertDecision(id, undo as { content?: string } | undefined); },
  };
}

// ---- VS Code (JARVIS Learn) episodes ----

export interface EpisodeQueueHooks {
  /** Index an approved episode into document/RAG knowledge; returns the document id. */
  index?: (deviceId: string, stored: StoredEpisode, text: string) => string | undefined;
  /** Remove an indexed document (best effort). */
  unindex?: (deviceId: string, documentIds: string[]) => void;
  /** Project memory layer: approved episodes are added and removed again on undo. */
  layers?: MemoryLayers;
}

export function createEpisodeQueue(store: EpisodeStore, hooks: EpisodeQueueHooks = {}): ApprovalQueue {
  return {
    id: 'vscode-episodes',
    label: 'VS Code episodes',
    kind: 'learning',
    list: () => store.list('pending').map((stored): QueueItem => ({
      id: stored.id, title: clip(stored.episode.prompt ?? `${stored.episode.source} episode`, 120).split('\n')[0] ?? 'Episode',
      summary: `${stored.episode.steps.length} step(s)`, source: stored.episode.source, project: stored.episode.workspace, createdAt: Date.parse(stored.receivedAt) || 0,
    })),
    approve: (id, context) => {
      const pending = store.get(id);
      if (!pending) throw new Error('No episode with that id.');
      let documentId: string | undefined;
      try { documentId = hooks.index?.(context.actor, pending, episodeToText(pending)); } catch { documentId = undefined; }
      try {
        store.approve(id, documentId);
      } catch (error) {
        if (documentId) hooks.unindex?.(context.actor, [documentId]);
        throw error;
      }
      hooks.layers?.syncEpisodes([store.get(id)!]);
      return { documentId };
    },
    reject: (id) => {
      const snapshot: Episode | undefined = store.get(id)?.episode;
      store.reject(id);
      return { episode: snapshot };
    },
    undo: (id, undo, decision, context) => {
      const data = (undo ?? {}) as { documentId?: string; episode?: Episode };
      if (decision === 'approve') {
        const current = store.get(id);
        const documentId = data.documentId ?? current?.documentId;
        hooks.layers?.forgetBySource(`episode:${id}`);
        if (documentId) { try { hooks.unindex?.(context.actor, [documentId]); } catch { /* derived index */ } }
        store.revertDecision(id);
      } else {
        store.revertDecision(id, data.episode ? { episode: data.episode } : undefined);
      }
    },
  };
}

// ---- memory-layer items (pending long-term / preference / project / organizational) ----

export function createLayerQueue(layers: MemoryLayers): ApprovalQueue {
  return {
    id: 'memory-layers',
    label: 'Memory layer items',
    kind: 'learning',
    list: () => layers.listPending().map((item): QueueItem => ({
      id: item.id, title: clip(item.content, 120), summary: item.content, source: item.layer, project: item.project, createdAt: item.createdAt,
    })),
    approve: (id, context) => { layers.approve(id, context.actor); return { approved: true }; },
    reject: (id) => layers.reject(id).undo,
    undo: (id, undo) => { layers.revertDecision(id, undo as { content?: string } | undefined); },
  };
}

// ---- task approvals ----

export interface TaskApprovalHost {
  listTasks(): Array<{
    id: string; state: string; operation?: string | undefined; origin?: string | undefined; createdAt: number; requestText?: string | undefined;
    approvalId?: string | undefined; parameters?: Record<string, unknown> | undefined;
    operations?: Array<{ operation: string; parameters?: Record<string, unknown> | undefined }> | undefined;
  }>;
  approveTask(approvalId: string, sessionId: string, confirmation?: string): Promise<{ success: boolean; state: string; message?: string | undefined }>;
  rejectTask(approvalId: string, sessionId: string): Promise<unknown>;
  /** The policy gateway's risk tier for an approval, if known. */
  approvalRiskTier?(approvalId: string): string | undefined;
  /** Names of approved workspace roots, if known. */
  approvedRoots?(): readonly string[];
}

/**
 * Actions awaiting approval. Items carry a risk level; high and critical ones are excluded from "Approve all".
 * No undo: executed tasks cannot be universally rolled back.
 */
export function createTaskQueue(host: TaskApprovalHost): ApprovalQueue {
  return {
    id: 'task-approvals',
    label: 'Actions awaiting approval',
    kind: 'task',
    list: () => host.listTasks().filter((task) => task.state === 'AWAITING_APPROVAL' && task.approvalId).map((task): QueueItem => {
      const approvedRoots = host.approvedRoots?.();
      const tier = host.approvalRiskTier?.(task.approvalId!);
      // A workflow is as risky as its riskiest step; no known operation at all counts as high risk.
      const operations = task.operations?.length ? task.operations : [{ operation: task.operation ?? '', parameters: task.parameters ?? {} }];
      const risks = operations.map((op) => classifyTaskRisk({
        operation: op.operation, riskTier: tier, parameters: op.parameters, ...(approvedRoots ? { approvedRoots } : {}),
      }));
      const level = RISK_ORDER[Math.max(...risks.map((risk) => RISK_ORDER.indexOf(risk.level)))]!;
      const names = operations.map((op) => op.operation).filter(Boolean);
      return {
        id: task.approvalId!, title: names.join(', ') || 'task', summary: clip(task.requestText ?? '', 200), source: task.origin ?? 'task',
        createdAt: task.createdAt, risk: level, riskReasons: [...new Set(risks.flatMap((risk) => risk.reasons))],
      };
    }),
    approve: async (id, context) => {
      if (!context.sessionId) throw new Error('An authenticated device session is required to approve tasks.');
      const result = await host.approveTask(id, context.sessionId, context.confirmation);
      if (result.state === 'EXPIRED') throw new Error('The approval had expired; nothing was executed.');
      return { state: result.state };
    },
    reject: async (id, context) => {
      if (!context.sessionId) throw new Error('An authenticated device session is required to reject tasks.');
      await host.rejectTask(id, context.sessionId);
      return undefined;
    },
  };
}
