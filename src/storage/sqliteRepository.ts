/**
 * Default storage backend on Node's built-in node:sqlite (no dependency).
 *
 * Each record is stored as one row: a few plain, indexed columns for lookup (layer, status, queue ...)
 * and a `body` column holding the whole record as AES-256-GCM encrypted JSON, so memory text, batch
 * undo data and learning-event text are never written to disk in clear.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { renameWithRetry } from '../core/atomicRename.js';
import { ColumnCipher } from './columnCipher.js';
import type { DeletionLedger, MirroredKind, MirrorStoreName } from './deletionLedger.js';
import { MIGRATIONS, type Migration } from './migrations.js';
import type {
  ApprovalRecordRow, BatchRecord, ExportBundle, LearningEventRecord, ListOptions, MemoryItemRecord, MetricRecord,
  RecordTable, Scalar, StorageRepository,
} from './repository.js';

interface TableSpec {
  table: string;
  /** record field -> column */
  indexed: Record<string, string>;
}

const SPECS = {
  memoryItems: { table: 'memory_items', indexed: { layer: 'layer', project: 'project', status: 'status', source: 'source', createdAt: 'created_at' } },
  approvals: { table: 'approvals', indexed: { queue: 'queue', itemId: 'item_id', status: 'status', batchId: 'batch_id', createdAt: 'created_at' } },
  batches: { table: 'batches', indexed: { queue: 'queue', action: 'action', status: 'status', expiresAt: 'expires_at', createdAt: 'created_at' } },
  learningEvents: { table: 'learning_events', indexed: { kind: 'kind', processed: 'processed', createdAt: 'created_at' } },
  metrics: { table: 'metrics', indexed: { name: 'name', value: 'value', createdAt: 'created_at' } },
} as const satisfies Record<string, TableSpec>;

const MAX_LIST = 10_000;

class SqliteTable<T extends { id: string }> implements RecordTable<T> {
  constructor(private readonly db: DatabaseSync, private readonly cipher: ColumnCipher, private readonly spec: TableSpec) {}

  private aad(id: string): string { return `${this.spec.table}:body:${id}`; }
  private column(field: string): string {
    const column = this.spec.indexed[field];
    if (!column) throw new Error(`"${field}" is not an indexed field of ${this.spec.table}.`);
    return column;
  }
  private decode(body: string, id: string): T { return JSON.parse(this.cipher.decrypt(body, this.aad(id))) as T; }

  private whereClause(where: Record<string, Scalar> | undefined): { sql: string; params: Scalar[] } {
    const parts: string[] = [];
    const params: Scalar[] = [];
    for (const [field, value] of Object.entries(where ?? {})) {
      const column = this.column(field);
      if (value === null) parts.push(`${column} IS NULL`);
      else { parts.push(`${column} = ?`); params.push(value); }
    }
    return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
  }

  put(record: T): T {
    if (typeof record.id !== 'string' || !record.id) throw new Error('A record id is required.');
    const columns = ['id', 'updated_at', 'body', ...Object.values(this.spec.indexed)];
    const values: Array<Scalar> = [record.id, Date.now(), this.cipher.encrypt(JSON.stringify(record), this.aad(record.id))];
    for (const field of Object.keys(this.spec.indexed)) {
      const raw = (record as Record<string, unknown>)[field];
      values.push(raw === undefined || raw === null ? null : typeof raw === 'boolean' ? Number(raw) : (raw as Scalar));
    }
    const updates = columns.slice(1).map((column) => `${column} = excluded.${column}`).join(', ');
    this.db.prepare(`INSERT INTO ${this.spec.table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT(id) DO UPDATE SET ${updates}`).run(...values);
    return record;
  }

  get(id: string): T | undefined {
    const row = this.db.prepare(`SELECT body FROM ${this.spec.table} WHERE id = ?`).get(id) as { body: string } | undefined;
    return row ? this.decode(row.body, id) : undefined;
  }

  delete(id: string): boolean {
    return Number(this.db.prepare(`DELETE FROM ${this.spec.table} WHERE id = ?`).run(id).changes) > 0;
  }

  list(options: ListOptions = {}): T[] {
    const { sql, params } = this.whereClause(options.where);
    const order = this.column(options.orderBy ?? 'createdAt');
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? MAX_LIST), 1), MAX_LIST);
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
    const rows = this.db.prepare(`SELECT id, body FROM ${this.spec.table}${sql} ORDER BY ${order} ${options.desc ? 'DESC' : 'ASC'}, id ASC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Array<{ id: string; body: string }>;
    return rows.map((row) => this.decode(row.body, row.id));
  }

  count(where?: Record<string, Scalar>): number {
    const { sql, params } = this.whereClause(where);
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${this.spec.table}${sql}`).get(...params) as { n: number }).n);
  }

  deleteWhere(where: Record<string, Scalar>): number {
    if (!Object.keys(where).length) throw new Error('deleteWhere requires at least one filter.');
    const { sql, params } = this.whereClause(where);
    return Number(this.db.prepare(`DELETE FROM ${this.spec.table}${sql}`).run(...params).changes);
  }
}

/** Tables copied to a database mirror. Every deletion from them is recorded for the mirrors. */
const MIRRORED_TABLES = ['memory_items', 'approvals', 'batches', 'learning_events'] as const satisfies readonly MirroredKind[];

/**
 * Deletion records are written by triggers, so no delete path can forget one and the record commits with the deletion.
 * Deliberately not a numbered migration: an older build refuses a newer schema version, which would block a rollback,
 * while an extra table and triggers keep working under it.
 */
