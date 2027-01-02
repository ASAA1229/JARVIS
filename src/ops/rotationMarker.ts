/** Marker of an unfinished owner token rotation. Small on purpose: every JARVIS start reads it (see tokenRotation.ts). */
import { randomBytes, scryptSync } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { renameWithRetry } from '../core/atomicRename.js';

const MARKER = 'owner-token-rotation.json';

/** backup: nothing changed yet. rotating: some items may already use the new token. switch: only the setting is left. */
export interface RotationMarker { phase: 'backup' | 'rotating' | 'switch'; startedAt: string; oldToken: string; newToken: string; backup: string }

/** Identifies a token without revealing it. */
export const fingerprint = (token: string) => scryptSync(token, 'JARVIS-TOKEN-ROTATION-ID-V1', 16).toString('hex');
export const markerPath = (statePath: string) => join(dirname(resolve(statePath)), MARKER);

export function readMarker(statePath: string): RotationMarker | undefined {
  const path = markerPath(statePath);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as RotationMarker : undefined;
}

/** Writes a new file and renames it over `path`. `prepare` runs on the new file while it is still empty. */
export function writeDurably(path: string, content: Buffer | string, prepare?: (temporary: string) => void): void {
  const temporary = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  const file = openSync(temporary, 'wx', 0o600);
  try {
    try { prepare?.(temporary); writeFileSync(file, content); fsyncSync(file); }
    finally { closeSync(file); }
    renameWithRetry(temporary, path, 20);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/**
 * Startup guard. Throws while a rotation is unfinished or the configured token is not the new one; clears the marker
 * once JARVIS runs with the new token.
 */
export function settleRotation(statePath: string, currentToken: string | undefined): void {
  const marker = readMarker(statePath);
  if (!marker) return;
  if (marker.phase === 'switch' && currentToken && fingerprint(currentToken) === marker.newToken) { rmSync(markerPath(statePath), { force: true }); return; }
  throw new Error(marker.phase === 'switch'
    ? 'The owner token was rotated, but JARVIS_OWNER_CONTROL_TOKEN still holds a different value. Set it to the new token (JARVIS_OWNER_CONTROL_TOKEN_NEXT), then start JARVIS.'
    : 'An owner token rotation was interrupted. Run "npm run rotate-owner-token -- --apply" again to finish it before starting JARVIS.');
}

/** True when the state is already converted and only the setting (or the marker) is left. */
export function rotationAwaitsSwitch(statePath: string, token: string): boolean {
  const marker = readMarker(statePath);
  return marker?.phase === 'switch' && marker.newToken === fingerprint(token);
}
