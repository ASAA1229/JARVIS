/**
 * RagService: ingestion, connectors, reindexing and retrieval on top of a VectorStore, an
 * EmbeddingProvider and the encrypted RagControl state. This is the object the server and the
 * pipeline use; `retrieve(query, {filters, k, sources})` returns RankedChunk[] with citations.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { episodeToText, type StoredEpisode } from '../learning/episodeStore.js';
import { DocumentParser } from '../memory/documentParser.js';
import { chunkByTokens } from './tokenizer.js';
import { HttpApiConnector, validateHttpConnector } from './connectors/httpApi.js';
import { createSqlConnector, assertReadOnlySql, type SqlDriver } from './connectors/sql.js';
import { isInsideApproved, listFolderFiles, validateApprovedFolder } from './connectors/folders.js';
import { RagControl, type ConnectorConfig, type DocumentRecord } from './control.js';
import type { EmbeddingProvider } from './embeddings.js';
import { htmlToText, jsonToText, parseFile, validateSourceName } from './parsers.js';
import { HybridRetriever } from './retriever.js';
import { sha256 } from './text.js';
import {
  RagError, type ChunkRecord, type RagRetriever, type RankedChunk, type RetrievalResult, type RetrieveOptions, type SourceType, type VectorStore,
} from './types.js';

export interface IngestInput {
  sourceName: string;
  content: string;
  collection: string;
  title?: string | undefined;
  type?: SourceType | undefined;
  project?: string | undefined;
  path?: string | undefined;
  author?: string | undefined;
  /** Epoch ms; defaults to now. */
  date?: number | undefined;
  aclOwner?: string | undefined;
  /** Stable origin key: re-ingesting the same origin replaces the old version. */
  originKey?: string | undefined;
  /** Fixed document id (migration); otherwise random. */
  documentId?: string | undefined;
  /** Replace an earlier document with the same source name in the collection. */
  replace?: boolean | undefined;
  /** Create the collection already approved (only for sources that carry their own approval). */
  autoApprove?: { by: string } | undefined;
  pages?: number | undefined;
}

export interface IngestResult { documentId: string; chunkCount: number; duplicate: boolean; embedded: boolean; replaced?: boolean; collection: string }

export interface EpisodeSource { list(status?: 'pending' | 'approved' | 'rejected'): StoredEpisode[] }
export interface ConversationSource {
  get(id: string): { id: string; title: string; updatedAt?: number; messages: Array<{ role: string; content: string }> } | undefined;
}
export interface SyncSummary { added: number; updated: number; unchanged: number; removed: number; failed: Array<{ item: string; error: string }> }

const MAX_CONTENT_CHARS = 2_000_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'folder';
const emptySummary = (): SyncSummary => ({ added: 0, updated: 0, unchanged: 0, removed: 0, failed: [] });

export interface RagServiceOptions {
  store: VectorStore;
  embeddings: EmbeddingProvider;
  control: RagControl;
  parser?: DocumentParser;
  /** Chunk size and overlap in tokens (defaults 300 / 40). */
  chunker?: { size?: number; overlap?: number };
  now?: () => number;
}

export class RagService implements RagRetriever {
  readonly store: VectorStore;
  readonly embeddings: EmbeddingProvider;
  readonly control: RagControl;
  private readonly retriever: HybridRetriever;
  private readonly parser: DocumentParser;
  private readonly chunker: { size?: number; overlap?: number };
  private readonly now: () => number;

  constructor(options: RagServiceOptions) {
    this.store = options.store; this.embeddings = options.embeddings; this.control = options.control;
    this.parser = options.parser ?? new DocumentParser();
    this.chunker = options.chunker ?? {};
    this.now = options.now ?? Date.now;
    this.retriever = new HybridRetriever({ store: this.store, embeddings: this.embeddings, control: this.control, now: this.now });
  }

  // ---------------- retrieval ----------------
  retrieve(query: string, options: RetrieveOptions = {}): Promise<RankedChunk[]> { return this.retriever.retrieve(query, options); }
  retrieveDetailed(query: string, options: RetrieveOptions = {}): Promise<RetrievalResult> { return this.retriever.retrieveDetailed(query, options); }

