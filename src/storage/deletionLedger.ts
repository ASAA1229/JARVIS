/**
 * Durable deletion records (MEM-07).
 *
 * A database mirror only learns about a deletion from an explicit record of it: "this id is missing locally" is never
 * treated as a deletion, so a lost or empty local file cannot wipe the mirrors. A record holds an id and a time, never
 * content. It is written together with the deletion itself (same encrypted file, or same SQLite transaction), so it
 * survives a crash or a long database outage, and every mirror acknowledges it separately.
 */
export type MirroredKind = 'studio_conversations' | 'episodes' | 'approvals' | 'memory_items' | 'learning_events' | 'batches';
export type MirrorStoreName = 'postgres' | 'mysql' | 'mongo';

export interface Tombstone { kind: MirroredKind; id: string; deletedAt: number }

export interface DeletionLedger {
  /** Deletions the named mirror has not confirmed yet. */
  pending(store: MirrorStoreName): Tombstone[];
  /** Record that the mirror no longer holds these ids. */
  acknowledge(store: MirrorStoreName, tombstones: readonly Tombstone[]): void;
  /** Forget records older than `before` that every named mirror confirmed. */
  prune(stores: readonly MirrorStoreName[], before: number): void;
}

/** id -> when it was deleted and which mirrors confirmed it. Stored inside the owning store's encrypted file. */
export type DeletionMap = Record<string, { at: number; done?: MirrorStoreName[] }>;

/** Accepts only well-formed entries; anything else in the file is ignored. */
export function readDeletionMap(value: unknown): DeletionMap {
  const out: DeletionMap = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, entry] of Object.entries(value as Record<string, { at?: unknown; done?: unknown } | null>)) {
    if (!entry || typeof entry.at !== 'number') continue;
    const done = Array.isArray(entry.done) ? entry.done.filter((x): x is MirrorStoreName => x === 'postgres' || x === 'mysql' || x === 'mongo') : [];
    out[id] = { at: entry.at, ...(done.length ? { done } : {}) };
  }
  return out;
}

/** Ledger over a DeletionMap that lives in an encrypted JSON store. `save` persists the owning file. */
export function jsonDeletionLedger(kind: MirroredKind, deletions: () => DeletionMap, save: () => void): DeletionLedger {
  return {
    pending: (store) => Object.entries(deletions()).filter(([, entry]) => !entry.done?.includes(store)).map(([id, entry]) => ({ kind, id, deletedAt: entry.at })),
    acknowledge: (store, tombstones) => {
      let changed = false;
      for (const { id, deletedAt } of tombstones) {
        const entry = deletions()[id];
        // Deleted again since the mirror was asked: that newer deletion still has to be confirmed.
        if (!entry || entry.at !== deletedAt || entry.done?.includes(store)) continue;
        entry.done = [...(entry.done ?? []), store];
        changed = true;
      }
      if (changed) save();
    },
    prune: (stores, before) => {
      let changed = false;
      for (const [id, entry] of Object.entries(deletions())) {
        if (entry.at < before && stores.every((store) => entry.done?.includes(store))) { delete deletions()[id]; changed = true; }
      }
      if (changed) save();
    },
  };
}
