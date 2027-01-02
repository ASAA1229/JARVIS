/**
 * Database persistence for JARVIS (PostgreSQL/MySQL + MongoDB).
 *
 * The runtime stores are synchronous local files (the authoritative working copy and the fallback). This
 * module makes the databases the durable home of that data:
 *   - startup restore: any state file missing locally is rebuilt from a configured SQL store before the server opens it;
 *   - write-behind sync: changed state files, Studio chats, approvals and IDE captures go to SQL; learning
 *     content (episodes, memory items, learning events, batches) goes to MongoDB, on an interval and at shutdown;
 *   - deletions: only an explicit deletion record (storage/deletionLedger.ts) removes a row from a mirror. An id that is
 *     merely missing locally is left alone, so a lost or empty local file never wipes the mirrors;
 *   - unchecked copies: when a SQL mirror could not be read at startup, a file that was missing then is not uploaded over a
 *     different copy in the mirror (mirrorHold.ts);
 *   - fallback: when a database is unreachable nothing is lost or blocked. Local files keep working and the next
 *     sync catches up. Errors are reported by code only, never with a connection string.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { StoredEpisode } from '../learning/episodeStore.js';
import type { DeletionLedger, MirrorStoreName, Tombstone } from '../storage/deletionLedger.js';
import type { BatchRecord, ExportBundle } from '../storage/repository.js';
import type { StudioConversation } from '../studio/studioStore.js';
import { safeDbError, type PersistenceConfig } from './config.js';
import { RELATIONAL_TABLES, rowVersion, type ComparedKind, type RelationalKind } from './encryptedCells.js';
import { heldNames, holdUploads, readHolds, type SqlMirrorName } from './mirrorHold.js';
import { MONGO_COLLECTIONS, MongoDocStore, type MongoCollectionName } from './mongoStore.js';
import { MySqlStore } from './mysqlStore.js';
import { PostgresStore } from './postgresStore.js';
import { writeRestoreMarker } from './restoreMarker.js';

const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** Confirmed deletion records are kept this long, so a database that is switched on again later still gets them. */
const DELETION_RECORD_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export interface MirrorSources {
  studioConversations?(): StudioConversation[];
  episodes?(): StoredEpisode[];
  repositoryExport?(): ExportBundle | undefined;
  /** Deletion records of the local stores. */
  deletions?(): DeletionLedger[];
}

export interface MirrorStatus {
  postgres: 'off' | 'up' | 'down';
  mysql: 'off' | 'up' | 'down';
  mongo: 'off' | 'up' | 'down';
  lastSyncAt?: number;
  lastError?: string;
  /** State files not uploaded because the mirror holds a different copy that was never compared, as `store/name`. */
  held: string[];
  synced: { files: number; conversations: number; approvals: number; captures: number; documents: number; deletions: number };
}

interface RelationalStore {
  deleteRows(kind: RelationalKind, ids: readonly string[]): Promise<number>;
  connect(): Promise<void>;
  close(): Promise<void>;
  fileHashes(): Promise<Map<string, string>>;
  listFiles(): Promise<string[]>;
  getFile(name: string): Promise<Buffer | undefined>;
  putFile(name: string, content: Buffer, mtimeMs: number): Promise<string>;
  conversationStamps(): Promise<Map<string, string>>;
  upsertConversation(conversation: StudioConversation): Promise<void>;
  rowVersions(kind: ComparedKind): Promise<Map<string, string>>;
  upsertApproval(approval: { id: string; queue: string; itemId: string; status: string; batchId?: string; summary?: string; createdAt: number }): Promise<void>;
  upsertCapture(capture: { id: string; status: string; source?: string; keyId?: string; receivedAt: string; prompt?: string }): Promise<void>;
}

export interface MirrorOptions {
  config: PersistenceConfig;
  ownerControlToken: string;
  statePath: string;
  auditPath: string;
  sources?: MirrorSources;
  log?: (message: string) => void;
}