  // ---------------- ingestion ----------------
  async ingestText(input: IngestInput): Promise<IngestResult> {
    const collection = RagControl.validateCollection(input.collection);
    const source = validateSourceName(input.sourceName);
    if (typeof input.content !== 'string' || !input.content.trim()) throw new RagError('Content must not be empty.', 'invalid_input');
    if (input.content.length > MAX_CONTENT_CHARS) throw new RagError('Content exceeds the 2 million character limit.', 'invalid_input');
    if (input.documentId !== undefined && !ID_PATTERN.test(input.documentId)) throw new RagError('Invalid document id.', 'invalid_input');
    const text = input.content.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
    if (!text) throw new RagError('Content contains no usable text.', 'invalid_input');
    const contentHash = sha256(text);
    const collectionRecord = this.control.ensureCollection(collection, input.autoApprove ? 'approved' : 'pending', input.autoApprove?.by);

    // De-duplicate / replace.
    let replaced = false;
    if (input.originKey) {
      const existing = this.control.findByOrigin(input.originKey);
      if (existing) {
        if (existing.contentHash === contentHash && existing.collection === collection) return { documentId: existing.id, chunkCount: existing.chunkCount, duplicate: true, embedded: existing.embedded, collection };
        await this.deleteDocument(existing.id); replaced = true;
      }
    } else {
      const same = this.control.findByHash(contentHash, collection);
      if (same) return { documentId: same.id, chunkCount: same.chunkCount, duplicate: true, embedded: same.embedded, collection };
      if (input.replace) {
        for (const doc of this.control.documents(collection)) if (doc.source === source) { await this.deleteDocument(doc.id); replaced = true; }
      }
    }
    if (input.documentId && this.control.getDocument(input.documentId)) await this.deleteDocument(input.documentId);

    const pieces = chunkByTokens(text, { ...this.chunker, maxChunks: 2000 });
    if (!pieces.length) throw new RagError('Document produced no chunks.', 'invalid_input');
    const documentId = input.documentId ?? 'd' + randomUUID().replace(/-/g, '').slice(0, 24);
    const type = input.type ?? 'file';
    const date = input.date ?? this.now();
    const title = (input.title?.trim() || source).slice(0, 160);
    const records: ChunkRecord[] = pieces.map((piece, ordinal) => ({
      id: `${documentId}:${ordinal}`, documentId, ordinal, content: piece.text,
      meta: {
        source, type, project: input.project, path: input.path, date, author: input.author, collection,
        approval: collectionRecord.approval === 'approved' && this.control.isApproved(collection) ? 'approved' : 'pending',
        aclOwner: input.aclOwner, title, section: piece.section, page: piece.page, totalChunks: pieces.length,
      },
    }));
    // Embed (best effort). Remote vector databases need vectors; the local store can hold keyword-only chunks.
    const vectors = await this.embeddings.embed(records.map((r) => (r.meta.section ? r.meta.section + '\n' : '') + r.content), undefined, 'document');
    if (!vectors && this.store.requiresVectors) {
      const why = (await this.embeddings.status()).reason ?? 'embeddings are unavailable';
      throw new RagError(`The ${this.store.id} store needs embeddings, but ${why}`, 'embedding_unavailable');
    }
    if (vectors) records.forEach((r, i) => { r.vector = vectors[i]!; });
    await this.store.init(vectors?.[0]?.length);
    await this.store.upsert(records);
    const doc: DocumentRecord = {
      id: documentId, title, source, type, collection, project: input.project, path: input.path, author: input.author, aclOwner: input.aclOwner,
      date, contentHash, chunkCount: records.length, createdAt: this.now(), embedded: Boolean(vectors), originKey: input.originKey,
    };
    this.control.putDocument(doc);
    return { documentId, chunkCount: records.length, duplicate: false, embedded: Boolean(vectors), collection, ...(replaced ? { replaced: true } : {}) };
  }

