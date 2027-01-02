/** MEM-07: deletions reach the database mirrors, and nothing but an explicit deletion or a confirmed purge removes rows. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EpisodeStore } from '../src/learning/episodeStore.js';
import { MemoryLayers } from '../src/memory/layers/memoryLayers.js';
import { PersistenceMirror, restoreMissingStateFiles } from '../src/persistence/mirror.js';
import { clearHolds, heldNames, holdUploads, readHolds } from '../src/persistence/mirrorHold.js';
import { applyPurge, planPurge, readOrphans, readPurgeArchive, type PurgeOptions } from '../src/persistence/mirrorPurge.js';
import { clearRestoreMarker, readRestoreMarker } from '../src/persistence/restoreMarker.js';
import type { PersistenceConfig } from '../src/persistence/config.js';
import { scrubDeletedText } from '../src/storage/deletedText.js';
import { MIGRATIONS } from '../src/storage/migrations.js';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';
import { JarvisServer } from '../src/server/server.js';
import type { ApprovalRuntime } from '../src/approvals/runtime.js';
import { StudioStore } from '../src/studio/studioStore.js';
import { freePort } from './helpers/freePort.js';
import { needs, openTestDatabases } from './helpers/testDatabases.js';

const TOKEN = 'mirror-deletion-test-token-0123456789abcdef';
const dirs: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'jarvis-mirror-delete-')); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const episode = (prompt: string) => ({ schemaVersion: 1, source: 'vscode', prompt, startedAt: new Date(1000).toISOString(), assistantGenerated: false, steps: [] });

/** The three real local stores of an install, opened from disk like the server does. */
function openStores(dir: string) {
  const statePath = join(dir, 'devices.json');
  const studio = new StudioStore(`${statePath}.studio`, TOKEN);
  const episodes = new EpisodeStore(`${statePath}.episodes`, TOKEN);
  const repo = new SqliteRepository({ path: `${statePath}.sqlite`, ownerControlToken: TOKEN });
  return { statePath, studio, episodes, repo, layers: new MemoryLayers(repo, undefined) };
}
type Stores = ReturnType<typeof openStores>;

function mirrorFor(stores: Stores, config: PersistenceConfig): PersistenceMirror {
  return new PersistenceMirror({
    config, ownerControlToken: TOKEN, statePath: stores.statePath, auditPath: `${stores.statePath}-audit.log`,
    sources: {
      studioConversations: () => stores.studio.all(), episodes: () => stores.episodes.list(), repositoryExport: () => stores.repo.exportAll(),
      deletions: () => [stores.studio.deletions, stores.episodes.deletions, stores.repo.deletions],
    },
  });
}

async function syncOnce(stores: Stores, config: PersistenceConfig) {
  const mirror = mirrorFor(stores, config);
  const status = await mirror.syncOnce();
  await mirror.stop();
  return status;
}

function seed(stores: Stores) {
  const keep = stores.studio.create('Kept chat');
  const drop = stores.studio.create('Deleted chat');
  stores.studio.appendMessage(keep.id, { role: 'user', content: 'kept message' });
  stores.studio.appendMessage(drop.id, { role: 'user', content: 'deleted message' });
  const keptItem = stores.layers.remember('project', { content: 'kept memory text' });
  const droppedItem = stores.layers.remember('project', { content: 'deleted memory text' });
  const { stored } = stores.episodes.ingest(episode('deleted episode prompt'), 'key-1');
  return { keep: keep.id, drop: drop.id, keptItem: keptItem.id, droppedItem: droppedItem.id, episode: stored.id };
}

