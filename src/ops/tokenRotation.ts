/**
 * Owner control token rotation (X-21): re-encrypts every local state file and every database mirror row with a new
 * token. Run it with JARVIS stopped.
 *
 * Safe to interrupt at any point and run again with the same two tokens:
 *  - before the first change a verified copy of everything encrypted is taken (still under the old token);
 *  - each file is replaced atomically and each SQLite database in one transaction, so an item is always completely under
 *    one of the two tokens; a resumed run tries the new token first and skips what is already done;
 *  - a marker next to the state records the unfinished run, and JARVIS refuses to start until it is finished, so no
 *    store is ever opened half-rotated.
 */
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContentCipher } from '../rag/cipher.js';
import { ColumnCipher } from '../storage/columnCipher.js';
import type { PersistenceConfig } from '../persistence/config.js';
import type { EncryptedCell } from '../persistence/encryptedCells.js';
import { MONGO_CIPHER_PURPOSE, MongoDocStore } from '../persistence/mongoStore.js';
import { MYSQL_CIPHER_PURPOSE, MySqlStore } from '../persistence/mysqlStore.js';
import { POSTGRES_CIPHER_PURPOSE, PostgresStore } from '../persistence/postgresStore.js';
import { fingerprint, markerPath, readMarker, writeDurably } from './rotationMarker.js';
import { inventoryState, openFile, sealFile, STATE_CODECS, type StateTarget } from './stateCodecs.js';

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const SQLITE_TABLES = ['memory_items', 'approvals', 'batches', 'learning_events', 'metrics'] as const;

export interface RotationOptions {
  statePath: string;
  oldToken: string;
  newToken: string;
  config: PersistenceConfig;
  env?: NodeJS.ProcessEnv;
  /** Where the pre-rotation copy goes (default: next to the state). */
  backupRoot?: string | undefined;
  /** Leave mirror rows that neither token can open (written under some earlier token) instead of refusing. */
  leaveUnreadableRows?: boolean | undefined;
  log?: (message: string) => void;
  /** Test seam: called before every change and every mirror check; throwing simulates an interruption there. */
  onStep?: (step: string) => void | Promise<void>;
}
export interface RotationResult { files: number; databaseRows: number; unreadableRows: number; backup: string }

interface Mirror {
  name: string;
  purpose: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  encryptedCells(): AsyncGenerator<EncryptedCell>;
  replaceCell(cell: EncryptedCell, value: string): Promise<void>;
  listFiles?(): Promise<string[]>;
  getFile?(name: string): Promise<Buffer | undefined>;
  putFile?(name: string, content: Buffer, mtimeMs: number): Promise<string>;
}

function mirrorsOf(config: PersistenceConfig, token: string): Mirror[] {
  const list: Mirror[] = [];
  const add = (name: string, purpose: string, store: Omit<Mirror, 'name' | 'purpose'>) => list.push(Object.assign(store, { name, purpose }));
  if (config.postgresUrl) add('postgres', POSTGRES_CIPHER_PURPOSE, new PostgresStore(config.postgresUrl, token));
  if (config.mysqlUrl) add('mysql', MYSQL_CIPHER_PURPOSE, new MySqlStore(config.mysqlUrl, token));
  if (config.mongoUri) add('mongo', MONGO_CIPHER_PURPOSE, new MongoDocStore(config.mongoUri, config.mongoDb, token));
  return list;
}

type Reencrypted = 'done' | 'unreadable' | { value: string };

function reencrypt(value: string, open: (token: 'old' | 'new') => string, seal: (plain: string) => string): Reencrypted {
  try { open('new'); return 'done'; } catch { /* not converted yet */ }
  try { return { value: seal(open('old')) }; } catch { return 'unreadable'; }
}

function columnPair(oldToken: string, newToken: string, purpose?: string): (value: string, aad: string) => Reencrypted {
  const ciphers = { old: new ColumnCipher(oldToken, purpose), new: new ColumnCipher(newToken, purpose) };
  return (value, aad) => reencrypt(value, (token) => ciphers[token].decrypt(value, aad), (plain) => ciphers.new.encrypt(plain, aad));
}