  async ingestFile(input: Omit<IngestInput, 'content'> & { bytes: Buffer; ocr?: boolean }): Promise<IngestResult & { format: string; pages?: number | undefined }> {
    const parsed = await parseFile(input.sourceName, input.bytes, { ocr: input.ocr === true, parser: this.parser });
    const result = await this.ingestText({ ...input, content: parsed.text, title: input.title ?? parsed.title, pages: parsed.pages });
    return { ...result, format: parsed.format, pages: parsed.pages };
  }

  async deleteDocument(id: string): Promise<boolean> {
    const doc = this.control.getDocument(id);
    if (!doc) return false;
    await this.store.deleteDocument(id);
    this.control.removeDocument(id);
    return true;
  }

  async deleteCollection(name: string): Promise<number> {
    const ids = this.control.deleteCollection(name);
    for (const id of ids) await this.store.deleteDocument(id);
    return ids.length;
  }

  // ---------------- reindex ----------------
  /** Re-embed every chunk (after changing the embedding model) and rebuild the vector index. */
  async reindex(): Promise<{ chunks: number; embedded: boolean; reason?: string | undefined }> {
    const all = await this.store.scan({}, 1_000_000);
    const reset = (this.embeddings as { reset?: () => void; setExpectedDimension?: (d: number | undefined) => void });
    reset.reset?.(); reset.setExpectedDimension?.(undefined);
    const vectors: number[][] = [];
    for (let i = 0; i < all.length; i += 64) {
      const part = await this.embeddings.embed(all.slice(i, i + 64).map((r) => (r.meta.section ? r.meta.section + '\n' : '') + r.content), undefined, 'document');
      if (!part) {
        return { chunks: all.length, embedded: false, reason: (await this.embeddings.status(true)).reason ?? 'embeddings are unavailable; nothing was changed' };
      }
      vectors.push(...part);
    }
    await this.store.clear();
    if (all.length) {
      all.forEach((r, i) => { r.vector = vectors[i]!; });
      await this.store.init(vectors[0]!.length);
      for (let i = 0; i < all.length; i += 200) await this.store.upsert(all.slice(i, i + 200));
    }
    for (const doc of this.control.documents()) this.control.putDocument({ ...doc, embedded: true });
    return { chunks: all.length, embedded: true };
  }

  // ---------------- conversation / episode sources ----------------
  /** Opt a conversation in or out. Opting out removes its indexed text. */
  async setConversationOptIn(conversationId: string, enabled: boolean, by: string): Promise<void> {
    if (!ID_PATTERN.test(conversationId)) throw new RagError('Invalid conversation id.', 'invalid_input');
    this.control.setConversationOptIn(conversationId, enabled);
    if (enabled) this.control.ensureCollection('conversations', 'approved', by);
    else {
      const doc = this.control.findByOrigin('conversation:' + conversationId);
      if (doc) await this.deleteDocument(doc.id);
    }
  }

  async syncConversations(source: ConversationSource, aclOwner?: string): Promise<SyncSummary> {
    const summary = emptySummary();
    for (const id of this.control.optedInConversations()) {
      const conversation = source.get(id);
      if (!conversation) { summary.failed.push({ item: id, error: 'conversation not found' }); continue; }
      const text = conversation.messages.filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n');
      if (!text.trim()) { summary.unchanged++; continue; }
      await this.track(summary, 'conversation:' + id, () => this.ingestText({
        sourceName: `conversation-${id.slice(0, 40)}`, title: conversation.title || 'Conversation', content: text, collection: 'conversations', type: 'conversation',
        originKey: 'conversation:' + id, ...(conversation.updatedAt ? { date: conversation.updatedAt } : {}), ...(aclOwner ? { aclOwner } : {}),
      }));
    }
    return summary;
  }