test('structured store: every delete path leaves a durable record, a recreated item clears it, each mirror confirms on its own', () => {
  const dir = scratch();
  const path = join(dir, 'x.sqlite');
  const item = (id: string) => ({ id, layer: 'project' as const, content: 'secret text', status: 'approved' as const, createdAt: 1, updatedAt: 1 });
  let repo = new SqliteRepository({ path, ownerControlToken: TOKEN });
  assert.equal(repo.schemaVersion(), MIGRATIONS.length, 'an older build must still be able to open the file after a rollback');
  for (const id of ['a', 'b', 'c']) repo.memoryItems.put(item(id));
  repo.memoryItems.put({ ...item('a'), updatedAt: 2 });
  assert.deepEqual(repo.deletions.pending('mongo'), [], 'an update is not a deletion');
  repo.memoryItems.delete('a');
  repo.memoryItems.deleteWhere({ status: 'approved' });
  assert.throws(() => repo.transaction(() => { repo.memoryItems.put(item('d')); repo.memoryItems.delete('d'); throw new Error('rolled back'); }));
  repo.close();

  repo = new SqliteRepository({ path, ownerControlToken: TOKEN });
  const pending = repo.deletions.pending('mongo');
  assert.deepEqual(pending.map((x) => x.id).sort(), ['a', 'b', 'c']);
  assert.ok(Math.abs(pending[0]!.deletedAt - Date.now()) < 60_000);
  repo.memoryItems.put(item('b'));
  assert.deepEqual(repo.deletions.pending('mongo').map((x) => x.id).sort(), ['a', 'c']);
  repo.deletions.acknowledge('mongo', repo.deletions.pending('mongo'));
  assert.deepEqual(repo.deletions.pending('mongo'), []);
  assert.equal(repo.deletions.pending('postgres').length, 2, 'the other mirror still has to confirm');
  repo.deletions.prune(['mongo', 'postgres'], Date.now() + 1000);
  assert.equal(repo.deletions.pending('postgres').length, 2, 'unconfirmed records are never dropped');
  repo.deletions.prune(['mongo'], Date.now() + 1000);
  assert.equal(repo.deletions.pending('postgres').length, 0);
  repo.close();
});

test('chat and episode stores keep deletion records across a restart, without content', () => {
  const dir = scratch();
  const first = openStores(dir);
  const ids = seed(first);
  first.studio.delete(ids.drop);
  first.episodes.deleteAll();
  first.repo.close();
  const again = openStores(dir);
  assert.deepEqual(again.studio.deletions.pending('postgres').map((x) => [x.kind, x.id]), [['studio_conversations', ids.drop]]);
  assert.deepEqual(again.episodes.deletions.pending('mongo').map((x) => x.id), [ids.episode]);
  assert.ok(!JSON.stringify(again.studio.deletions.pending('postgres')).includes('Deleted chat'));
  // The same episode sent again has the same id: it is live data now, not a pending deletion.
  again.episodes.ingest(episode('deleted episode prompt'), 'key-1');
  assert.deepEqual(again.episodes.deletions.pending('mongo'), []);
  again.repo.close();
});

test('deleting a memory also clears its text from approval history, undo data and learning events', () => {
  const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
  const text = 'the deleted memory text '.repeat(8).trim();
  repo.approvals.put({ id: 'by-title', queue: 'q', itemId: 'candidate', status: 'approved', summary: `${text.slice(0, 120)}...`, createdAt: 1 });
  repo.approvals.put({ id: 'by-id', queue: 'q', itemId: 'item', status: 'approved', summary: 'edited title', createdAt: 1 });
  repo.approvals.put({ id: 'other', queue: 'q', itemId: 'other', status: 'approved', summary: 'unrelated', createdAt: 1 });
  repo.batches.put({ id: 'batch', queue: 'q', queueKind: 'learning', action: 'reject', status: 'applied', actor: 'd', createdAt: 1, expiresAt: 2, filter: {}, requested: 2, excluded: 0, reversible: true,
    items: [{ id: 'candidate', ok: true, undo: { content: text } }, { id: 'other', ok: true, undo: { content: 'unrelated' } }] });
  repo.learningEvents.put({ id: 'event', kind: 'verified_fact', text, processed: 1, createdAt: 1 });
  scrubDeletedText(repo, { itemIds: ['item'], text });
  const left = JSON.stringify(repo.exportAll());
  assert.ok(!left.includes('the deleted memory text') && !left.includes('edited title'));
  assert.equal(repo.approvals.get('other')?.summary, 'unrelated');
  assert.deepEqual(repo.batches.get('batch')?.items[1]?.undo, { content: 'unrelated' });
  assert.equal(repo.approvals.count(), 3, 'the decisions stay');
  repo.close();
});

