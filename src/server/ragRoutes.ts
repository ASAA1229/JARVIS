/**
 * Owner-session-only routes for the advanced RAG layer (/api/rag/*).
 *
 * Every route needs a signed session from a DEVICE_MANAGE device (the same owner session as
 * JARVIS Studio). Collections are created pending and only the owner can approve them; the
 * retrieval gate (approved collections only) is enforced inside src/rag, not here. Responses never
 * include connector secrets (connector auth is an environment variable name) and audit records
 * carry counts and ids, never document text.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Permission, type DeviceRecord } from '../core/types.js';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import { adapterStatuses } from '../rag/stores/factory.js';
import { analyzeDocuments } from '../rag/reasoning.js';
import { migrateDocumentRagStore } from '../rag/migrate.js';
import { RagError, type ChunkFilter, type RetrieveOptions, type SourceType } from '../rag/types.js';
import type { ConversationSource, EpisodeSource, RagService } from '../rag/service.js';
import type { UnifiedIndexer } from '../rag/unifiedIndex.js';

export interface RagRouteDeps {
  service?: RagService | undefined;
  audit: { record(eventType: string, details: Record<string, unknown>, deviceId?: string): unknown };
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  authorize(req: IncomingMessage, sessionId: string, path: string, body: unknown): { valid: boolean; device?: DeviceRecord; error?: string };
  json(res: ServerResponse, status: number, data: unknown): void;
  episodes?: EpisodeSource | undefined;
  conversations?: ConversationSource | undefined;
  legacy?: { path: string; ownerControlToken: string; registry?: KnowledgeSourceRegistry | undefined } | undefined;
  /** Unified index of every approved JARVIS knowledge source ("reindex all"). */
  indexer?: UnifiedIndexer | undefined;
  /** Test seams for connector network access. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const MAX_TEXT_BODY = 2 * 1024 * 1024 + 64 * 1024;
const MAX_FILE_BODY = 21 * 1024 * 1024;
const SOURCE_TYPES: SourceType[] = ['file', 'conversation', 'episode', 'project-doc', 'http-api', 'sql', 'legacy', 'text'];

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const isRagApiPath = (pathname: string): boolean => pathname === '/api/rag' || pathname.startsWith('/api/rag/');
const strings = (value: unknown, max = 50): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length < 300).slice(0, max) : undefined;
const optString = (value: unknown, max = 200): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);
const optNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function buildFilters(raw: unknown): ChunkFilter {
  if (!isObject(raw)) return {};
  const types = strings(raw.types)?.filter((t): t is SourceType => SOURCE_TYPES.includes(t as SourceType));
  return {
    ...(types?.length ? { types } : {}), ...(strings(raw.projects) ? { projects: strings(raw.projects)! } : {}), ...(strings(raw.sources) ? { sources: strings(raw.sources)! } : {}),
    ...(strings(raw.documentIds) ? { documentIds: strings(raw.documentIds)! } : {}),
    ...(optNumber(raw.dateFrom) !== undefined ? { dateFrom: optNumber(raw.dateFrom)! } : {}), ...(optNumber(raw.dateTo) !== undefined ? { dateTo: optNumber(raw.dateTo)! } : {}),
  };
}

export class RagRoutes {
  constructor(private readonly deps: RagRouteDeps) {}

  /** Stop background indexing and release the store (the local SQLite file handle). */
  async close(): Promise<void> {
    this.deps.indexer?.stop();
    await this.deps.service?.store.close();
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { json } = this.deps;
    const sessionId = req.headers['x-session-id'];
    if (typeof sessionId !== 'string') return json(res, 401, { error: 'Missing authenticated device session' });
    const method = req.method ?? 'GET';
    const path = url.pathname.replace(/\/$/, '');
    const hasBody = method === 'POST' || method === 'PUT';
    const limit = path === '/api/rag/ingest' ? MAX_FILE_BODY : MAX_TEXT_BODY;
    const body = hasBody ? await this.deps.readJsonBody(req, limit) : undefined;
    if (hasBody && !isObject(body)) return json(res, 400, { error: 'JSON body must be an object' });
    const auth = this.deps.authorize(req, sessionId, url.pathname, body);
    if (!auth.valid || !auth.device) return json(res, 401, { error: auth.error || 'Signed request authentication failed' });
    const device = auth.device;
    if (!device.permissions.includes(Permission.DEVICE_MANAGE)) return json(res, 403, { error: 'The knowledge base requires device-management permission' });
    const service = this.deps.service;
    if (!service) return json(res, 503, { error: 'The knowledge base needs a configured owner control token for encrypted storage' });
    const input = (body ?? {}) as Record<string, unknown>;
    const audit = (event: string, details: Record<string, unknown>) => this.deps.audit.record(event, details, device.id);

    try {
      if (method === 'GET' && path === '/api/rag/status') {
        return json(res, 200, { ...(await service.status()), adapters: adapterStatuses(this.deps.env), legacyMigration: service.control.migration('document-rag-v1') ?? null, legacyAvailable: Boolean(this.deps.legacy) });
      }
      if (method === 'GET' && path === '/api/rag/collections') return json(res, 200, { collections: service.control.collections() });
      if (method === 'POST' && path === '/api/rag/collections') {
        const record = service.control.ensureCollection(String(input.name ?? ''), 'pending');
        audit('RAG_COLLECTION_CREATED', { collection: record.name });
        return json(res, 201, { collection: record });
      }
      if (method === 'POST' && (path === '/api/rag/collections/approve' || path === '/api/rag/collections/revoke')) {
        const name = String(input.name ?? '');
        if (path.endsWith('/approve')) {
          const record = service.control.approveCollection(name, device.id);
          audit('RAG_COLLECTION_APPROVED', { collection: name });
          return json(res, 200, { collection: record });
        }
        const revoked = service.control.revokeCollection(name);
        if (revoked) audit('RAG_COLLECTION_REVOKED', { collection: name.slice(0, 40) });
        return json(res, revoked ? 200 : 404, { success: revoked });
      }
      if (method === 'POST' && path === '/api/rag/collections/delete') {
        if (input.confirm !== true) return json(res, 400, { error: 'confirm must be true to delete a collection and all its documents' });
        const name = String(input.name ?? '');
        const removed = await service.deleteCollection(name);
        audit('RAG_COLLECTION_DELETED', { collection: name.slice(0, 40), documents: removed });
        return json(res, 200, { success: true, documents: removed });
      }
      if (method === 'GET' && path === '/api/rag/documents') {
        const collection = url.searchParams.get('collection') ?? undefined;
        return json(res, 200, { documents: service.control.documents(collection || undefined) });
      }
      if (method === 'POST' && path === '/api/rag/documents/delete') {
        const deleted = await service.deleteDocument(String(input.documentId ?? ''));
        if (deleted) audit('RAG_DOCUMENT_DELETED', { documentId: String(input.documentId).slice(0, 80) });
        return json(res, deleted ? 200 : 404, { success: deleted });
      }
      if (method === 'POST' && path === '/api/rag/ingest') {
        const common = {
          sourceName: String(input.sourceName ?? ''), collection: String(input.collection ?? ''), title: optString(input.title, 160), project: optString(input.project, 80),
          author: optString(input.author, 80), replace: input.replace === true, type: 'file' as const, aclOwner: device.id,
        };
        let result;
        if (typeof input.documentBase64 === 'string') {
          if (input.documentBase64.length > 20 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.documentBase64)) {
            return json(res, 400, { error: 'Document encoding is invalid or exceeds the 15 MB file limit' });
          }
          result = await service.ingestFile({ ...common, bytes: Buffer.from(input.documentBase64, 'base64'), ocr: input.ocr === true });
        } else if (typeof input.content === 'string') {
          result = await service.ingestText({ ...common, content: input.content, type: 'text' });
        } else return json(res, 400, { error: 'Provide content (text) or documentBase64 (file)' });
        audit('RAG_DOCUMENT_INGESTED', { documentId: result.documentId, chunkCount: result.chunkCount, duplicate: result.duplicate, collection: result.collection, embedded: result.embedded });
        return json(res, result.duplicate ? 200 : 201, { state: 'STORED', ...result });
      }
      if (method === 'POST' && path === '/api/rag/search') {
        if (typeof input.query !== 'string') return json(res, 400, { error: 'query is required' });
        const options: RetrieveOptions = {
          k: optNumber(input.k) ?? 5, filters: buildFilters(input.filters), ...(strings(input.collections) ? { sources: strings(input.collections)! } : {}),
          ...(optNumber(input.maxTokens) !== undefined ? { maxTokens: optNumber(input.maxTokens)! } : {}),
          ...(input.mmr === false ? { mmr: false } : {}), ...(input.recency === true ? { recency: true } : {}),
        };
        const result = await service.retrieveDetailed(input.query, options);
        audit('RAG_SEARCH', { queryLength: input.query.length, results: result.chunks.length, mode: result.debug.mode });
        return json(res, 200, {
          debug: result.debug,
          results: result.chunks.map((c) => ({ id: c.id, content: c.content, score: c.score, scores: c.scores, citation: c.citation, compressed: c.compressed === true,
            meta: { source: c.meta.source, type: c.meta.type, project: c.meta.project, collection: c.meta.collection, date: c.meta.date, author: c.meta.author } })),
          ...(input.analyze === true ? { analysis: analyzeDocuments(result.chunks) } : {}),
        });
      }
      if (method === 'GET' && path === '/api/rag/connectors') return json(res, 200, { connectors: service.control.connectors() });
      if (method === 'POST' && path === '/api/rag/connectors') {
        const config = service.saveConnector(input);
        audit('RAG_CONNECTOR_SAVED', { id: config.id, kind: config.kind, collection: config.collection });
        return json(res, 200, { connector: config });
      }
      if (method === 'POST' && path === '/api/rag/connectors/delete') {
        const removed = service.control.removeConnector(String(input.id ?? ''));
        if (removed) audit('RAG_CONNECTOR_DELETED', { id: String(input.id).slice(0, 40) });
        return json(res, removed ? 200 : 404, { success: removed });
      }
      if (method === 'POST' && path === '/api/rag/connectors/sync') {
        const summary = await service.syncConnector(String(input.id ?? ''), { ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}), ...(this.deps.env ? { env: this.deps.env } : {}) });
        audit('RAG_CONNECTOR_SYNCED', { id: String(input.id).slice(0, 40), added: summary.added, updated: summary.updated, removed: summary.removed, failed: summary.failed.length });
        return json(res, 200, { summary });
      }
      if (method === 'GET' && path === '/api/rag/folders') return json(res, 200, { folders: service.control.folders() });
      if (method === 'POST' && path === '/api/rag/folders/add') {
        const added = service.addApprovedFolder(String(input.folder ?? ''), device.id);
        audit('RAG_FOLDER_APPROVED', { collection: added.collection });
        return json(res, 200, added);
      }
      if (method === 'POST' && path === '/api/rag/folders/remove') {
        await service.removeApprovedFolder(String(input.folder ?? ''));
        audit('RAG_FOLDER_REMOVED', {});
        return json(res, 200, { success: true });
      }
      if (method === 'POST' && path === '/api/rag/folders/sync') {
        const summary = await service.syncFolders(device.id);
        audit('RAG_FOLDERS_SYNCED', { added: summary.added, updated: summary.updated, removed: summary.removed, failed: summary.failed.length });
        return json(res, 200, { summary });
      }
      if (method === 'GET' && path === '/api/rag/conversations') return json(res, 200, { optIns: service.control.conversationOptIns() });
      if (method === 'POST' && path === '/api/rag/conversations/opt-in') {
        if (typeof input.enabled !== 'boolean') return json(res, 400, { error: 'enabled (boolean) is required' });
        await service.setConversationOptIn(String(input.conversationId ?? ''), input.enabled, device.id);
        audit('RAG_CONVERSATION_OPT_IN', { enabled: input.enabled });
        return json(res, 200, { success: true });
      }
      if (method === 'POST' && path === '/api/rag/conversations/sync') {
        if (!this.deps.conversations) return json(res, 503, { error: 'No conversation source is available' });
        const summary = await service.syncConversations(this.deps.conversations, device.id);
        audit('RAG_CONVERSATIONS_SYNCED', { added: summary.added, updated: summary.updated, failed: summary.failed.length });
        return json(res, 200, { summary });
      }
      if (method === 'POST' && path === '/api/rag/episodes/sync') {
        if (!this.deps.episodes) return json(res, 503, { error: 'The episode store is unavailable' });
        const summary = await service.syncEpisodes(this.deps.episodes, device.id);
        audit('RAG_EPISODES_SYNCED', { added: summary.added, updated: summary.updated, removed: summary.removed, failed: summary.failed.length });
        return json(res, 200, { summary });
      }
      if (method === 'POST' && path === '/api/rag/reindex') {
        if (input.confirm !== true) return json(res, 400, { error: 'confirm must be true; reindexing re-embeds every chunk' });
        const result = await service.reindex();
        audit('RAG_REINDEXED', { chunks: result.chunks, embedded: result.embedded });
        return json(res, result.embedded || result.chunks === 0 ? 200 : 409, result);
      }
      if (method === 'GET' && path === '/api/rag/index') {
        if (!this.deps.indexer) return json(res, 503, { error: 'The unified index is unavailable' });
        return json(res, 200, { progress: this.deps.indexer.progress(), collections: service.control.collections() });
      }
      if (method === 'POST' && path === '/api/rag/index/run') {
        const indexer = this.deps.indexer;
        if (!indexer) return json(res, 503, { error: 'The unified index is unavailable' });
        const only = strings(input.sources, 20);
        const run = indexer.run(only?.length ? only : undefined);
        audit('RAG_INDEX_STARTED', { sources: only?.length ?? 'all' });
        if (input.wait === true) {
          const progress = await run;
          audit('RAG_INDEX_FINISHED', { sources: progress.sources.map((s) => ({ source: s.source, added: s.added, updated: s.updated, removed: s.removed, failed: s.failed })) });
          return json(res, 200, { progress, collections: service.control.collections() });
        }
        void run.catch(() => undefined);
        return json(res, 202, { progress: indexer.progress() });
      }
      if (method === 'POST' && path === '/api/rag/migrate') {
        if (!this.deps.legacy) return json(res, 503, { error: 'The legacy document library is not available' });
        const result = await migrateDocumentRagStore(service, { legacyPath: this.deps.legacy.path, ownerControlToken: this.deps.legacy.ownerControlToken, registry: this.deps.legacy.registry, force: input.force === true });
        audit('RAG_LEGACY_MIGRATED', { imported: result.imported, skipped: result.skipped, failed: result.failed, alreadyDone: result.alreadyDone });
        return json(res, 200, result);
      }
      return json(res, 404, { error: 'Unknown knowledge base route' });
    } catch (error) {
      if (error instanceof RagError) {
        const status = error.code === 'not_found' ? 404 : error.code === 'embedding_unavailable' || error.code === 'adapter_unreachable' ? 503 : error.code === 'driver_not_approved' ? 501 : 400;
        return json(res, status, { error: error.message, code: error.code });
      }
      return json(res, 500, { error: 'The knowledge base could not complete the request' });
    }
  }
}
