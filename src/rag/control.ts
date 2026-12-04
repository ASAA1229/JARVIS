/**
 * Encrypted control-plane state for the RAG layer: collections and their approval status, the
 * document catalogue (metadata only), per-conversation opt-ins, connector configuration, approved
 * project folders and migration markers. It holds no chunk bodies and no secrets (connector auth is
 * an environment variable NAME, never a value). Stored with the same AES-256-GCM scheme as the
 * other JARVIS stores. This is also the authority for the approved-only retrieval gate, so the gate
 * holds identically for every vector store backend.
 */
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import { RagError, type ApprovalStatus, type SourceType } from './types.js';

export const COLLECTION_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface CollectionRecord { name: string; approval: ApprovalStatus; createdAt: number; approvedAt?: number | undefined; approvedBy?: string | undefined }

export interface DocumentRecord {
  id: string;
  title: string;
  source: string;
  type: SourceType;
  collection: string;
  project?: string | undefined;
  path?: string | undefined;
  author?: string | undefined;
  aclOwner?: string | undefined;
  date: number;
  contentHash: string;
  chunkCount: number;
  createdAt: number;
  embedded: boolean;
  /** Stable key of the origin (connector id + path, episode id...) used to replace on re-sync. */
  originKey?: string | undefined;
}

export type ConnectorConfig =
  | { id: string; kind: 'http-api'; collection: string; baseUrl: string; allowedPaths: string[]; paths: string[]; authEnv?: string | undefined; authScheme?: 'bearer' | 'header' | undefined; authHeader?: string | undefined }
  | { id: string; kind: 'sql'; collection: string; driver: 'sqlite' | 'postgres' | 'mysql' | 'sqlserver'; database: string; query: string; idColumn: string; titleColumn?: string | undefined; textColumns: string[]; maxRows?: number | undefined };

interface ControlState {
  version: 1;
  collections: Record<string, CollectionRecord>;
  documents: Record<string, DocumentRecord>;
  conversations: Record<string, { enabled: boolean; at: number; lastSyncedMessages?: number }>;
  connectors: ConnectorConfig[];
  folders: string[];
  migrations: Record<string, { at: number; imported: number; skipped: number }>;
}

const empty = (): ControlState => ({ version: 1, collections: {}, documents: {}, conversations: {}, connectors: [], folders: [], migrations: {} });
const MAX_DOCUMENTS = 20_000;

export class RagControl {
  private state: ControlState = empty();
  private readonly file: EncryptedJsonFile<ControlState> | undefined;

  constructor(filePath: string | undefined, ownerControlToken: string | undefined, private readonly registry?: KnowledgeSourceRegistry) {
    if (!filePath || !ownerControlToken) return;
    this.file = new EncryptedJsonFile<ControlState>(filePath, ownerControlToken, 'JARVIS-RAG-CONTROL-V1');
    const loaded = this.file.read();
    if (loaded !== undefined) {
      if (!loaded || loaded.version !== 1 || typeof loaded.collections !== 'object' || typeof loaded.documents !== 'object') {
        throw new Error('RAG control state failed validation; refusing to overwrite it.');
      }
      this.state = { ...empty(), ...loaded };
    }
  }

  private save(): void { this.file?.write(this.state); }

  // ---- collections ----
  static validateCollection(name: unknown): string {
    if (typeof name !== 'string' || !COLLECTION_PATTERN.test(name)) throw new RagError('Collection must be 1-40 lowercase letters, digits, hyphens or underscores.', 'invalid_input');
    return name;
  }

  /** Creates the collection as pending when it does not exist (new knowledge is never trusted by default). */
  ensureCollection(name: string, approval: ApprovalStatus = 'pending', approvedBy = 'system'): CollectionRecord {
    RagControl.validateCollection(name);
    let record = this.state.collections[name];
    if (!record) {
      record = { name, approval, createdAt: Date.now(), ...(approval === 'approved' ? { approvedAt: Date.now(), approvedBy } : {}) };
      this.state.collections[name] = record;
      this.save();
    }
    return { ...record };
  }

  approveCollection(name: string, approvedBy: string): CollectionRecord {
    RagControl.validateCollection(name);
    const record = this.state.collections[name] ?? this.ensureCollection(name);
    const updated: CollectionRecord = { ...record, approval: 'approved', approvedAt: Date.now(), approvedBy: approvedBy.slice(0, 100) };
    this.state.collections[name] = updated;
    this.save();
    this.registry?.approve(name, approvedBy);
    return { ...updated };
  }

