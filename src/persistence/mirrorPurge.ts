/**
 * Orphan purge (MEM-07): rows the mirrors still hold for items that no longer exist locally, left from before deletions
 * were mirrored. Nothing here runs on its own. A plan is read-only; removal needs the confirmation code of that exact
 * plan, and every removed row is first written (still encrypted) to a local archive.
 *
 * "Missing locally" can also mean the local copy was lost, and then the mirror is the only copy. So a kind is blocked
 * when its local store is missing, unreadable or empty, or when the state folder was restored and the owner has not
 * confirmed the result; and, unless explicitly allowed, when more rows would go than exist locally.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import { ColumnCipher } from '../storage/columnCipher.js';
import type { MirroredKind, MirrorStoreName } from '../storage/deletionLedger.js';
import type { PersistenceConfig } from './config.js';
import { encryptedColumn, RELATIONAL_TABLES, type RelationalKind } from './encryptedCells.js';
import { MONGO_CIPHER_PURPOSE, MONGO_COLLECTIONS, MongoDocStore, type MongoCollectionName } from './mongoStore.js';
import { MYSQL_CIPHER_PURPOSE, MySqlStore } from './mysqlStore.js';
import { POSTGRES_CIPHER_PURPOSE, PostgresStore } from './postgresStore.js';
import { readHolds } from './mirrorHold.js';
import { readRestoreMarker } from './restoreMarker.js';

export interface PurgeOptions {
  config: PersistenceConfig;
  ownerControlToken: string;
  statePath: string;
  /** Overrides (JARVIS_EPISODES_PATH, JARVIS_DB_PATH); default: next to the state file. */
  episodesPath?: string | undefined;
  dbPath?: string | undefined;
  /** Allow a kind where more rows would be removed than exist locally. */
  allowMajority?: boolean | undefined;
  only?: MirroredKind | undefined;
}

export interface PurgeEntry { store: MirrorStoreName; kind: MirroredKind; local: number; mirrored: number; orphans: string[]; blocked?: string }
export interface PurgePlan { entries: PurgeEntry[]; removable: number; confirmation: string }

type LocalIds = { ids: Set<string> } | { problem: string };

/** Opens the local store read-only and proves every record decrypts, so a damaged file never looks like deletions. */
function localIds(kind: MirroredKind, options: PurgeOptions): LocalIds {
  const { statePath, ownerControlToken: token } = options;
  const path = kind === 'studio_conversations' ? `${statePath}.studio`
    : kind === 'episodes' ? options.episodesPath ?? `${statePath}.episodes`
    : options.dbPath ?? `${statePath}.sqlite`;
  if (!existsSync(path)) return { problem: 'the local store is missing' };
  let ids: string[];
  try {
    if (kind === 'studio_conversations') {
      const state = new EncryptedJsonFile<{ conversations: Record<string, unknown> }>(path, token, 'jarvis-studio-v1').read()!;
      ids = Object.keys(state.conversations);
    } else if (kind === 'episodes') {
      const state = new EncryptedJsonFile<{ episodes: Array<{ id: string }> }>(path, token, 'JARVIS-LEARNING-EPISODES-V1').read()!;
      ids = state.episodes.map((episode) => episode.id);
    } else {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const cipher = new ColumnCipher(token);
        ids = (db.prepare(`SELECT id, body FROM ${kind}`).all() as Array<{ id: string; body: string }>).map((row) => { cipher.decrypt(row.body, `${kind}:body:${row.id}`); return row.id; });
      } finally { db.close(); }
    }
  } catch { return { problem: 'the local store cannot be read with the owner token' }; }
  return ids.length ? { ids: new Set(ids) } : { problem: 'the local store is empty' };
}

interface OpenMirror {
  name: MirrorStoreName;
  kinds: readonly MirroredKind[];
  ids(kind: MirroredKind): Promise<string[]>;
  raw(kind: MirroredKind, ids: string[]): Promise<Array<{ table: string; row: Record<string, unknown> }>>;
  remove(kind: MirroredKind, ids: string[]): Promise<number>;
  close(): Promise<void>;
}

async function openMirrors({ config, ownerControlToken: token }: PurgeOptions): Promise<OpenMirror[]> {
  const mirrors: OpenMirror[] = [];
  const relational = async (name: 'postgres' | 'mysql', store: PostgresStore | MySqlStore) => {
    mirrors.push({
      name, kinds: Object.keys(RELATIONAL_TABLES) as RelationalKind[], close: () => store.close(),
      ids: (kind) => store.rowIds(kind as RelationalKind), raw: (kind, ids) => store.rawRows(kind as RelationalKind, ids), remove: (kind, ids) => store.deleteRows(kind as RelationalKind, ids),
    });
    await store.connect();
  };
  try {
    if (config.postgresUrl) await relational('postgres', new PostgresStore(config.postgresUrl, token));
    if (config.mysqlUrl) await relational('mysql', new MySqlStore(config.mysqlUrl, token));
    if (config.mongoUri) {
      const store = new MongoDocStore(config.mongoUri, config.mongoDb, token);
      mirrors.push({
        name: 'mongo', kinds: MONGO_COLLECTIONS, close: () => store.close(),
        ids: async (kind) => [...(await store.stamps(kind as MongoCollectionName)).keys()],
        raw: async (kind, ids) => (await store.rawRows(kind as MongoCollectionName, ids)).map((row) => ({ table: kind, row })),
        remove: (kind, ids) => store.deleteRows(kind as MongoCollectionName, ids),
      });
      await store.connect();
    }
  } catch (error) {
    await Promise.all(mirrors.map((mirror) => mirror.close().catch(() => undefined)));
    throw error;
  }
  return mirrors;
}