  /** Index approved episodes only; episodes no longer approved (rejected, deleted) are removed. */
  async syncEpisodes(source: EpisodeSource, aclOwner?: string): Promise<SyncSummary> {
    const summary = emptySummary();
    const approved = source.list('approved');
    const live = new Set(approved.map((e) => 'episode:' + e.id));
    for (const stored of approved) {
      await this.track(summary, stored.id, () => this.ingestText({
        sourceName: `episode-${stored.id.slice(0, 40)}`, title: (stored.episode.prompt ?? 'Episode').slice(0, 80), content: episodeToText(stored), collection: 'episodes', type: 'episode',
        project: stored.episode.workspace?.slice(0, 80), date: Date.parse(stored.episode.startedAt) || this.now(), originKey: 'episode:' + stored.id,
        autoApprove: { by: 'episode-approval' }, ...(aclOwner ? { aclOwner } : {}),
      }));
    }
    for (const doc of this.control.documents('episodes')) {
      if (doc.originKey?.startsWith('episode:') && !live.has(doc.originKey)) { await this.deleteDocument(doc.id); summary.removed++; }
    }
    return summary;
  }

  // ---------------- project folders ----------------
  /** Approve a folder: its documents go to the folder's own (approved) collection. */
  addApprovedFolder(folder: string, approvedBy: string): { folder: string; collection: string } {
    const real = validateApprovedFolder(folder);
    this.control.setFolders([...this.control.folders(), real]);
    const collection = 'docs-' + slug(basename(real));
    this.control.ensureCollection(collection, 'approved', approvedBy);
    return { folder: real, collection };
  }

  async removeApprovedFolder(folder: string): Promise<void> {
    const real = validateApprovedFolder(folder);
    this.control.setFolders(this.control.folders().filter((f) => f !== real));
    const prefix = `folder:${real}:`;
    for (const doc of this.control.documents()) if (doc.originKey?.startsWith(prefix)) await this.deleteDocument(doc.id);
  }

  async syncFolders(aclOwner?: string): Promise<SyncSummary> {
    const summary = emptySummary();
    const folders = this.control.folders();
    for (const folder of folders) {
      const collection = 'docs-' + slug(basename(folder));
      let listing;
      try { listing = listFolderFiles(folder); } catch (error) { summary.failed.push({ item: folder, error: msg(error) }); continue; }
      const live = new Set<string>();
      for (const file of listing.files) {
        const originKey = `folder:${folder}:${file.relative}`;
        live.add(originKey);
        if (!isInsideApproved(file.absolute, folders)) { summary.failed.push({ item: file.relative, error: 'outside approved folders' }); continue; }
        await this.track(summary, file.relative, async () => {
          const parsed = await parseFile(basename(file.absolute), readFileSync(file.absolute), { parser: this.parser });
          return this.ingestText({
            sourceName: basename(file.absolute), title: parsed.title ?? file.relative, content: parsed.text, collection, type: 'project-doc', project: basename(folder),
            path: file.relative, date: Math.round(file.mtimeMs), originKey, ...(aclOwner ? { aclOwner } : {}),
          });
        });
      }
      for (const doc of this.control.documents(collection)) {
        if (doc.originKey?.startsWith(`folder:${folder}:`) && !live.has(doc.originKey)) { await this.deleteDocument(doc.id); summary.removed++; }
      }
    }
    return summary;
  }

