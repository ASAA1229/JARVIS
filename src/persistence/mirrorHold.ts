/**
 * "The restore was skipped" record. When a SQL mirror cannot be reached at startup, a state file that is missing locally
 * is not restored, its store opens empty, and the next upload would replace the only good copy in the mirror. So the
 * files that were present at that start are written down, and any other file is uploaded only when the mirror has no
 * copy of it or the same copy. It is kept on disk because the conflict can outlive several restarts.
 * The name does not start with the state prefix, so it is neither mirrored nor backed up.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeDurably } from '../ops/rotationMarker.js';

const NAME = 'jarvis-mirror-hold.json';

export type SqlMirrorName = 'postgres' | 'mysql';
/** trusted: files that existed at the start without the mirror, or were compared with it since. */
interface Hold { since: string; trusted: string[] }
type Holds = Partial<Record<SqlMirrorName, Hold>>;

export function readHolds(stateDirectory: string): Holds {
  const path = join(stateDirectory, NAME);
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Holds;
    if (Object.values(value).every((hold) => Array.isArray(hold.trusted))) return value;
  } catch { /* damaged: trust nothing */ }
  return { postgres: { since: 'unknown', trusted: [] }, mysql: { since: 'unknown', trusted: [] } };
}

function save(stateDirectory: string, holds: Holds): void {
  if (Object.keys(holds).length) writeDurably(join(stateDirectory, NAME), JSON.stringify(holds));
  else clearHolds(stateDirectory);
}

export function clearHolds(stateDirectory: string): void {
  rmSync(join(stateDirectory, NAME), { force: true });
}

/** The mirror could not be read at this start; `present` are the state files that exist locally. */
export function holdUploads(stateDirectory: string, store: SqlMirrorName, present: readonly string[]): void {
  const holds = readHolds(stateDirectory);
  const earlier = holds[store];
  holds[store] = { since: earlier?.since ?? new Date().toISOString(), trusted: earlier ? present.filter((name) => earlier.trusted.includes(name)) : [...present] };
  save(stateDirectory, holds);
}

/**
 * Compares both sides (name -> SHA-256) and returns the names that must not be uploaded: the mirror holds a copy that is
 * neither trusted nor the same. The record goes away once there are none.
 */
export function heldNames(stateDirectory: string, store: SqlMirrorName, mirrored: ReadonlyMap<string, string>, local: ReadonlyMap<string, string>): Set<string> {
  const holds = readHolds(stateDirectory);
  const hold = holds[store];
  if (!hold) return new Set();
  const trusted = new Set(hold.trusted);
  for (const [name, hash] of local) if (!mirrored.has(name) || mirrored.get(name) === hash) trusted.add(name);
  const held = new Set([...mirrored.keys()].filter((name) => !trusted.has(name)));
  if (!held.size) delete holds[store];
  else if (trusted.size === hold.trusted.length) return held;
  else holds[store] = { ...hold, trusted: [...trusted] };
  save(stateDirectory, holds);
  return held;
}