  revokeCollection(name: string): boolean {
    const record = this.state.collections[name];
    if (!record) return false;
    this.state.collections[name] = { name, approval: 'pending', createdAt: record.createdAt };
    this.save();
    this.registry?.revoke(name);
    return true;
  }

  deleteCollection(name: string): string[] {
    const ids = Object.values(this.state.documents).filter((d) => d.collection === name).map((d) => d.id);
    for (const id of ids) delete this.state.documents[id];
    delete this.state.collections[name];
    this.save();
    this.registry?.revoke(name);
    return ids;
  }

  /** The live approved-only gate: control record approved AND, when enforced, the legacy registry agrees. */
  isApproved(name: string): boolean {
    if (this.state.collections[name]?.approval !== 'approved') return false;
    return this.registry ? this.registry.isApproved(name) : true;
  }

  approvedCollections(): string[] {
    return Object.keys(this.state.collections).filter((name) => this.isApproved(name));
  }

  collections(): Array<CollectionRecord & { approved: boolean; documents: number; chunks: number }> {
    return Object.values(this.state.collections).map((c) => {
      const docs = Object.values(this.state.documents).filter((d) => d.collection === c.name);
      return { ...c, approved: this.isApproved(c.name), documents: docs.length, chunks: docs.reduce((s, d) => s + d.chunkCount, 0) };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---- documents ----
  putDocument(doc: DocumentRecord): void {
    if (!this.state.documents[doc.id] && Object.keys(this.state.documents).length >= MAX_DOCUMENTS) throw new RagError('Document catalogue limit reached.', 'limit');
    this.state.documents[doc.id] = doc;
    this.save();
  }
  getDocument(id: string): DocumentRecord | undefined { const d = this.state.documents[id]; return d ? { ...d } : undefined; }
  removeDocument(id: string): boolean { const had = id in this.state.documents; delete this.state.documents[id]; if (had) this.save(); return had; }
  documents(collection?: string): DocumentRecord[] {
    return Object.values(this.state.documents).filter((d) => !collection || d.collection === collection).sort((a, b) => b.createdAt - a.createdAt).map((d) => ({ ...d }));
  }
  findByHash(hash: string, collection: string): DocumentRecord | undefined {
    return Object.values(this.state.documents).find((d) => d.contentHash === hash && d.collection === collection);
  }
  findByOrigin(originKey: string): DocumentRecord | undefined {
    return Object.values(this.state.documents).find((d) => d.originKey === originKey);
  }

  // ---- conversations ----
  setConversationOptIn(id: string, enabled: boolean): void {
    this.state.conversations[id] = { enabled, at: Date.now(), ...(this.state.conversations[id]?.lastSyncedMessages !== undefined ? { lastSyncedMessages: this.state.conversations[id]!.lastSyncedMessages! } : {}) };
    this.save();
  }
  optedInConversations(): string[] { return Object.entries(this.state.conversations).filter(([, v]) => v.enabled).map(([id]) => id); }
  isConversationOptedIn(id: string): boolean { return this.state.conversations[id]?.enabled === true; }
  conversationOptIns(): Record<string, { enabled: boolean; at: number }> { return structuredClone(this.state.conversations); }

  // ---- connectors / folders ----
  connectors(): ConnectorConfig[] { return structuredClone(this.state.connectors); }
  putConnector(config: ConnectorConfig): void {
    const index = this.state.connectors.findIndex((c) => c.id === config.id);
    if (index >= 0) this.state.connectors[index] = config; else {
      if (this.state.connectors.length >= 50) throw new RagError('Too many connectors.', 'limit');
      this.state.connectors.push(config);
    }
    this.save();
  }
  removeConnector(id: string): boolean {
    const before = this.state.connectors.length;
    this.state.connectors = this.state.connectors.filter((c) => c.id !== id);
    if (this.state.connectors.length !== before) this.save();
    return this.state.connectors.length !== before;
  }
  folders(): string[] { return [...this.state.folders]; }
  setFolders(folders: string[]): void { this.state.folders = [...new Set(folders)].slice(0, 50); this.save(); }

  // ---- migrations ----
  migration(name: string): { at: number; imported: number; skipped: number } | undefined { return this.state.migrations[name] ? { ...this.state.migrations[name]! } : undefined; }
  recordMigration(name: string, imported: number, skipped: number): void { this.state.migrations[name] = { at: Date.now(), imported, skipped }; this.save(); }
}
