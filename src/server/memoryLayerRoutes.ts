/**
 * Memory layers, learning loop and storage API (E3:D4.26). Owner-only (signed DEVICE_MANAGE session).
 *
 *   GET  /api/memory-layers/summary          layer counts, pending count, learning-loop metrics, storage status
 *   POST /api/memory-layers/recall           {query, layers?, project?, limit?}
 *   POST /api/memory-layers/remember         {layer, content, project?, conversationId?}  durable layers stay PENDING
 *   POST /api/memory-layers/forget           {id}
 *   POST /api/memory-layers/events           {kind, text, rating?, project?, ref?}        learning event
 *   POST /api/memory-layers/learn            propose pending candidates from recorded events (never approves)
 *   GET  /api/memory-layers/storage          backend, schema version, location
 *   POST /api/memory-layers/storage/backup   {}   encrypted copy of the database next to it
 *   POST /api/memory-layers/storage/migrate  {confirm:true}   opt-in, idempotent copy of the JSON stores
 */
import { dirname, join } from 'node:path';
import { LEARNING_EVENT_KINDS, type LearningEventKind } from '../memory/layers/learningLoop.js';
import { MEMORY_LAYERS, MemoryLayerError } from '../memory/layers/memoryLayers.js';
import type { MemoryLayerName } from '../storage/repository.js';
import { migrateLegacyStores } from '../storage/legacyMigration.js';
import { authenticateOwner, type OwnerRouteContext } from './approvalRoutes.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MEMORY_LAYERS_PREFIX = '/api/memory-layers/';

export async function handleMemoryLayerRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: OwnerRouteContext): Promise<void> {
  const owner = await authenticateOwner(req, res, url, ctx);
  if (!owner) return;
  const { device, input, runtime } = owner;
  const { layers, loop, repo } = runtime;
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const audit = (event: string, details: Record<string, unknown>) => ctx.jarvis.audit.record(event, details, device.id);
  try {
    if (method === 'GET' && path === '/api/memory-layers/summary') {
      runtime.syncFromStores();
      return ctx.json(res, 200, {
        counts: layers.counts(), layers: MEMORY_LAYERS, learning: loop?.metrics() ?? null,
        storage: { backend: repo.backend, schemaVersion: repo.schemaVersion() },
      });
    }
    if (method === 'POST' && path === '/api/memory-layers/recall') {
      if (typeof input['query'] !== 'string') return ctx.json(res, 400, { error: 'query is required' });
      const requested = input['layers'];
      if (requested !== undefined && (!Array.isArray(requested) || !requested.every((layer) => MEMORY_LAYERS.includes(layer as MemoryLayerName)))) {
        return ctx.json(res, 400, { error: 'layers must be a list of known layer names' });
      }
      runtime.syncFromStores();
      return ctx.json(res, 200, {
        hits: layers.recall(input['query'], {
          ...(requested ? { layers: requested as MemoryLayerName[] } : {}),
          ...(typeof input['project'] === 'string' ? { project: input['project'] } : {}),
          ...(typeof input['limit'] === 'number' ? { limit: input['limit'] } : {}),
        }),
      });
    }
    if (method === 'POST' && path === '/api/memory-layers/remember') {
      const layer = input['layer'] as MemoryLayerName;
      const item = layers.remember(layer, {
        content: String(input['content'] ?? ''),
        project: typeof input['project'] === 'string' ? input['project'] : undefined,
        conversationId: typeof input['conversationId'] === 'string' ? input['conversationId'] : undefined,
        source: 'layer-api',
      });
      audit('MEMORY_LAYER_ITEM_PROPOSED', { itemId: item.id, layer: item.layer, status: item.status });
      return ctx.json(res, 201, { id: item.id, layer: item.layer, status: item.status, note: item.status === 'pending' ? 'Waiting for your approval; it is not recalled until approved.' : 'Stored in the short-term window.' });
    }
    if (method === 'POST' && path === '/api/memory-layers/forget') {
      if (typeof input['id'] !== 'string') return ctx.json(res, 400, { error: 'id is required' });
      const outcome = layers.forget(input['id']);
      audit('MEMORY_LAYER_ITEM_FORGOTTEN', { itemId: input['id'], removed: outcome.removed });
      return ctx.json(res, outcome.removed ? 200 : 404, outcome);
    }
    if (method === 'POST' && path === '/api/memory-layers/events') {
      if (!loop) return ctx.json(res, 503, { error: 'The learning loop is unavailable' });
      if (!LEARNING_EVENT_KINDS.includes(input['kind'] as LearningEventKind)) return ctx.json(res, 400, { error: 'kind must be one of ' + LEARNING_EVENT_KINDS.join(', ') });
      const event = loop.recordEvent({
        kind: input['kind'] as LearningEventKind, text: String(input['text'] ?? ''),
        rating: input['rating'] === 'good' || input['rating'] === 'bad' ? input['rating'] : undefined,
        project: typeof input['project'] === 'string' ? input['project'] : undefined, ref: typeof input['ref'] === 'string' ? input['ref'] : undefined,
      });
      return ctx.json(res, event ? 201 : 200, event ? { id: event.id, recorded: true } : { recorded: false, note: 'Not recorded: learning is off or the feedback was not positive.' });
    }
    if (method === 'POST' && path === '/api/memory-layers/learn') {
      if (!loop) return ctx.json(res, 503, { error: 'The learning loop is unavailable' });
      const result = await loop.propose(device.id);
      audit('LEARNING_LOOP_PROPOSED', { considered: result.considered, proposed: result.proposed, duplicates: result.duplicates, skipped: result.skipped });
      return ctx.json(res, 200, { ...result, note: 'Candidates are pending: approve them on the Learning page.' });
    }
    if (method === 'GET' && path === '/api/memory-layers/storage') {
      return ctx.json(res, 200, { backend: repo.backend, schemaVersion: repo.schemaVersion(), location: repo.location === ':memory:' ? repo.location : 'local state folder', encryptedColumns: true });
    }
    if (method === 'POST' && path === '/api/memory-layers/storage/backup') {
      if (repo.location === ':memory:') return ctx.json(res, 409, { error: 'In-memory database cannot be backed up' });
      const target = join(dirname(repo.location), `jarvis-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
      const done = repo.backup(target);
      audit('STORAGE_BACKUP_CREATED', { bytes: done.bytes });
      return ctx.json(res, 201, { file: done.path, bytes: done.bytes, note: 'Sensitive columns stay encrypted in the copy.' });
    }
    if (method === 'POST' && path === '/api/memory-layers/storage/migrate') {
      if (input['confirm'] !== true) return ctx.json(res, 400, { error: 'confirm:true is required: this copies your existing memory and approved episodes into the structured store.' });
      const result = migrateLegacyStores({ repo, personalMemory: ctx.jarvis.personalMemory, episodes: runtime.episodeStore, layers });
      audit('STORAGE_LEGACY_MIGRATION', { memory: result.memory, episodes: result.episodes });
      return ctx.json(res, 200, { ...result, note: 'The original encrypted stores are unchanged. Running this again adds nothing new.' });
    }
    return ctx.json(res, 404, { error: 'Unknown memory layer route' });
  } catch (error) {
    if (error instanceof MemoryLayerError || (error instanceof Error && /storable|credentials|instruction|characters|permitted/i.test(error.message))) {
      return ctx.json(res, 400, { error: error.message });
    }
    return ctx.json(res, 500, { error: error instanceof Error ? error.message : 'Memory layer request failed' });
  }
}

