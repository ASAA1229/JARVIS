/**
 * Proves that the state folder can be opened with the configured owner token. Prints counts and file names only and
 * changes nothing. Used by the restore drill: node dist/ops/checkStateCli.js
 */
import { loadLocalEnvironmentFile, readRuntimeConfig } from '../config/runtimeConfig.js';
import { checkState } from './tokenRotation.js';

loadLocalEnvironmentFile();
const { deviceStatePath, ownerControlToken } = readRuntimeConfig();
if (!ownerControlToken) { console.error('JARVIS_OWNER_CONTROL_TOKEN is not configured.'); process.exit(2); }
const result = checkState(deviceStatePath, ownerControlToken);
console.log(JSON.stringify(result));
process.exitCode = result.readable > 0 && !result.unreadable.length && !result.unknown.length ? 0 : 1;