function convertFile(target: Pick<StateTarget, 'codec'>, content: Buffer, oldToken: string, newToken: string): 'done' | 'unreadable' | Buffer {
  const { codec } = target;
  if (codec.type === 'sqlite' || codec.type === 'rag') throw new Error('Not a whole-file format.');
  try { openFile(codec, content, newToken); return 'done'; } catch { /* not converted yet */ }
  let plain: Buffer;
  try { plain = openFile(codec, content, oldToken); } catch { return 'unreadable'; }
  return sealFile(codec, plain, newToken);
}

/** Converts one SQLite database in a single transaction. With `write` false it only counts. */
function convertDatabase(target: StateTarget, oldToken: string, newToken: string, write: boolean): { changed: number; unreadable: number } {
  const db = new DatabaseSync(target.path);
  let changed = 0;
  let unreadable = 0;
  try {
    db.exec(`PRAGMA busy_timeout = 3000; ${write ? 'PRAGMA secure_delete = ON; BEGIN IMMEDIATE' : 'BEGIN'}`);
    try {
      const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
      const pair = columnPair(oldToken, newToken);
      const rag = { old: new ContentCipher(oldToken), new: new ContentCipher(newToken) };
      const tables = target.codec.type === 'rag' ? [{ table: 'chunks', column: 'content' }] : SQLITE_TABLES.map((table) => ({ table, column: 'body' }));
      for (const { table, column } of tables) {
        if (!present.has(table)) continue;
        const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
        for (const { id } of db.prepare(`SELECT id FROM ${table}`).all() as Array<{ id: string }>) {
          const { value } = db.prepare(`SELECT ${column} AS value FROM ${table} WHERE id = ?`).get(id) as { value: string };
          const result = target.codec.type === 'rag'
            ? reencrypt(value, (token) => rag[token].decrypt(value), (plain) => rag.new.encrypt(plain))
            : pair(value, `${table}:body:${id}`);
          if (result === 'done') continue;
          if (result === 'unreadable') { unreadable += 1; continue; }
          changed += 1;
          if (write) update.run(result.value, id);
        }
      }
      if (write && unreadable) throw new Error(`${target.name} contains rows that neither token can open.`);
      db.exec(write ? 'COMMIT' : 'ROLLBACK');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    // The old ciphertext must not stay behind in free pages or the write-ahead log.
    if (write && changed) db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  } finally { db.close(); }
  return { changed, unreadable };
}

const isDatabase = (target: StateTarget) => target.codec.type === 'sqlite' || target.codec.type === 'rag';

/** Counts what a token can open. Used after a restore to prove the state is readable. Changes nothing. */
export function checkState(statePath: string, token: string, env: NodeJS.ProcessEnv = process.env): { readable: number; unreadable: string[]; unknown: string[]; plain: number } {
  const inventory = inventoryState(statePath, env);
  const unreadable: string[] = [];
  for (const target of inventory.targets) {
    try {
      if (isDatabase(target)) { if (convertDatabase(target, token, token, false).unreadable) unreadable.push(target.name); }
      else if (convertFile(target, readFileSync(target.path), token, token) !== 'done') unreadable.push(target.name);
    } catch { unreadable.push(target.name); }
  }
  return { readable: inventory.targets.length - unreadable.length, unreadable, unknown: inventory.unknown, plain: inventory.plain.length };
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Copies every token-protected file and every encrypted mirror row, then re-reads the copies. */
async function takeBackup(directory: string, targets: StateTarget[], mirrors: Mirror[], startedAt: string): Promise<void> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const files: Array<{ copy: string; original: string; bytes: number; sha256: string }> = [];
  for (const [index, target] of targets.entries()) {
    if (isDatabase(target)) { const db = new DatabaseSync(target.path); try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); } }
    const copy = `${String(index).padStart(3, '0')}-${target.name}`;
    copyFileSync(target.path, join(directory, copy));
    const digest = await sha256(target.path);
    if (await sha256(join(directory, copy)) !== digest) throw new Error(`The copy of ${target.name} does not match the original.`);
    files.push({ copy, original: target.path, bytes: statSync(target.path).size, sha256: digest });
  }
  for (const mirror of mirrors) {
    const copy = `mirror-${mirror.name}.jsonl`;
    const out = openSync(join(directory, copy), 'w', 0o600);
    try {
      for await (const cell of mirror.encryptedCells()) writeFileSync(out, JSON.stringify(cell) + '\n');
      for (const name of await mirror.listFiles?.() ?? []) writeFileSync(out, JSON.stringify({ stateFile: name, base64: (await mirror.getFile!(name))?.toString('base64') }) + '\n');
      fsyncSync(out);
    } finally { closeSync(out); }
    files.push({ copy, original: `database:${mirror.name}`, bytes: statSync(join(directory, copy)).size, sha256: await sha256(join(directory, copy)) });
  }
  writeDurably(join(directory, 'manifest.json'), JSON.stringify({ startedAt, note: 'Encrypted with the owner token that was replaced. Restore needs that token.', files }, null, 2));
}