async function buildPlan(options: PurgeOptions, mirrors: OpenMirror[]): Promise<PurgePlan> {
  const restored = readRestoreMarker(dirname(resolve(options.statePath)));
  const unchecked = Object.keys(readHolds(dirname(resolve(options.statePath)))).length > 0;
  const entries: PurgeEntry[] = [];
  for (const mirror of mirrors) {
    for (const kind of mirror.kinds) {
      if (options.only && kind !== options.only) continue;
      // Mirror first, local second: an item created in between is then never mistaken for an orphan.
      const mirrored = await mirror.ids(kind);
      const local = localIds(kind, options);
      const known = 'ids' in local ? local.ids : new Set<string>();
      const orphans = mirrored.filter((id) => !known.has(id)).sort();
      let blocked: string | undefined;
      if (orphans.length) {
        if ('problem' in local) blocked = local.problem;
        else if (restored) blocked = `the state folder was restored (${restored.at}) and the result is not confirmed yet`;
        else if (unchecked) blocked = 'JARVIS last started without a database and has not compared the files with it yet';
        else if (orphans.length > known.size && !options.allowMajority) blocked = 'more rows would be removed than exist locally';
      }
      entries.push({ store: mirror.name, kind, local: known.size, mirrored: mirrored.length, orphans, ...(blocked ? { blocked } : {}) });
    }
  }
  const removable = entries.filter((entry) => !entry.blocked).flatMap((entry) => entry.orphans.map((id) => `${entry.store}|${entry.kind}|${id}`));
  return { entries, removable: removable.length, confirmation: createHash('sha256').update(removable.join('\n')).digest('hex').slice(0, 12) };
}

/** Read-only: what a purge would remove, and what it refuses to touch. */
export async function planPurge(options: PurgeOptions): Promise<PurgePlan> {
  const mirrors = await openMirrors(options);
  try { return await buildPlan(options, mirrors); }
  finally { await Promise.all(mirrors.map((mirror) => mirror.close().catch(() => undefined))); }
}

/** Removes exactly the planned rows. Refuses when the confirmation is not the code of the current plan. */
export async function applyPurge(options: PurgeOptions, confirmation: string, archiveDirectory: string): Promise<{ removed: number; archive?: string }> {
  const mirrors = await openMirrors(options);
  try {
    const plan = await buildPlan(options, mirrors);
    if (!plan.removable) return { removed: 0 };
    if (confirmation !== plan.confirmation) throw new Error('The confirmation code does not match what would be removed now. Run the dry run again and review it.');
    const work = plan.entries.filter((entry) => !entry.blocked && entry.orphans.length).map((entry) => ({ entry, mirror: mirrors.find((mirror) => mirror.name === entry.store)! }));
    const lines: string[] = [];
    for (const { entry, mirror } of work) {
      for (const { table, row } of await mirror.raw(entry.kind, entry.orphans)) lines.push(JSON.stringify({ store: entry.store, table, row }));
    }
    mkdirSync(archiveDirectory, { recursive: true });
    const archive = join(archiveDirectory, `mirror-orphans-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    writeFileSync(archive, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    let removed = 0;
    for (const { entry, mirror } of work) removed += await mirror.remove(entry.kind, entry.orphans);
    return { removed, archive };
  } finally { await Promise.all(mirrors.map((mirror) => mirror.close().catch(() => undefined))); }
}

function rowText(ciphers: Record<MirrorStoreName, ColumnCipher>, store: MirrorStoreName, table: string, row: Record<string, unknown>): { id: string; text: string } {
  if (store === 'mongo') {
    const id = String(row['_id']);
    return { id, text: ciphers.mongo.decrypt(String(row['payload']), `${table}.${id}`) };
  }
  const id = String(row['id']);
  const { column, label } = encryptedColumn(table);
  return { id, text: row[column] ? ciphers[store].decrypt(String(row[column]), `${label}.${id}`) : '' };
}

const mirrorCiphers = (token: string): Record<MirrorStoreName, ColumnCipher> => ({
  postgres: new ColumnCipher(token, POSTGRES_CIPHER_PURPOSE), mysql: new ColumnCipher(token, MYSQL_CIPHER_PURPOSE), mongo: new ColumnCipher(token, MONGO_CIPHER_PURPOSE),
});

export interface ReadableRow { store: MirrorStoreName; table: string; id: string; text: string }

/** Decrypted text of the orphans, so the owner can decide whether the mirror holds the only copy of something wanted. */
export async function readOrphans(options: PurgeOptions, plan: PurgePlan): Promise<ReadableRow[]> {
  const mirrors = await openMirrors(options);
  const ciphers = mirrorCiphers(options.ownerControlToken);
  try {
    const out: ReadableRow[] = [];
    for (const entry of plan.entries) {
      if (!entry.orphans.length) continue;
      const rows = await mirrors.find((mirror) => mirror.name === entry.store)!.raw(entry.kind, entry.orphans);
      for (const { table, row } of rows) {
        try { out.push({ store: entry.store, table, ...rowText(ciphers, entry.store, table, row) }); }
        catch { out.push({ store: entry.store, table, id: String(row['_id'] ?? row['id']), text: '(cannot be decrypted with the current owner token)' }); }
      }
    }
    return out;
  } finally { await Promise.all(mirrors.map((mirror) => mirror.close().catch(() => undefined))); }
}

/** Reads a purge archive back with the owner token that was active when it was written. */
export function readPurgeArchive(file: string, ownerControlToken: string): ReadableRow[] {
  const ciphers = mirrorCiphers(ownerControlToken);
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    const { store, table, row } = JSON.parse(line) as { store: MirrorStoreName; table: string; row: Record<string, unknown> };
    return { store, table, ...rowText(ciphers, store, table, row) };
  });
}