/** True for state files that belong to this JARVIS install and are safe to byte-copy. */
export function isMirroredStateFile(name: string, stateBase: string, auditBase: string): boolean {
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  if (/\.tmp(-|$)/.test(name) || /\.(sqlite|sqlite-wal|sqlite-shm|lock)$/.test(name)) return false;
  return name === auditBase || name === stateBase || name.startsWith(stateBase + '.');
}

/** Changes whenever items are added or their undo text is cleared, so the mirror never keeps an older batch body. */
function batchVersion(batch: BatchRecord): string {
  return `${batch.undoneAt ?? ''}:${batch.items.length}:${batch.items.filter((item) => item.undo !== undefined).length}`;
}

function sha(content: Buffer): string { return createHash('sha256').update(content).digest('hex'); }

function atomicWrite(path: string, content: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-restore`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Mirrored state files that exist locally: name -> path. */
function localStateFiles(statePath: string, auditPath: string): Map<string, string> {
  const dir = dirname(resolve(statePath));
  const files = new Map<string, string>();
  if (existsSync(dir)) for (const name of readdirSync(dir)) if (isMirroredStateFile(name, basename(statePath), basename(auditPath))) files.set(name, join(dir, name));
  if (existsSync(auditPath)) files.set(basename(auditPath), resolve(auditPath));
  return files;
}

/** Names that may not be uploaded yet. The files are read for it only while a skipped restore is on record. */
function checkHold(store: SqlMirrorName, mirrored: ReadonlyMap<string, string>, statePath: string, auditPath: string): Set<string> {
  const dir = dirname(resolve(statePath));
  if (!readHolds(dir)[store]) return new Set();
  const local = new Map<string, string>();
  for (const [name, path] of localStateFiles(statePath, auditPath)) { try { local.set(name, sha(readFileSync(path))); } catch { /* unreadable: stays held */ } }
  return heldNames(dir, store, new Map([...mirrored].filter(([name]) => isMirroredStateFile(name, basename(statePath), basename(auditPath)))), local);
}

/**
 * Rebuilds state files that are missing locally from the configured SQL databases. Existing local files are never overwritten.
 * Run before the server opens its stores. Returns the restored names; an unreachable database restores nothing,
 * and its copies are then protected from being replaced before they were compared.
 */
export async function restoreMissingStateFiles(options: Pick<MirrorOptions, 'config' | 'ownerControlToken' | 'statePath' | 'auditPath' | 'log'>): Promise<string[]> {
  const { config, ownerControlToken, statePath, auditPath } = options;
  const stores: Array<{ kind: SqlMirrorName; store: RelationalStore }> = [];
  if (config.postgresUrl) stores.push({ kind: 'postgres', store: new PostgresStore(config.postgresUrl, ownerControlToken) });
  if (config.mysqlUrl) stores.push({ kind: 'mysql', store: new MySqlStore(config.mysqlUrl, ownerControlToken) });
  const stateDirectory = dirname(resolve(statePath));
  const restored: string[] = [];
  const stateBase = basename(statePath);
  const auditBase = basename(auditPath);
  for (const { kind, store } of stores) {
    try {
      await store.connect();
      for (const name of await store.listFiles()) {
        if (!isMirroredStateFile(name, stateBase, auditBase)) continue;
        const target = name === auditBase ? resolve(auditPath) : join(stateDirectory, name);
        if (existsSync(target)) continue;
        const content = await store.getFile(name);
        if (!content) continue;
        writeRestoreMarker(stateDirectory, 'database', [...restored, name]);
        atomicWrite(target, content);
        restored.push(name);
      }
      checkHold(kind, await store.fileHashes(), statePath, auditPath);
    } catch (error) {
      options.log?.(`Database restore skipped (${safeDbError(error)}); continuing with local files`);
      mkdirSync(stateDirectory, { recursive: true });
      holdUploads(stateDirectory, kind, [...localStateFiles(statePath, auditPath).keys()]);
    } finally {
      await store.close().catch(() => undefined);
    }
  }
  if (restored.length) options.log?.(`Restored ${restored.length} state file(s) from configured SQL database(s)`);
  return restored;
}

/** What a SQL mirror is known to hold. Dropped after any failure, so the next pass compares with the database again. */
interface Known { files: Map<string, string>; rows: Map<ComparedKind, Map<string, string>> }
const nothingKnown = (): Known => ({ files: new Map(), rows: new Map() });

export class PersistenceMirror {
  private postgres?: PostgresStore;
  private mysql?: MySqlStore;
  private mongo?: MongoDocStore;
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly known: Record<SqlMirrorName, Known> = { postgres: nothingKnown(), mysql: nothingKnown() };
  private status: MirrorStatus;

  constructor(private readonly options: MirrorOptions) {
    this.status = {
      postgres: options.config.postgresUrl ? 'down' : 'off',
      mysql: options.config.mysqlUrl ? 'down' : 'off',
      mongo: options.config.mongoUri ? 'down' : 'off',
      held: [],
      synced: { files: 0, conversations: 0, approvals: 0, captures: 0, documents: 0, deletions: 0 },
    };
  }

  getStatus(): MirrorStatus { return structuredClone(this.status); }
  private log(message: string): void { this.options.log?.(message); }

  private async connect(): Promise<void> {
    const { config, ownerControlToken } = this.options;
    if (config.postgresUrl && !this.postgres) {
      const store = new PostgresStore(config.postgresUrl, ownerControlToken);
      try { await store.connect(); this.postgres = store; this.status.postgres = 'up'; this.log('PostgreSQL persistence connected'); }
      catch (error) { this.status.postgres = 'down'; this.status.lastError = `postgres:${safeDbError(error)}`; await store.close().catch(() => undefined); }
    }
    if (config.mysqlUrl && !this.mysql) {
      const store = new MySqlStore(config.mysqlUrl, ownerControlToken);
      try { await store.connect(); this.mysql = store; this.status.mysql = 'up'; this.log('MySQL persistence connected'); }
      catch (error) { this.status.mysql = 'down'; this.status.lastError = `mysql:${safeDbError(error)}`; await store.close().catch(() => undefined); }
    }
    if (config.mongoUri && !this.mongo) {
      const store = new MongoDocStore(config.mongoUri, config.mongoDb, ownerControlToken);
      try { await store.connect(); this.mongo = store; this.status.mongo = 'up'; this.log('MongoDB persistence connected'); }
      catch (error) { this.status.mongo = 'down'; this.status.lastError = `mongo:${safeDbError(error)}`; await store.close().catch(() => undefined); }
    }
  }

  /** Starts the periodic sync (first run migrates everything already on disk). */
  async start(): Promise<void> {
    if (this.status.postgres === 'off' && this.status.mysql === 'off' && this.status.mongo === 'off') return;
    await this.syncOnce();
    this.timer = setInterval(() => { void this.syncOnce(); }, this.options.config.syncIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.syncOnce().catch(() => undefined);
    await this.postgres?.close().catch(() => undefined);
    await this.mysql?.close().catch(() => undefined);
    await this.mongo?.close().catch(() => undefined);
    this.postgres = undefined;
    this.mysql = undefined;
    this.mongo = undefined;
  }

  /** One sync pass. Never throws: a failing database is marked down and retried on the next pass. */
  async syncOnce(): Promise<MirrorStatus> {
    if (this.running) return this.getStatus();
    this.running = true;
    try {
      await this.connect();
      if (this.postgres) {
        try { await this.syncRelational('postgres', this.postgres, this.known.postgres); this.status.postgres = 'up'; }
        catch (error) { this.known.postgres = nothingKnown(); this.status.postgres = 'down'; this.status.lastError = `postgres:${safeDbError(error)}`; await this.postgres.close().catch(() => undefined); this.postgres = undefined; }
      }
      if (this.mysql) {
        try { await this.syncRelational('mysql', this.mysql, this.known.mysql); this.status.mysql = 'up'; }
        catch (error) { this.known.mysql = nothingKnown(); this.status.mysql = 'down'; this.status.lastError = `mysql:${safeDbError(error)}`; await this.mysql.close().catch(() => undefined); this.mysql = undefined; }
      }
      if (this.mongo) {
        try { await this.syncMongo(this.mongo); this.status.mongo = 'up'; }
        catch (error) { this.status.mongo = 'down'; this.status.lastError = `mongo:${safeDbError(error)}`; await this.mongo.close().catch(() => undefined); this.mongo = undefined; }
      }
      this.status.lastSyncAt = Date.now();
      const configured = (['postgres', 'mysql', 'mongo'] as const).filter((name) => this.status[name] !== 'off');
      try { for (const ledger of this.options.sources?.deletions?.() ?? []) ledger.prune(configured, Date.now() - DELETION_RECORD_TTL_MS); }
      catch { /* housekeeping only: the records stay and are pruned on a later pass */ }
    } finally {
      this.running = false;
    }
    return this.getStatus();
  }

  /**
   * Applies recorded deletions, then confirms them. Runs after the uploads of the same pass: an item deleted while the
   * pass was uploading it is therefore removed again here. An interruption before the confirmation only repeats a no-op.
   */
  private async applyDeletions<K extends string>(name: MirrorStoreName, supports: (kind: string) => kind is K, remove: (kind: K, ids: string[]) => Promise<number>): Promise<void> {
    let removed = 0;
    for (const ledger of this.options.sources?.deletions?.() ?? []) {
      const pending = ledger.pending(name);
      if (!pending.length) continue;
      const byKind = new Map<string, Tombstone[]>();
      for (const item of pending) {
        const items = byKind.get(item.kind);
        if (items) items.push(item); else byKind.set(item.kind, [item]);
      }
      for (const [kind, items] of byKind) if (supports(kind)) removed += await remove(kind, items.map((item) => item.id));
      ledger.acknowledge(name, pending);
    }
    this.status.synced.deletions += removed;
    if (removed) this.log(`Removed ${removed} deleted item(s) from ${name}`);
  }

  /** Uploads only the rows that differ from what the mirror holds. Returns how many were written. */
  private async uploadRows<T extends { id: string }>(known: Known, kind: ComparedKind, store: RelationalStore, items: readonly T[], version: (item: T) => string, upload: (item: T) => Promise<void>): Promise<number> {
    const before = known.rows.get(kind) ?? (items.length ? await store.rowVersions(kind) : new Map<string, string>());
    // Rebuilt from the local items: an id that left and comes back later is then uploaded again.
    const after = new Map<string, string>();
    let written = 0;
    for (const item of items) {
      const current = version(item);
      if (before.get(item.id) !== current) { await upload(item); written += 1; }
      after.set(item.id, current);
    }
    if (items.length) known.rows.set(kind, after); else known.rows.delete(kind);
    return written;
  }

  private async syncRelational(name: SqlMirrorName, store: RelationalStore, known: Known): Promise<void> {
    const { statePath, auditPath, sources } = this.options;
    const fileHashes = known.files;
    if (fileHashes.size === 0) for (const [file, hash] of await store.fileHashes()) fileHashes.set(file, hash);
    const candidates = localStateFiles(statePath, auditPath);
    const held = [...checkHold(name, fileHashes, statePath, auditPath)].filter((file) => candidates.has(file));
    for (const file of held) {
      candidates.delete(file);
      if (!this.status.held.includes(`${name}/${file}`)) this.log(`${file} is not uploaded to ${name}: it was missing locally while the database was unreachable, and the database holds a different copy. See "A database copy that was not compared" in docs/DATA-SAFETY.md`);
    }
    this.status.held = [...this.status.held.filter((entry) => !entry.startsWith(`${name}/`)), ...held.map((file) => `${name}/${file}`)];
    let files = 0;
    for (const [name, path] of candidates) {
      let stat; try { stat = statSync(path); } catch { continue; }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      let content: Buffer; try { content = readFileSync(path); } catch { continue; }
      const hash = sha(content);
      if (fileHashes.get(name) === hash) continue;
      await store.putFile(name, content, stat.mtimeMs);
      fileHashes.set(name, hash);
      files++;
    }
    this.status.synced.files += files;

    const conversations = sources?.studioConversations?.() ?? [];
    if (conversations.length) {
      const stamps = await store.conversationStamps();
      for (const conversation of conversations) {
        if (stamps.get(conversation.id) === `${conversation.updatedAt}:${conversation.messages.length}`) continue;
        await store.upsertConversation(conversation);
        this.status.synced.conversations++;
      }
    }
    const bundle = sources?.repositoryExport?.();
    if (bundle) {
      this.status.synced.approvals += await this.uploadRows(known, 'approvals', store, bundle.approvals,
        (approval) => rowVersion(approval.status, approval.batchId, approval.summary), (approval) => store.upsertApproval(approval));
    }
    this.status.synced.captures += await this.uploadRows(known, 'episodes', store, sources?.episodes?.() ?? [],
      (stored) => rowVersion(stored.status, undefined, stored.episode.prompt),
      (stored) => store.upsertCapture({ id: stored.id, status: stored.status, source: stored.episode.source, keyId: stored.keyId, receivedAt: stored.receivedAt, prompt: stored.episode.prompt }));
    await this.applyDeletions(name, (kind): kind is RelationalKind => kind in RELATIONAL_TABLES, (kind, ids) => {
      if (kind !== 'studio_conversations') for (const id of ids) known.rows.get(kind)?.delete(id);
      return store.deleteRows(kind, ids);
    });
  }

  private async syncMongo(store: MongoDocStore): Promise<void> {
    await this.uploadDocuments(store);
    await this.applyDeletions('mongo', (kind): kind is MongoCollectionName => (MONGO_COLLECTIONS as readonly string[]).includes(kind), (kind, ids) => store.deleteRows(kind, ids));
  }

  private async uploadDocuments(store: MongoDocStore): Promise<void> {
    const { sources } = this.options;
    const episodeStamps = await store.stamps('episodes');
    for (const stored of sources?.episodes?.() ?? []) {
      const stamp = `${stored.status}|${stored.receivedAt}`;
      if (episodeStamps.get(stored.id) === stamp) continue;
      await store.put('episodes', stored.id, { status: stored.status, createdAt: Date.parse(stored.receivedAt) || Date.now(), version: stored.receivedAt }, stored);
      this.status.synced.documents++;
    }
    const bundle = sources?.repositoryExport?.();
    if (!bundle) return;
    const groups: Array<['memory_items' | 'learning_events' | 'batches', Array<{ id: string; status?: string; createdAt: number; version: string }>, unknown[]]> = [
      ['memory_items', bundle.memoryItems.map((x) => ({ id: x.id, status: x.status, createdAt: x.createdAt, version: String(x.updatedAt) })), bundle.memoryItems],
      ['learning_events', bundle.learningEvents.map((x) => ({ id: x.id, status: String(x.processed), createdAt: x.createdAt, version: String(x.processed) })), bundle.learningEvents],
      ['batches', bundle.batches.map((x) => ({ id: x.id, status: x.status, createdAt: x.createdAt, version: batchVersion(x) })), bundle.batches],
    ];
    for (const [collection, metas, docs] of groups) {
      const stamps = await store.stamps(collection);
      for (let index = 0; index < metas.length; index++) {
        const meta = metas[index]!;
        if (stamps.get(meta.id) === `${meta.status ?? ''}|${meta.version}`) continue;
        await store.put(collection, meta.id, { ...(meta.status !== undefined ? { status: meta.status } : {}), createdAt: meta.createdAt, version: meta.version }, docs[index]);
        this.status.synced.documents++;
      }
    }
  }
}
