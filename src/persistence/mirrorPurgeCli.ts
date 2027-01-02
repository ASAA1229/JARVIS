/**
 * Owner tool: rows left in the database mirrors for items that no longer exist locally.
 *
 *   npm run mirror:purge                                dry run (default): counts and a confirmation code, no change
 *   npm run mirror:purge -- --show                      also print the decrypted text, to spot an only copy
 *   npm run mirror:purge -- --apply --confirm=<code>    remove exactly what the dry run listed
 *   npm run mirror:purge -- --only=memory_items         limit to one kind; use the same options with --apply
 *   npm run mirror:purge -- --allow-majority            permit removing more rows than exist locally
 *   npm run mirror:purge -- --acknowledge-restore       confirm that a restored state folder is complete, or that the
 *                                                       local files win over database copies that were not compared
 *   npm run mirror:purge -- --read-archive=<file>       print a purge archive
 */
import { dirname, join, resolve } from 'node:path';
import { loadLocalEnvironmentFile, readRuntimeConfig } from '../config/runtimeConfig.js';
import type { MirroredKind } from '../storage/deletionLedger.js';
import { readPersistenceConfig, safeDbError } from './config.js';
import { applyPurge, planPurge, readOrphans, readPurgeArchive, type PurgeOptions, type ReadableRow } from './mirrorPurge.js';
import { clearHolds, readHolds } from './mirrorHold.js';
import { clearRestoreMarker, readRestoreMarker } from './restoreMarker.js';

const KINDS: readonly MirroredKind[] = ['studio_conversations', 'episodes', 'approvals', 'memory_items', 'learning_events', 'batches'];
const print = (rows: ReadableRow[]) => { for (const row of rows) console.log(`  ${row.store}/${row.table} ${row.id}: ${row.text.replace(/\s+/g, ' ').slice(0, 400)}`); };

async function main(args: string[]): Promise<void> {
  const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const known = /^--(show|apply|allow-majority|acknowledge-restore|confirm=.+|only=.+|read-archive=.+)$/;
  const bad = args.find((arg) => !known.test(arg));
  if (bad) throw new Error(`Unknown option ${bad}. See the header of src/persistence/mirrorPurgeCli.ts.`);
  loadLocalEnvironmentFile();
  const runtime = readRuntimeConfig();
  if (!runtime.ownerControlToken) throw new Error('JARVIS_OWNER_CONTROL_TOKEN is not configured.');
  const archiveToRead = value('read-archive');
  if (archiveToRead) return print(readPurgeArchive(archiveToRead, runtime.ownerControlToken));
  const stateDirectory = dirname(resolve(runtime.deviceStatePath));
  if (args.includes('--acknowledge-restore')) {
    const marker = readRestoreMarker(stateDirectory);
    clearRestoreMarker(stateDirectory);
    console.log(marker ? `Confirmed the restore of ${marker.at} (${marker.files.length} file(s)).` : 'No unconfirmed restore.');
    const holds = Object.keys(readHolds(stateDirectory));
    clearHolds(stateDirectory);
    if (holds.length) console.log(`The local files will now replace the copies in: ${holds.join(', ')}.`);
    return;
  }
  const only = value('only') as MirroredKind | undefined;
  if (only && !KINDS.includes(only)) throw new Error(`--only must be one of: ${KINDS.join(', ')}`);
  const config = readPersistenceConfig();
  if (!config.postgresUrl && !config.mysqlUrl && !config.mongoUri) throw new Error('No database mirror is configured.');
  const options: PurgeOptions = {
    config, ownerControlToken: runtime.ownerControlToken, statePath: runtime.deviceStatePath,
    episodesPath: process.env.JARVIS_EPISODES_PATH || undefined, dbPath: process.env.JARVIS_DB_PATH || undefined,
    allowMajority: args.includes('--allow-majority'), only,
  };
  if (args.includes('--apply')) {
    const result = await applyPurge(options, value('confirm') ?? '', join(stateDirectory, 'mirror-archive'));
    console.log(`Removed ${result.removed} row(s).${result.archive ? ` Encrypted archive: ${result.archive}\nThe archive still holds the removed data. Delete it once you are sure nothing in it is needed.` : ''}`);
    return;
  }
  const plan = await planPurge(options);
  for (const entry of plan.entries) {
    console.log(`${entry.store}/${entry.kind}: ${entry.mirrored} mirrored, ${entry.local} local, ${entry.orphans.length} orphan(s)${entry.blocked ? ` - BLOCKED: ${entry.blocked}` : ''}`);
  }
  if (args.includes('--show')) print(await readOrphans(options, plan));
  console.log(plan.removable
    ? `Dry run: nothing was changed. These rows may be the only copy: review them with --show first.\nTo remove the ${plan.removable} unblocked row(s), repeat with the same options plus: --apply --confirm=${plan.confirmation}`
    : 'Dry run: nothing to remove.');
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // Database errors can carry connection details; print their code only.
  const own = error instanceof Error && !('code' in error) && error.constructor === Error;
  console.error(own ? (error as Error).message : `Purge failed (${safeDbError(error)}).`);
  process.exitCode = 1;
});