function installDeletionLedger(db: DatabaseSync): DeletionLedger {
  db.exec("CREATE TABLE IF NOT EXISTS mirror_deletions (kind TEXT NOT NULL, id TEXT NOT NULL, deleted_at INTEGER NOT NULL, done TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, id))");
  const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
  for (const table of MIRRORED_TABLES) {
    if (!present.has(table)) continue;
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_deleted AFTER DELETE ON ${table} BEGIN
        INSERT OR REPLACE INTO mirror_deletions (kind, id, deleted_at) VALUES ('${table}', OLD.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_recreated AFTER INSERT ON ${table} BEGIN
        DELETE FROM mirror_deletions WHERE kind = '${table}' AND id = NEW.id; END;`);
  }
  const doneBy = (store: MirrorStoreName) => `%,${store},%`;
  return {
    pending: (store) => (db.prepare('SELECT kind, id, deleted_at FROM mirror_deletions WHERE done NOT LIKE ? ORDER BY deleted_at').all(doneBy(store)) as Array<{ kind: MirroredKind; id: string; deleted_at: number }>)
      .map((row) => ({ kind: row.kind, id: row.id, deletedAt: Number(row.deleted_at) })),
    acknowledge: (store, tombstones) => {
      const update = db.prepare("UPDATE mirror_deletions SET done = done || ? WHERE kind = ? AND id = ? AND deleted_at = ? AND done NOT LIKE ?");
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of tombstones) update.run(`,${store},`, item.kind, item.id, item.deletedAt, doneBy(store));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    prune: (stores, before) => {
      if (!stores.length) return;
      db.prepare(`DELETE FROM mirror_deletions WHERE deleted_at < ? AND ${stores.map(() => 'done LIKE ?').join(' AND ')}`).run(before, ...stores.map(doneBy));
    },
  };
}

export interface SqliteRepositoryOptions {
  /** Database file path, or ':memory:'. */
  path: string;
  ownerControlToken: string;
  /** Test seam: replace the migration list (must be append-only and start at version 1). */
  migrations?: readonly Migration[];
}

export class SqliteRepository implements StorageRepository {
  readonly backend = 'sqlite' as const;
  readonly location: string;
  readonly memoryItems: RecordTable<MemoryItemRecord>;
  readonly approvals: RecordTable<ApprovalRecordRow>;
  readonly batches: RecordTable<BatchRecord>;
  readonly learningEvents: RecordTable<LearningEventRecord>;
  readonly metrics: RecordTable<MetricRecord>;
  readonly deletions: DeletionLedger;
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(options: SqliteRepositoryOptions) {
    const cipher = new ColumnCipher(options.ownerControlToken);
    this.location = options.path === ':memory:' ? options.path : resolve(options.path);
    if (this.location !== ':memory:') mkdirSync(dirname(this.location), { recursive: true });
    this.db = new DatabaseSync(this.location);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    try { this.migrate(options.migrations ?? MIGRATIONS); } catch (error) { this.db.close(); throw error; }
    this.deletions = installDeletionLedger(this.db);
    this.memoryItems = new SqliteTable<MemoryItemRecord>(this.db, cipher, SPECS.memoryItems);
    this.approvals = new SqliteTable<ApprovalRecordRow>(this.db, cipher, SPECS.approvals);
    this.batches = new SqliteTable<BatchRecord>(this.db, cipher, SPECS.batches);
    this.learningEvents = new SqliteTable<LearningEventRecord>(this.db, cipher, SPECS.learningEvents);
    this.metrics = new SqliteTable<MetricRecord>(this.db, cipher, SPECS.metrics);
  }

  /** Apply pending migrations in order, each in its own transaction. Idempotent. */
  private migrate(migrations: readonly Migration[]): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
    const current = this.schemaVersion();
    const known = new Set(migrations.map((m) => m.version));
    if (current > 0 && !known.has(current)) throw new Error(`Database schema version ${current} is newer than this JARVIS build supports.`);
    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (migration.version <= current) continue;
      this.db.exec('BEGIN');
      try {
        this.db.exec(migration.sql);
        this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, Date.now());
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  schemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
    return Number(row.v ?? 0);
  }

  transaction<R>(work: () => R): R {
    if (this.depth > 0) return work(); // nested: join the outer transaction
    this.db.exec('BEGIN IMMEDIATE');
    this.depth += 1;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  backup(destination: string): { path: string; bytes: number } {
    if (this.location === ':memory:') throw new Error('An in-memory database cannot be backed up to a file.');
    const target = resolve(destination);
    if (target === this.location) throw new Error('Backup destination must differ from the database file.');
    if (existsSync(target)) throw new Error('Backup destination already exists; choose a new file name.');
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      // VACUUM INTO writes a complete, consistent copy; sensitive columns remain encrypted.
      this.db.prepare('VACUUM INTO ?').run(temporary);
      renameWithRetry(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { path: target, bytes: statSync(target).size };
  }

  exportAll(): ExportBundle {
    return {
      format: 'jarvis-storage-export',
      version: 1,
      schemaVersion: this.schemaVersion(),
      exportedAt: new Date().toISOString(),
      memoryItems: this.memoryItems.list(),
      approvals: this.approvals.list(),
      batches: this.batches.list(),
      learningEvents: this.learningEvents.list(),
      metrics: this.metrics.list(),
    };
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}

export function removeDatabaseFiles(path: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true });
}

export function fileSize(path: string): number {
  return statSync(path).size;
}
