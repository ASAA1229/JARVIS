/**
 * "This state folder was restored" marker. A restore brings back an older or partial local copy, so ids missing locally
 * may be the newest data in the mirrors, not deleted data. The orphan purge refuses to run while the marker exists.
 * The name does not start with the state prefix, so it is neither mirrored nor backed up.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'jarvis-restored.json';

export interface RestoreRecord { at: string; source: 'database' | 'backup'; files: string[] }

export function writeRestoreMarker(stateDirectory: string, source: RestoreRecord['source'], files: string[]): void {
  writeFileSync(join(stateDirectory, NAME), JSON.stringify({ at: new Date().toISOString(), source, files } satisfies RestoreRecord), { mode: 0o600 });
}

export function readRestoreMarker(stateDirectory: string): RestoreRecord | undefined {
  const path = join(stateDirectory, NAME);
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, 'utf8')) as RestoreRecord; } catch { return { at: 'unknown', source: 'backup', files: [] }; }
}

export function clearRestoreMarker(stateDirectory: string): void {
  rmSync(join(stateDirectory, NAME), { force: true });
}