  // ---------------- external connectors ----------------
  saveConnector(input: unknown): ConnectorConfig {
    const raw = input as Record<string, unknown>;
    let config: ConnectorConfig;
    if (raw?.kind === 'sql') {
      const id = String(raw.id ?? '');
      const collection = String(raw.collection ?? '');
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) throw new RagError('Connector id is invalid.', 'invalid_config');
      RagControl.validateCollection(collection);
      const driver = String(raw.driver ?? 'sqlite') as SqlDriver;
      if (!['sqlite', 'postgres', 'mysql', 'sqlserver'].includes(driver)) throw new RagError('Unknown SQL driver.', 'invalid_config');
      const query = String(raw.query ?? '');
      assertReadOnlySql(query);
      const column = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
      const textColumns = Array.isArray(raw.textColumns) ? raw.textColumns.map(String) : [];
      if (!column.test(String(raw.idColumn ?? '')) || !textColumns.length || !textColumns.every((c) => column.test(c)) || (raw.titleColumn !== undefined && raw.titleColumn !== '' && !column.test(String(raw.titleColumn)))) {
        throw new RagError('idColumn, textColumns and titleColumn must be plain column names.', 'invalid_config');
      }
      const maxRows = Math.min(Math.max(Number(raw.maxRows ?? 500) || 500, 1), 5000);
      config = { id, kind: 'sql', collection, driver, database: String(raw.database ?? ''), query, idColumn: String(raw.idColumn), textColumns, maxRows, ...(raw.titleColumn ? { titleColumn: String(raw.titleColumn) } : {}) };
    } else if (raw?.kind === 'http-api') config = validateHttpConnector(raw);
    else throw new RagError('Connector kind must be "http-api" or "sql".', 'invalid_config');
    this.control.ensureCollection(config.collection, 'pending');
    this.control.putConnector(config);
    return config;
  }

  async syncConnector(id: string, options: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<SyncSummary> {
    const config = this.control.connectors().find((c) => c.id === id);
    if (!config) throw new RagError('Connector not found.', 'not_found');
    const summary = emptySummary();
    const live = new Set<string>();
    if (config.kind === 'http-api') {
      const connector = new HttpApiConnector(config, options);
      for (const path of config.paths) {
        const originKey = `http:${id}:${path}`;
        live.add(originKey);
        await this.track(summary, path, async () => {
          const { text, contentType } = await connector.get(path);
          const body = /json/i.test(contentType) ? jsonToText(text) : /html/i.test(contentType) ? htmlToText(text).text : text;
          return this.ingestText({ sourceName: ('api-' + path.replace(/[^A-Za-z0-9._-]+/g, '_')).slice(0, 120), title: path, content: body, collection: config.collection, type: 'http-api', path, originKey });
        });
      }
    } else {
      const folders = this.control.folders();
      const sql = createSqlConnector(config.driver, config.database, folders.length ? { approvedRoots: folders } : {});
      try {
        const rows = await sql.query(config.query, [], config.maxRows ?? 500);
        for (const row of rows) {
          const rowId = String(row[config.idColumn] ?? '');
          if (!rowId) continue;
          const originKey = `sql:${id}:${rowId}`;
          live.add(originKey);
          const text = config.textColumns.map((c) => `${c}: ${String(row[c] ?? '')}`).join('\n');
          await this.track(summary, rowId, () => this.ingestText({
            sourceName: ('row-' + rowId.replace(/[^A-Za-z0-9._-]+/g, '_')).slice(0, 120), title: config.titleColumn ? String(row[config.titleColumn] ?? rowId) : rowId,
            content: text, collection: config.collection, type: 'sql', path: id, originKey,
          }));
        }
      } finally { await sql.close(); }
    }
    for (const doc of this.control.documents(config.collection)) {
      if (doc.originKey && doc.originKey.split(':')[0] === (config.kind === 'sql' ? 'sql' : 'http') && doc.originKey.startsWith(`${config.kind === 'sql' ? 'sql' : 'http'}:${id}:`) && !live.has(doc.originKey)) {
        await this.deleteDocument(doc.id); summary.removed++;
      }
    }
    return summary;
  }

  private async track(summary: SyncSummary, item: string, run: () => Promise<IngestResult>): Promise<void> {
    try {
      const r = await run();
      if (r.duplicate) summary.unchanged++; else if (r.replaced) summary.updated++; else summary.added++;
    } catch (error) { summary.failed.push({ item: item.slice(0, 120), error: msg(error) }); }
  }

  async status(): Promise<{ store: string; health: { ok: boolean; detail: string }; chunks: number; documents: number; embedding: Awaited<ReturnType<EmbeddingProvider['status']>> }> {
    return {
      store: this.store.id, health: await this.store.health(), chunks: await this.store.count(), documents: this.control.documents().length,
      embedding: await this.embeddings.status(),
    };
  }
}

const msg = (error: unknown): string => (error instanceof Error ? error.message : 'failed').slice(0, 200);
