/**
 * Replace the owner control token and re-encrypt all state with the new one. Stop JARVIS first.
 *
 *   npm run rotate-owner-token                              checks only: what would be converted, no change
 *   npm run rotate-owner-token -- --apply                   convert, then switch the token in .env
 *   ... --env-file=<path>                                   settings file to read and update (default .env)
 *   ... --backup-dir=<path>                                 where the copy made first goes (default: next to the state)
 *   ... --leave-unreadable-rows                             ignore mirror rows from an even older token
 *   node dist/ops/rotateOwnerTokenCli.js --apply --tokens-from-env    container: both tokens come from the environment
 *                                                           (JARVIS_OWNER_CONTROL_TOKEN and ..._NEXT); no file is edited
 *
 * If it is interrupted, run the same command again. Token values are never printed.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadLocalEnvironmentFile, readRuntimeConfig } from '../config/runtimeConfig.js';
import { readPersistenceConfig, safeDbError } from '../persistence/config.js';
import { rotationAwaitsSwitch, settleRotation } from './rotationMarker.js';
import { signOfLife } from './runningCheck.js';
import { replaceSettingsFile } from './settingsFile.js';
import { checkState, rotateOwnerToken } from './tokenRotation.js';

const CURRENT = 'JARVIS_OWNER_CONTROL_TOKEN';
const NEXT = 'JARVIS_OWNER_CONTROL_TOKEN_NEXT';
const lineOf = (name: string) => new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[^\\r\\n]*`, 'gm');

function setLine(content: string, name: string, value: string): string {
  const found = content.match(lineOf(name)) ?? [];
  if (found.length > 1) throw new Error(`${name} is set more than once in the settings file; keep one line.`);
  if (found.length) return content.replace(lineOf(name), () => `${name}=${value}`);
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  return `${content}${content && !content.endsWith('\n') ? newline : ''}${name}=${value}${newline}`;
}
/** The `jarvis` service of deploy/oracle/compose.yaml on its edge port. A one-off container does not get that name. */
const COMPOSE_CORE_URL = 'http://jarvis:3000/api/status';

async function refuseWhileComposeCoreRuns(): Promise<void> {
  const sign = await signOfLife(COMPOSE_CORE_URL);
  if (sign) throw new Error(`JARVIS is running, or it cannot be proven stopped (jarvis:3000: ${sign}). Nothing was changed. Run "docker compose stop jarvis" first, then run this again.`);
}

const removeLine = (content: string, name: string) => content.replace(new RegExp(`${lineOf(name).source}(?:\\r?\\n)?`, 'gm'), '');

async function refuseWhileRunning(port: number): Promise<void> {
  let running = true; // a server that accepts the connection but is too busy to answer counts as running
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(5000) });
    const body = await response.json().catch(() => undefined) as { status?: string } | undefined;
    running = Boolean(body?.status);
  } catch (error) { running = (error as { cause?: { code?: string } }).cause?.code !== 'ECONNREFUSED'; }
  if (running) throw new Error(`JARVIS is running on port ${port}. Stop it first, then run this again.`);
}

async function main(args: string[]): Promise<void> {
  const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const bad = args.find((arg) => !/^--(apply|tokens-from-env|leave-unreadable-rows|env-file=.+|backup-dir=.+)$/.test(arg));
  if (bad) throw new Error(`Unknown option ${bad}. See the header of src/ops/rotateOwnerTokenCli.ts.`);
  const fromEnv = args.includes('--tokens-from-env');
  const envFile = value('env-file') ?? '.env';
  const outer = process.env[CURRENT];
  if (!fromEnv && !loadLocalEnvironmentFile(envFile)) throw new Error(`${envFile} was not found.`);
  const inFile = fromEnv ? undefined : parseEnv(readFileSync(envFile, 'utf8')) as Record<string, string | undefined>;
  if (inFile && outer !== undefined && outer !== inFile[CURRENT]) throw new Error(`${CURRENT} is also set in this shell with a different value. Unset it there first.`);
  const runtime = readRuntimeConfig();
  const current = runtime.ownerControlToken;
  if (!current) throw new Error(`${CURRENT} is not configured.`);
  const statePath = runtime.deviceStatePath;

  if (rotationAwaitsSwitch(statePath, current)) {
    if (!fromEnv) replaceSettingsFile(envFile, removeLine(readFileSync(envFile, 'utf8'), NEXT));
    settleRotation(statePath, current);
    console.log('The rotation was already complete; the unfinished marker is cleared.');
    return;
  }
  let next = (fromEnv ? process.env[NEXT] : inFile![NEXT])?.trim() || undefined;
  if (!args.includes('--apply')) {
    const check = checkState(statePath, current);
    console.log(JSON.stringify({ encryptedItems: check.readable, cannotOpen: check.unreadable, notRecognised: check.unknown, needNoKey: check.plain, unfinishedRotation: Boolean(next) }));
    console.log('Nothing was changed. Stop JARVIS and add --apply to rotate the token.');
    return;
  }
  await refuseWhileRunning(runtime.port);
  // In a one-off container 127.0.0.1 is that container itself, so the running core has to be asked by its service name.
  if (fromEnv) await refuseWhileComposeCoreRuns();
  if (!next) {
    if (fromEnv) throw new Error(`${NEXT} is not set.`);
    // Saved before anything is encrypted with it, so an interruption can never lose the new token.
    next = randomBytes(32).toString('hex');
    replaceSettingsFile(envFile, setLine(readFileSync(envFile, 'utf8'), NEXT, next));
  }
  const result = await rotateOwnerToken({
    statePath, oldToken: current, newToken: next, config: readPersistenceConfig(), backupRoot: value('backup-dir'),
    leaveUnreadableRows: args.includes('--leave-unreadable-rows'), log: (message) => console.log(message),
  });
  if (fromEnv) {
    console.log(`State converted (${result.files} file(s), ${result.databaseRows} mirror row(s)). Now set ${CURRENT} to the value of ${NEXT}, remove ${NEXT}, and start JARVIS.`);
  } else {
    replaceSettingsFile(envFile, removeLine(setLine(readFileSync(envFile, 'utf8'), CURRENT, next), NEXT));
    settleRotation(statePath, next);
    console.log(`Owner token replaced in ${envFile}; ${result.files} file(s) and ${result.databaseRows} mirror row(s) were re-encrypted. Save the new token in your password manager.`);
  }
  console.log(`The copy in ${result.backup} and every earlier backup still open with the OLD token. If that token leaked, delete them once JARVIS works and a new backup exists.`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const own = error instanceof Error && error.constructor === Error && !('code' in error);
  console.error(own ? (error as Error).message : `Token rotation stopped (${safeDbError(error)}). Run the same command again to continue.`);
  process.exitCode = 1;
});
