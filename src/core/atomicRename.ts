import { renameSync } from 'node:fs';

/** Transient Windows sharing violations (indexer, antivirus, OneDrive sync holding the target). */
const TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Longest single wait between attempts, so a large attempt budget stays bounded (linear back-off, then flat). */
export const MAX_BACKOFF_MS = 200;

/**
 * Atomically replace `target` with `temporary`, retrying briefly on transient
 * sharing violations. Non-transient errors and exhausted retries are rethrown so
 * callers keep their fail-closed behaviour.
 */
export function renameWithRetry(temporary: string, target: string, attempts = 6, deps: RenameRetryDeps = {}): void {
  const rename = deps.rename ?? renameSync;
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? ((ms: number) => { Atomics.wait(sleeper, 0, 0, ms); });
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(temporary, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== 'win32' || !code || !TRANSIENT_CODES.has(code) || attempt >= attempts) throw error;
      sleep(Math.min(15 * attempt, MAX_BACKOFF_MS));
    }
  }
}

/** Test seams only; production callers use the defaults (fs.renameSync, the real platform, a blocking sleep). */
export interface RenameRetryDeps {
  rename?: (from: string, to: string) => void;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => void;
}
