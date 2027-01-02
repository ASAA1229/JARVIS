/**
 * Storage repository interface (E3:D4.26).
 *
 * A small, backend-neutral contract for JARVIS's structured local data: memory items, approvals,
 * batches, learning events and metrics. The default backend is node:sqlite (sqliteRepository.ts);
 * PostgreSQL / MySQL / SQL Server are declared in externalBackends.ts and refuse to open until the
 * owner approves a driver dependency.
 */

import type { DeletionLedger } from './deletionLedger.js';

export type Scalar = string | number | null;

export interface ListOptions {
  /** Equality filters on indexed fields only. `null` matches NULL. */
  where?: Record<string, Scalar>;
  /** Indexed field to order by (default: createdAt). */
  orderBy?: string;
  desc?: boolean;
  limit?: number;
  offset?: number;
}

export interface RecordTable<T extends { id: string }> {
  put(record: T): T;
  get(id: string): T | undefined;
  delete(id: string): boolean;
  list(options?: ListOptions): T[];
  count(where?: Record<string, Scalar>): number;
  deleteWhere(where: Record<string, Scalar>): number;
}

export type MemoryLayerName = 'short_term' | 'long_term' | 'preference' | 'project' | 'organizational';
export type MemoryItemStatus = 'pending' | 'approved' | 'rejected' | 'forgotten';

export interface MemoryItemRecord {
  id: string;
  layer: MemoryLayerName;
  /** Sensitive: encrypted at rest. */
  content: string;
  project?: string | undefined;
  /** Provenance such as `episode:<id>` or `layer-api`. */
  source?: string | undefined;
  status: MemoryItemStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number | undefined;
  decidedAt?: number | undefined;
  /** Free-form, encrypted (for example the mirrored long-term memory id). */
  meta?: Record<string, unknown> | undefined;
}

export interface ApprovalRecordRow {
  id: string;
  queue: string;
  itemId: string;
  status: 'pending' | 'approved' | 'rejected' | 'undone';
  batchId?: string | undefined;
  summary?: string | undefined;
  createdAt: number;
}

export type BatchAction = 'approve' | 'reject';
export type BatchStatus = 'applied' | 'undone';

export interface BatchItemResult {
  id: string;
  ok: boolean;
  error?: string | undefined;
  /** True once this item has been rolled back. */
  undone?: boolean | undefined;
  /** Opaque data the queue needs to undo this item. Encrypted at rest. */
  undo?: unknown;
}

export interface BatchRecord {
  id: string;
  queue: string;
  queueKind: 'learning' | 'task';
  action: BatchAction;
  status: BatchStatus;
  actor: string;
  createdAt: number;
  /** Undo allowed until this time (learning batches only). */
  expiresAt: number;
  undoneAt?: number | undefined;
  filter: Record<string, unknown>;
  requested: number;
  excluded: number;
  /** False for executed tasks: they cannot be universally rolled back. */
  reversible: boolean;
  items: BatchItemResult[];
}

export interface LearningEventRecord {
  id: string;
  kind: 'positive_interaction' | 'accepted_correction' | 'used_term' | 'verified_fact';
  /** Sensitive: encrypted at rest. */
  text: string;
  project?: string | undefined;
  ref?: string | undefined;
  /** 0 = waiting to be considered, 1 = considered by the learning loop. */
  processed: 0 | 1;
  candidateId?: string | undefined;
  createdAt: number;
}

export interface MetricRecord {
  id: string;
  name: string;
  value: number;
  tags?: Record<string, string> | undefined;
  createdAt: number;
}

export interface ExportBundle {
  format: 'jarvis-storage-export';
  version: 1;
  schemaVersion: number;
  exportedAt: string;
  memoryItems: MemoryItemRecord[];
  approvals: ApprovalRecordRow[];
  batches: BatchRecord[];
  learningEvents: LearningEventRecord[];
  metrics: MetricRecord[];
}

export interface StorageRepository {
  readonly backend: 'sqlite' | 'postgres' | 'mysql' | 'sqlserver';
  readonly location: string;
  readonly memoryItems: RecordTable<MemoryItemRecord>;
  readonly approvals: RecordTable<ApprovalRecordRow>;
  readonly batches: RecordTable<BatchRecord>;
  readonly learningEvents: RecordTable<LearningEventRecord>;
  readonly metrics: RecordTable<MetricRecord>;
  /** Deletions the database mirrors still have to apply. */
  readonly deletions: DeletionLedger;
  schemaVersion(): number;
  transaction<R>(work: () => R): R;
  /** Consistent copy of the database file. Sensitive columns stay encrypted in the copy. */
  backup(destination: string): { path: string; bytes: number };
  /** Decrypted logical export. Contains personal data: the caller must protect it. */
  exportAll(): ExportBundle;
  close(): void;
}

export type StorageBackendName = StorageRepository['backend'];