export async function rotateOwnerToken(options: RotationOptions): Promise<RotationResult> {
  const { statePath, oldToken, newToken, config } = options;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);
  const step = options.onStep ?? (() => undefined);
  if (!TOKEN.test(oldToken) || !TOKEN.test(newToken)) throw new Error('Both owner tokens must be 32-256 URL-safe characters.');
  if (oldToken === newToken) throw new Error('The new owner token must differ from the current one.');
  if ((env.JARVIS_RAG_STORE ?? 'local').toLowerCase() !== 'local') {
    throw new Error('The knowledge base uses a remote vector store, which this tool cannot re-encrypt. Clear it, set JARVIS_RAG_STORE=local, rotate, then reindex.');
  }
  let marker = readMarker(statePath);
  if (marker && (marker.newToken !== fingerprint(newToken) || marker.oldToken !== fingerprint(oldToken))) {
    throw new Error('An unfinished rotation used a different pair of tokens. Finish it with those tokens first.');
  }

  // Check everything before changing anything.
  const inventory = inventoryState(statePath, env);
  if (inventory.unknown.length) throw new Error(`These files look encrypted but are not known to this tool: ${inventory.unknown.join(', ')}. Nothing was changed.`);
  if (!inventory.targets.length) throw new Error('No encrypted state was found at the configured path. Nothing was changed.');
  const bad: string[] = [];
  for (const target of inventory.targets) {
    const unreadable = isDatabase(target) ? convertDatabase(target, oldToken, newToken, false).unreadable > 0
      : convertFile(target, readFileSync(target.path), oldToken, newToken) === 'unreadable';
    if (unreadable) bad.push(target.name);
  }
  if (bad.length) throw new Error(`The current owner token cannot open: ${bad.join(', ')}. No further change was made.`);

  const mirrors = mirrorsOf(config, newToken);
  try {
    for (const mirror of mirrors) {
      try { await mirror.connect(); }
      catch { throw new Error(`The ${mirror.name} mirror is configured but not reachable. Start it, then run the rotation again; its rows would stay readable with the old token.`); }
    }
    const stateBase = basename(statePath);
    const blobCodec = (name: string) => (name.startsWith(stateBase) ? STATE_CODECS[name.slice(stateBase.length)] : undefined);
    let unreadableRows = 0;
    for (const mirror of mirrors) {
      const pair = columnPair(oldToken, newToken, mirror.purpose);
      for await (const cell of mirror.encryptedCells()) if (pair(cell.value, cell.aad) === 'unreadable') unreadableRows += 1;
      for (const name of await mirror.listFiles?.() ?? []) {
        const codec = blobCodec(name);
        if (codec && convertFile({ codec }, (await mirror.getFile!(name))!, oldToken, newToken) === 'unreadable') unreadableRows += 1;
      }
    }
    if (unreadableRows && !options.leaveUnreadableRows) {
      throw new Error(`${unreadableRows} mirror row(s) open with neither token (written under an earlier one). No further change was made. Repeat with --leave-unreadable-rows to leave them as they are.`);
    }

    if (!marker || marker.phase === 'backup') {
      if (marker) rmSync(marker.backup, { recursive: true, force: true }); // an incomplete copy; nothing was changed yet
      const startedAt = new Date().toISOString();
      const backup = join(resolve(options.backupRoot ?? dirname(resolve(statePath))), `before-token-rotation-${startedAt.replace(/[:.]/g, '-')}`);
      marker = { phase: 'backup', startedAt, oldToken: fingerprint(oldToken), newToken: fingerprint(newToken), backup };
      await step('marker');
      writeDurably(markerPath(statePath), JSON.stringify(marker));
      await step('backup');
      await takeBackup(backup, inventory.targets, mirrors, startedAt);
      log(`Copied ${inventory.targets.length} file(s) and ${mirrors.length} mirror(s) to ${backup}`);
      await step('begin');
      marker.phase = 'rotating';
      writeDurably(markerPath(statePath), JSON.stringify(marker));
    } else log(`Resuming the rotation started ${marker.startedAt}`);

    let files = 0;
    for (const target of inventory.targets) {
      await step(`file:${target.name}`);
      if (isDatabase(target)) { if (convertDatabase(target, oldToken, newToken, true).changed) files += 1; continue; }
      const converted = convertFile(target, readFileSync(target.path), oldToken, newToken);
      if (converted === 'done') continue;
      if (converted === 'unreadable') throw new Error(`${target.name} changed during the rotation. Is JARVIS still running?`);
      writeDurably(target.path, converted);
      files += 1;
    }
    let databaseRows = 0;
    for (const mirror of mirrors) {
      const pair = columnPair(oldToken, newToken, mirror.purpose);
      for await (const cell of mirror.encryptedCells()) {
        const converted = pair(cell.value, cell.aad);
        if (typeof converted === 'string') continue;
        await step(`row:${mirror.name}`);
        await mirror.replaceCell(cell, converted.value);
        databaseRows += 1;
      }
      for (const name of await mirror.listFiles?.() ?? []) {
        const codec = blobCodec(name);
        const converted = codec ? convertFile({ codec }, (await mirror.getFile!(name))!, oldToken, newToken) : 'done';
        if (typeof converted === 'string') continue;
        await step(`blob:${mirror.name}`);
        await mirror.putFile!(name, converted, Date.now());
        databaseRows += 1;
      }
    }

    // Prove the result with the new token alone before the setting is switched.
    const check = checkState(statePath, newToken, env);
    if (check.unreadable.length) throw new Error(`Verification failed for: ${check.unreadable.join(', ')}. Run the rotation again; the copy is in ${marker.backup}.`);
    let leftBehind = 0;
    for (const mirror of mirrors) {
      await step(`verify:${mirror.name}`);
      const cipher = new ColumnCipher(newToken, mirror.purpose);
      for await (const cell of mirror.encryptedCells()) { try { cipher.decrypt(cell.value, cell.aad); } catch { leftBehind += 1; } }
      for (const name of await mirror.listFiles?.() ?? []) {
        const codec = blobCodec(name);
        if (codec && convertFile({ codec }, (await mirror.getFile!(name))!, newToken, newToken) !== 'done') leftBehind += 1;
      }
    }
    // Rows the owner chose to leave (--leave-unreadable-rows) are the only ones that may stay closed.
    if (leftBehind > unreadableRows) throw new Error(`Verification failed: ${leftBehind - unreadableRows} mirror row(s) do not open with the new token. Is JARVIS still running? Stop it and run the rotation again; the copy is in ${marker.backup}.`);
    await step('switch');
    marker.phase = 'switch';
    writeDurably(markerPath(statePath), JSON.stringify(marker));
    return { files, databaseRows, unreadableRows, backup: marker.backup };
  } finally {
    await Promise.all(mirrors.map((mirror) => mirror.close().catch(() => undefined)));
  }
}