test('purge guards need no database: a restored folder is marked until the owner confirms it', () => {
  const dir = scratch();
  assert.equal(readRestoreMarker(dir), undefined);
  writeFileSync(join(dir, 'jarvis-restored.json'), 'not json');
  assert.ok(readRestoreMarker(dir), 'a damaged marker still blocks');
  clearRestoreMarker(dir);
  assert.equal(readRestoreMarker(dir), undefined);
});

test('a skipped restore holds back exactly the files whose mirror copy was never compared', () => {
  const dir = scratch();
  const map = (entries: Record<string, string>) => new Map(Object.entries(entries));
  assert.equal(heldNames(dir, 'postgres', map({ a: '1' }), map({ a: '2' })).size, 0, 'no record, nothing held');
  holdUploads(dir, 'postgres', ['kept', 'lost-later']);
  assert.deepEqual([...heldNames(dir, 'mysql', map({ new: '1' }), map({ new: '2' }))], [], 'each mirror on its own');
  const mirrored = map({ kept: '1', new: '1', same: '1', absent: '1' });
  assert.deepEqual([...heldNames(dir, 'postgres', mirrored, map({ kept: '2', new: '2', same: '1', unknown: '1' }))].sort(), ['absent', 'new']);
  assert.deepEqual([...heldNames(dir, 'postgres', mirrored, map({ kept: '2', new: '2', same: '5', unknown: '5' }))].sort(), ['absent', 'new'], 'compared once is enough');
  // Another start without the database: a file that got lost in between is not trusted any more.
  holdUploads(dir, 'postgres', ['kept', 'new', 'same']);
  assert.deepEqual([...heldNames(dir, 'postgres', map({ kept: '1', 'lost-later': '1', new: '1' }), map({ kept: '2', 'lost-later': '2', new: '2' }))].sort(), ['lost-later', 'new']);
  assert.deepEqual([...heldNames(dir, 'postgres', map({ kept: '1', new: '2' }), map({ kept: '2', new: '2' }))], []);
  assert.deepEqual(readHolds(dir), {}, 'the record goes away when nothing is held');
  writeFileSync(join(dir, 'jarvis-mirror-hold.json'), 'not json');
  assert.deepEqual([...heldNames(dir, 'mysql', map({ a: '1' }), map({ a: '2' }))], ['a'], 'a damaged record trusts nothing');
  clearHolds(dir);
  assert.deepEqual(readHolds(dir), {});
});

