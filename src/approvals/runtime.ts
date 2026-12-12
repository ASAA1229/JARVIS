/**
 * Wires the structured store, memory layers, learning loop and bulk approval to a running JARVIS core
 * (E3:D4.26). The server creates one runtime when an owner control token is configured.
 */
import type { JarvisCoreService } from '../core/service.js';
import type { EpisodeStore, StoredEpisode } from '../learning/episodeStore.js';
import { SelfLearningLoop } from '../memory/layers/learningLoop.js';
import { MemoryLayers } from '../memory/layers/memoryLayers.js';
import { createRepository } from '../storage/externalBackends.js';
import type { StorageRepository } from '../storage/repository.js';
import { BulkApprovalService } from './bulkApproval.js';
import { approvalQueues, ApprovalQueueRegistry } from './queueRegistry.js';
import { createEpisodeQueue, createLayerQueue, createMemoryCandidateQueue, createTaskQueue, type TaskApprovalHost } from './queues.js';

export interface ApprovalRuntimeOptions {
  jarvis: JarvisCoreService;
  ownerControlToken: string;
  /** sqlite database path. */
  dbPath: string;
  episodeStore?: EpisodeStore | undefined;
  indexEpisode?: ((deviceId: string, stored: StoredEpisode, text: string) => string | undefined) | undefined;
  removeDocuments?: ((deviceId: string, documentIds: string[]) => void) | undefined;
  /** Test seam. */
  now?: () => number;
}

export interface ApprovalRuntime {
  repo: StorageRepository;
  layers: MemoryLayers;
  loop: SelfLearningLoop | undefined;
  bulk: BulkApprovalService;
  registry: ApprovalQueueRegistry;
  episodeStore: EpisodeStore | undefined;
  /** Copy approved episodes into the project layer (idempotent). */
  syncFromStores(): void;
}

export function taskHostFor(jarvis: JarvisCoreService): TaskApprovalHost {
  return {
    listTasks: () => jarvis.listTasks(),
    approveTask: (approvalId, sessionId, confirmation) => jarvis.approveTask(approvalId, sessionId, confirmation),
    rejectTask: (approvalId, sessionId) => jarvis.rejectTask(approvalId, sessionId),
    approvalRiskTier: (approvalId) => jarvis.policy.getApproval(approvalId)?.riskTier,
  };
}

export function createApprovalRuntime(options: ApprovalRuntimeOptions): ApprovalRuntime {
  const { jarvis } = options;
  const repo = createRepository({ backend: 'sqlite', path: options.dbPath, ownerControlToken: options.ownerControlToken });
  const manager = jarvis.memoryManager;
  const layers = new MemoryLayers(repo, manager, options.now ? { now: options.now } : {});
  const loop = manager ? new SelfLearningLoop(repo, manager, options.now) : undefined;
  const registry = new ApprovalQueueRegistry(approvalQueues);
  if (manager) registry.register(createMemoryCandidateQueue(manager));
  if (options.episodeStore) {
    registry.register(createEpisodeQueue(options.episodeStore, {
      ...(options.indexEpisode ? { index: options.indexEpisode } : {}),
      ...(options.removeDocuments ? { unindex: options.removeDocuments } : {}),
      layers,
    }));
  }
  registry.register(createLayerQueue(layers));
  registry.register(createTaskQueue(taskHostFor(jarvis)));
  const bulk = new BulkApprovalService({
    repo, registry, audit: jarvis.audit,
    totpEnabled: () => jarvis.deviceSecurity?.getTotpStatus() === 'ENABLED',
    verifyStepUp: (code, context) => {
      const device = jarvis.identity.getDevice(context.actor);
      return Boolean(device && jarvis.deviceSecurity?.verifyStepUp(device, code));
    },
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    repo, layers, loop, bulk, registry, episodeStore: options.episodeStore,
    syncFromStores: () => { if (options.episodeStore) layers.syncEpisodes(options.episodeStore.list('approved')); },
  };
}