test('server wiring: all three ledgers reach the mirror, and deleting a personal memory removes the item it was approved from', async () => {
  const previous = process.env.JARVIS_OWNER_CONTROL_TOKEN;
  process.env.JARVIS_OWNER_CONTROL_TOKEN = TOKEN;
  const dir = scratch();
  const server = new JarvisServer(await freePort(), join(dir, 'audit.log'), join(dir, 'devices.json'));
  try {
    const service = server.getService();
    service.onMemoryDeleted!('unknown', 'text');
    assert.equal(existsSync(join(dir, 'devices.json.sqlite')), false, 'a deletion does not create the structured store');
    const sources = server.getPersistenceSources();
    assert.equal(sources.deletions!().length, 3);
    const { layers } = (server as unknown as { getApprovalRuntime(): ApprovalRuntime }).getApprovalRuntime();
    const item = layers.remember('long_term', { content: 'The spare key is under the blue pot' });
    const memoryId = String(layers.approve(item.id, 'owner').meta!['personalMemoryId']);
    const content = service.personalMemory!.get(memoryId)!.content;
    service.personalMemory!.delete(memoryId);
    service.onMemoryDeleted!(memoryId, content);
    assert.ok(!JSON.stringify(sources.repositoryExport!()).includes('blue pot'));
    assert.ok(sources.deletions!().some((ledger) => ledger.pending('mongo').some((x) => x.id === item.id)));
  } finally {
    await server.stop().catch(() => undefined);
    if (previous === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN; else process.env.JARVIS_OWNER_CONTROL_TOKEN = previous;
  }
});

for (const sql of ['postgres', 'mysql'] as const) {
  const skip = needs(sql, 'mongo');

  test(`${sql} + MongoDB: deleted chats, memories and episodes leave both mirrors on the next sync`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const stores = openStores(scratch());
      const ids = seed(stores);
      const first = await syncOnce(stores, db.config);
      assert.equal(first.lastError, undefined);
      assert.equal((await db.relational.listConversations()).length, 2);
      assert.equal((await db.relational.listCaptures())[0]?.prompt, 'deleted episode prompt');
      assert.equal(await db.mongo.count('memory_items'), 2);

      stores.studio.delete(ids.drop);
      stores.layers.forget(ids.droppedItem);
      stores.episodes.deleteAll();
      const status = await syncOnce(stores, db.config);
      assert.equal(status.synced.deletions, 4, 'chat, capture, episode document and memory document');
      assert.deepEqual((await db.relational.listConversations()).map((x) => x.id), [ids.keep]);
      assert.deepEqual(await db.relational.listMessages(ids.drop), []);
      assert.equal((await db.relational.listMessages(ids.keep))[0]?.content, 'kept message');
      assert.deepEqual(await db.relational.listCaptures(), []);
      assert.deepEqual((await db.mongo.list('memory_items')).map((x) => x.id), [ids.keptItem]);
      assert.equal(await db.mongo.count('episodes'), 0);
      assert.equal(stores.studio.deletions.pending(sql).length + stores.repo.deletions.pending('mongo').length + stores.episodes.deletions.pending(sql).length, 0);

      // The mirrored copy of the chat file no longer holds the chat either.
      const copy = join(scratch(), 'copy.studio');
      writeFileSync(copy, (await db.relational.getFile('devices.json.studio'))!);
      assert.equal(new StudioStore(copy, TOKEN).get(ids.drop), undefined);
      stores.repo.close();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: a deletion made while the databases are down is applied after a restart`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const dir = scratch();
      let stores = openStores(dir);
      const ids = seed(stores);
      await syncOnce(stores, db.config);

      const dead = await freePort();
      const offline: PersistenceConfig = { ...db.config, mongoUri: `mongodb://127.0.0.1:${dead}/` };
      if (sql === 'postgres') offline.postgresUrl = `postgresql://x:x@127.0.0.1:${dead}/jarvis_test_down`; else offline.mysqlUrl = `mysql://x:x@127.0.0.1:${dead}/jarvis_test_down`;
      stores.studio.delete(ids.drop);
      stores.layers.forget(ids.droppedItem);
      const down = await syncOnce(stores, offline);
      assert.equal(down[sql], 'down');
      assert.equal(down.mongo, 'down');
      stores.repo.close();
      assert.equal((await db.relational.listConversations()).length, 2, 'still there: the databases were unreachable');

      stores = openStores(dir);
      await syncOnce(stores, db.config);
      assert.deepEqual((await db.relational.listConversations()).map((x) => x.id), [ids.keep]);
      assert.deepEqual((await db.mongo.list('memory_items')).map((x) => x.id), [ids.keptItem]);
      stores.repo.close();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: a rejected episode loses its prompt in the mirrors too`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const stores = openStores(scratch());
      const ids = seed(stores);
      await syncOnce(stores, db.config);
      stores.episodes.reject(ids.episode);
      await syncOnce(stores, db.config);
      assert.equal((await db.relational.listCaptures())[0]?.prompt, undefined);
      assert.ok(!JSON.stringify(await db.mongo.list('episodes')).includes('deleted episode prompt'));
      stores.repo.close();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: unchanged rows are not written again; a scrub, a retry and a returning episode still are`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const stores = openStores(scratch());
      const ids = seed(stores);
      stores.repo.approvals.put({ id: 'a1', queue: 'q', itemId: ids.episode, status: 'approved', summary: 'deleted episode prompt', createdAt: 1 });
      // Every encryption uses a new random value, so an untouched row is byte-for-byte the same.
      const raw = async (kind: 'approvals' | 'episodes') => JSON.stringify(await db.relational.rawRows(kind, kind === 'approvals' ? ['a1'] : [ids.episode]));
      const rows = async () => [await raw('approvals'), await raw('episodes')];
      const mirror = mirrorFor(stores, db.config);
      const first = await mirror.syncOnce();
      assert.equal(first.lastError, undefined);
      assert.deepEqual([first.synced.approvals, first.synced.captures], [1, 1]);
      const written = await rows();
      await mirror.syncOnce();
      assert.deepEqual(await rows(), written);
      await mirror.stop();
      assert.equal((await syncOnce(stores, db.config)).synced.captures, 0, 'a restart does not rewrite them either');
      assert.deepEqual(await rows(), written);

      // The scrub reaches rows that are already mirrored, also when the sync right after it fails.
      const later = mirrorFor(stores, db.config);
      await later.syncOnce();
      scrubDeletedText(stores.repo, { itemIds: [ids.episode] });
      stores.episodes.reject(ids.episode);
      const internals = later as unknown as Record<string, { upsertCapture: unknown } | undefined>;
      internals[sql]!.upsertCapture = async () => { throw new Error('connection lost (TEST DATA)'); };
      assert.equal((await later.syncOnce())[sql], 'down');
      assert.equal((await db.relational.listCaptures())[0]?.prompt, 'deleted episode prompt');
      assert.equal((await later.syncOnce())[sql], 'up');
      assert.equal((await db.relational.listCaptures())[0]?.prompt, undefined);
      assert.ok(!(await rows()).includes(written[0]!), 'the approval title was replaced');

      // Deleted and sent again: the same id with the same content has to be uploaded again.
      stores.episodes.deleteAll();
      await later.syncOnce();
      assert.deepEqual(await db.relational.listCaptures(), []);
      stores.episodes.ingest(episode('deleted episode prompt'), 'key-1');
      await later.syncOnce();
      assert.equal((await db.relational.listCaptures())[0]?.prompt, 'deleted episode prompt');
      await later.stop();

      // A row under another token is replaced, as before.
      const foreign = new (db.relational.constructor as new (url: string, token: string) => typeof db.relational)((db.config.postgresUrl ?? db.config.mysqlUrl)!, `${TOKEN}-other`);
      await foreign.connect();
      await foreign.upsertCapture({ id: ids.episode, status: 'pending', receivedAt: 'x', prompt: 'deleted episode prompt' });
      await foreign.close();
      await syncOnce(stores, db.config);
      assert.equal((await db.relational.listCaptures())[0]?.prompt, 'deleted episode prompt');
      stores.repo.close();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: a file that was missing while the database was down never replaces the good copy`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const dir = scratch();
      let stores = openStores(dir);
      const ids = seed(stores);
      const { statePath } = stores;
      await syncOnce(stores, db.config);
      const good = (await db.relational.getFile('devices.json.studio'))!;
      const goodEpisodes = (await db.relational.getFile('devices.json.episodes'))!;
      const restore = (config: PersistenceConfig) => restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log') });
      const dead = await freePort();
      const offline: PersistenceConfig = { ...db.config, ...(sql === 'postgres' ? { postgresUrl: `postgresql://x:x@127.0.0.1:${dead}/jarvis_test_down` } : { mysqlUrl: `mysql://x:x@127.0.0.1:${dead}/jarvis_test_down` }) };

      // Both files are lost while the database is down; only the chats are written again right away.
      rmSync(`${statePath}.studio`);
      rmSync(`${statePath}.episodes`);
      assert.deepEqual(await restore(offline), []);
      stores.repo.close();
      stores = openStores(dir);
      const fresh = stores.studio.create('Written without the database');
      const mirror = mirrorFor(stores, db.config);
      const status = await mirror.syncOnce();
      assert.equal(status[sql], 'up');
      assert.deepEqual(status.held, [`${sql}/devices.json.studio`]);
      stores.episodes.setAllowAssistantContentInExport(false); // the second store writes its file only now
      stores.studio.setPersona('changed again');
      assert.deepEqual((await mirror.syncOnce()).held.sort(), [`${sql}/devices.json.episodes`, `${sql}/devices.json.studio`]);
      await mirror.stop();
      assert.deepEqual(await db.relational.getFile('devices.json.studio'), good);
      assert.deepEqual(await db.relational.getFile('devices.json.episodes'), goodEpisodes);
      assert.match((await planPurge({ config: db.config, ownerControlToken: TOKEN, statePath, allowMajority: true })).entries.find((x) => x.kind === 'studio_conversations' && x.orphans.length)!.blocked!, /not compared/);

      // A restart with the database up does not change that: the file exists now, so it is not restored.
      assert.deepEqual(await restore(db.config), []);
      assert.equal((await syncOnce(stores, db.config)).held.length, 2);
      assert.deepEqual(await db.relational.getFile('devices.json.studio'), good);

      // Owner's choice 1: move the local file away, and the good copy comes back. It then syncs normally again.
      rmSync(`${statePath}.episodes`);
      assert.deepEqual(await restore(db.config), ['devices.json.episodes']);
      assert.deepEqual(readFileSync(`${statePath}.episodes`), goodEpisodes);
      stores.repo.close();
      stores = openStores(dir);
      assert.equal(stores.episodes.list()[0]?.id, ids.episode);
      stores.episodes.setAllowAssistantContentInExport(true);
      assert.deepEqual((await syncOnce(stores, db.config)).held, [`${sql}/devices.json.studio`]);
      assert.notDeepEqual(await db.relational.getFile('devices.json.episodes'), goodEpisodes);

      // Owner's choice 2: the local file wins.
      clearHolds(dir);
      assert.deepEqual((await syncOnce(stores, db.config)).held, []);
      const copy = join(scratch(), 'copy.studio');
      writeFileSync(copy, (await db.relational.getFile('devices.json.studio'))!);
      assert.ok(new StudioStore(copy, TOKEN).get(fresh.id));
      stores.repo.close();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: the restore is marked before the first file appears`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const dir = scratch();
      const stores = openStores(dir);
      seed(stores);
      await syncOnce(stores, db.config);
      stores.repo.close();
      const target = scratch();
      mkdirSync(join(target, 'devices.json.episodes.tmp-restore')); // writing the first file fails here
      assert.deepEqual(await restoreMissingStateFiles({ config: db.config, ownerControlToken: TOKEN, statePath: join(target, 'devices.json'), auditPath: join(target, 'audit.log') }), []);
      assert.equal(existsSync(join(target, 'devices.json.episodes')), false);
      assert.deepEqual(readRestoreMarker(target)?.files, ['devices.json.episodes']);
      assert.deepEqual(readHolds(target)[sql]?.trusted, [], 'and nothing missing may be uploaded unchecked');
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: lost, empty or damaged local files never remove anything from the mirrors`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const dir = scratch();
      const stores = openStores(dir);
      seed(stores);
      await syncOnce(stores, db.config);
      stores.repo.close();
      const purge = (statePath: string, extra: Partial<PurgeOptions> = {}): PurgeOptions => ({ config: db.config, ownerControlToken: TOKEN, statePath, allowMajority: true, ...extra });
      const reasons = async (statePath: string) => new Set((await planPurge(purge(statePath))).entries.filter((x) => x.orphans.length).map((x) => x.blocked));
      const intact = async () => {
        assert.equal((await db.relational.listConversations()).length, 2);
        assert.equal((await db.relational.listCaptures()).length, 1);
        assert.equal(await db.mongo.count('memory_items'), 2);
        assert.equal(await db.mongo.count('episodes'), 1);
      };

      // Missing files: the purge refuses, even when told to apply.
      const missing = join(scratch(), 'devices.json');
      assert.deepEqual(await reasons(missing), new Set(['the local store is missing']));
      assert.deepEqual(await applyPurge(purge(missing), (await planPurge(purge(missing))).confirmation, scratch()), { removed: 0 });
      await intact();

      // Fresh empty stores, as after losing the data folder: a sync and a purge both leave the mirrors alone.
      const empty = openStores(scratch());
      await syncOnce(empty, { ...db.config });
      empty.studio.setPersona('x'); empty.episodes.setAllowAssistantContentInExport(false); // creates the (empty) files
      assert.deepEqual(await reasons(empty.statePath), new Set(['the local store is empty']));
      empty.repo.close();
      await intact();

      // Unreadable files.
      const damaged = join(scratch(), 'devices.json');
      for (const suffix of ['.studio', '.episodes', '.sqlite']) writeFileSync(damaged + suffix, 'damaged');
      assert.deepEqual(await reasons(damaged), new Set(['the local store cannot be read with the owner token']));
      await intact();
    } finally { await db.drop(); }
  });

  test(`${sql} + MongoDB: the orphan purge is a dry run by default and removes only what the owner confirmed`, { skip }, async () => {
    const db = await openTestDatabases(sql, TOKEN);
    try {
      const dir = scratch();
      const stores = openStores(dir);
      const ids = seed(stores);
      await syncOnce(stores, db.config);
      // Rows from before deletions were mirrored: present in the databases, unknown locally, no deletion record.
      await db.mongo.put('memory_items', 'orphan-1', { status: 'approved', createdAt: 1, version: '1' }, { content: 'only copy of this memory' });
      const options: PurgeOptions = { config: db.config, ownerControlToken: TOKEN, statePath: stores.statePath };
      await syncOnce(stores, db.config);
      assert.equal(await db.mongo.count('memory_items'), 3, 'a normal sync never removes an orphan');

      const plan = await planPurge(options);
      assert.deepEqual(plan.entries.filter((x) => x.orphans.length).map((x) => [x.store, x.kind, x.orphans, x.blocked]), [['mongo', 'memory_items', ['orphan-1'], undefined]]);
      assert.match((await readOrphans(options, plan))[0]!.text, /only copy of this memory/);
      assert.equal(await db.mongo.count('memory_items'), 3, 'the dry run changed nothing');

      const archives = scratch();
      await assert.rejects(applyPurge(options, '', archives), /confirmation code/);
      await db.mongo.put('memory_items', 'orphan-2', { status: 'approved', createdAt: 1, version: '1' }, { content: 'appeared later' });
      await assert.rejects(applyPurge(options, plan.confirmation, archives), /confirmation code/, 'the code covers exactly the reviewed rows');
      assert.equal(await db.mongo.count('memory_items'), 4);

      // More orphans than local items needs an extra opt-in.
      await db.mongo.put('memory_items', 'orphan-3', { status: 'approved', createdAt: 1, version: '1' }, { content: 'third' });
      assert.equal((await planPurge(options)).removable, 0);
      const majority = { ...options, allowMajority: true };
      assert.equal((await planPurge(majority)).removable, 3);

      // A restored folder blocks until confirmed.
      const saved = readFileSync(`${stores.statePath}.studio`);
      rmSync(`${stores.statePath}.studio`);
      assert.deepEqual(await restoreMissingStateFiles({ config: db.config, ownerControlToken: TOKEN, statePath: stores.statePath, auditPath: join(dir, 'audit.log') }), ['devices.json.studio']);
      assert.deepEqual(readFileSync(`${stores.statePath}.studio`), saved);
      assert.match((await planPurge(majority)).entries.find((x) => x.orphans.length)!.blocked!, /was restored/);
      clearRestoreMarker(dir);

      const result = await applyPurge(majority, (await planPurge(majority)).confirmation, archives);
      assert.equal(result.removed, 3);
      assert.deepEqual((await db.mongo.list('memory_items')).map((x) => x.id).sort(), [ids.keptItem, ids.droppedItem].sort());
      assert.equal((await db.relational.listConversations()).length, 2);
      assert.ok(existsSync(result.archive!) && !readFileSync(result.archive!, 'utf8').includes('only copy'), 'the archive is encrypted');
      assert.ok(readPurgeArchive(result.archive!, TOKEN).some((row) => row.text.includes('only copy of this memory')));

      // A chat purged from SQL takes its messages along and is archived with them.
      copyFileSync(`${stores.statePath}.studio`, join(archives, 'studio'));
      const other = new StudioStore(join(archives, 'studio'), TOKEN);
      const ghost = other.create('Ghost chat');
      other.appendMessage(ghost.id, { role: 'user', content: 'ghost message' });
      await db.relational.upsertConversation(other.get(ghost.id)!);
      const chat = await planPurge(options);
      const purged = await applyPurge(options, chat.confirmation, archives);
      assert.deepEqual(await db.relational.listMessages(ghost.id), []);
      assert.ok(readPurgeArchive(purged.archive!, TOKEN).some((row) => row.text === 'ghost message'));
      stores.repo.close();
    } finally { await db.drop(); }
  });
}
