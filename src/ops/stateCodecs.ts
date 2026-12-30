/**
 * Every local file that is protected with a key derived from the owner control token, and how to open it. Token rotation
 * and the restore check use this list; test/token_rotation.test.ts fails when a store in src/ is missing from it.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { defaultSocialStorePath } from '../integrations/social/socialConnector.js';
import { defaultTelegramSessionPath } from '../integrations/telegram/telegramUserLogin.js';

export type StateCodec =
  | { type: 'envelope'; purpose: string } // AES-256-GCM JSON envelope (memory/encryptedJsonFile.ts and equivalents)
  | { type: 'mac'; purpose: string } // readable payload with an HMAC
  | { type: 'security' } // core/deviceSecurity.ts
  | { type: 'sqlite' } // storage/sqliteRepository.ts
  | { type: 'rag' }; // rag/stores/local.ts

const envelope = (purpose: string): StateCodec => ({ type: 'envelope', purpose });

/** Suffix after the device state path (e.g. "devices.json" + ".memory"). */
export const STATE_CODECS: Readonly<Record<string, StateCodec>> = {
  '.memory': envelope('JARVIS-PERSONAL-MEMORY-V1'),
  '.memory-candidates': envelope('JARVIS-MEMORY-CANDIDATES-V1'),
  '.memory-candidates.embeddings': envelope('JARVIS-MEMORY-EMBEDDINGS-V1'),
  '.memory-candidates.versions': envelope('JARVIS-MEMORY-VERSIONS-V1'),
  '.memory-candidates.quality': envelope('JARVIS-LEARNING-QUALITY-V1'),
  '.tasks': envelope('JARVIS-TASK-JOURNAL-V1'),
  '.sync': envelope('JARVIS-DEVICE-SYNC-V1'),
  '.conversations': envelope('JARVIS-CONVERSATION-HISTORY-V1'),
  '.studio': envelope('jarvis-studio-v1'),
  '.episodes': envelope('JARVIS-LEARNING-EPISODES-V1'),
  '.browser': envelope('JARVIS-BROWSER-KNOWLEDGE-V1'),
  '.documents': envelope('JARVIS-DOCUMENT-RAG-V1'),
  '.documents.vectors': envelope('JARVIS-DOCUMENT-RAG-VECTORS-V1'),
  '.knowledge-sources': envelope('JARVIS-KNOWLEDGE-SOURCES-V1'),
  '.knowledge-graph': envelope('JARVIS-KNOWLEDGE-GRAPH-V1'),
  '.knowledge-proposals': envelope('JARVIS-KNOWLEDGE-PROPOSALS-V1'),
  '.research': envelope('JARVIS-RESEARCH-SESSIONS-V1'),
  '.peers': envelope('JARVIS-LAN-PEERS-V1'),
  '.rag-control.enc': envelope('JARVIS-RAG-CONTROL-V1'),
  '.language-terms': envelope('jarvis-language-terms'),
  '.language-feedback': envelope('jarvis-language-feedback'),
  '.asaa-events': envelope('JARVIS-ASAA-EVENTS-V1'),
  '.approvals': { type: 'mac', purpose: 'JARVIS-APPROVAL-GRANTS-V1' },
  '.approvals.pending': { type: 'mac', purpose: 'JARVIS-PENDING-APPROVALS-V1' },
  '.schedules': { type: 'mac', purpose: 'JARVIS-SCHEDULE-V1' },
  '.security': { type: 'security' },
  '.sqlite': { type: 'sqlite' },
  '.rag.sqlite': { type: 'rag' },
};

export const SOCIAL_CODEC = envelope('JARVIS-SOCIAL-ACCOUNTS-V1');
export const TELEGRAM_CODEC = envelope('jarvis-telegram-user-session-v1');

export interface StateTarget { path: string; name: string; codec: StateCodec }
export interface StateInventory {
  targets: StateTarget[];
  /** Files next to the state that need no key (public keys, hashed access keys). */
  plain: string[];
  /** Files that look encrypted but are not in the list above. */
  unknown: string[];
}

const IGNORED = /\.tmp(-|$)|\.(sqlite-wal|sqlite-shm|sqlite-journal|lock)$/;

function looksEncrypted(path: string): boolean {
  // One open file for both the size check and the read, so it cannot be swapped in between.
  const file = openSync(path, 'r');
  let content: Buffer;
  try {
    if (fstatSync(file).size > 64 * 1024 * 1024) return true;
    content = readFileSync(file);
  } finally { closeSync(file); }
  if (content.subarray(0, 15).toString('latin1') === 'SQLite format 3') return true;
  try {
    const parsed = JSON.parse(content.toString('utf8')) as Record<string, unknown> | null;
    return Boolean(parsed && typeof parsed === 'object' && ('ciphertext' in parsed || 'mac' in parsed || ('iv' in parsed && 'tag' in parsed)));
  } catch { return true; }
}

/** Finds the token-protected files of an install, including the ones whose location is configured separately. */
export function inventoryState(statePath: string, env: NodeJS.ProcessEnv = process.env): StateInventory {
  const directory = dirname(resolve(statePath));
  const base = basename(statePath);
  const inventory: StateInventory = { targets: [], plain: [], unknown: [] };
  for (const name of existsSync(directory) ? readdirSync(directory).sort() : []) {
    const path = join(directory, name);
    if (IGNORED.test(name) || !statSync(path).isFile()) continue;
    if (/^jarvis-backup-.*\.sqlite$/.test(name)) { inventory.targets.push({ path, name, codec: { type: 'sqlite' } }); continue; }
    if (name !== base && !name.startsWith(`${base}.`)) continue;
    const codec = STATE_CODECS[name.slice(base.length)];
    if (codec) inventory.targets.push({ path, name, codec });
    else if (looksEncrypted(path)) inventory.unknown.push(name);
    else inventory.plain.push(name);
  }
  const elsewhere: Array<[string | undefined, StateCodec]> = [
    [env.JARVIS_EPISODES_PATH, STATE_CODECS['.episodes']!],
    [env.JARVIS_BROWSER_STORE_PATH, STATE_CODECS['.browser']!],
    [env.JARVIS_DB_PATH, { type: 'sqlite' }],
    [env.JARVIS_RAG_DIR && join(env.JARVIS_RAG_DIR, 'rag.sqlite'), { type: 'rag' }],
    [env.JARVIS_RAG_DIR && join(env.JARVIS_RAG_DIR, 'rag-control.enc'), STATE_CODECS['.rag-control.enc']!],
    [defaultSocialStorePath(env), SOCIAL_CODEC],
    [defaultTelegramSessionPath(env), TELEGRAM_CODEC],
  ];
  for (const [path, codec] of elsewhere) {
    if (path && existsSync(path) && !inventory.targets.some((target) => resolve(target.path) === resolve(path))) inventory.targets.push({ path: resolve(path), name: basename(path), codec });
  }
  return inventory;
}

const rootKeys = new Map<string, Buffer>();
function rootKey(token: string, purpose: string): Buffer {
  const id = `${purpose}\0${token}`;
  let key = rootKeys.get(id);
  if (!key) { key = scryptSync(token, purpose, 32); rootKeys.set(id, key); }
  return key;
}
const macKey = (token: string, purpose: string) => createHmac('sha256', token).update(purpose).digest();
const securityKey = (token: string) => Buffer.from(hkdfSync('sha256', Buffer.from(token), Buffer.from('JARVIS-device-security-v1'), Buffer.from('totp-at-rest'), 32));

function gcmOpen(key: Buffer, iv: string, tag: string, data: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
}
function gcmSeal(key: Buffer, plain: Buffer): { iv: string; tag: string; data: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export type FileCodec = Exclude<StateCodec, { type: 'sqlite' } | { type: 'rag' }>;

/** Decrypts (or authenticates) a whole-file format. Throws when the token is wrong or the content was changed. */
export function openFile(codec: FileCodec, content: Buffer, token: string): Buffer {
  const parsed = JSON.parse(content.toString('utf8')) as Record<string, string>;
  if (codec.type === 'envelope') return gcmOpen(scryptSync(rootKey(token, codec.purpose), Buffer.from(parsed.salt!, 'base64'), 32), parsed.iv!, parsed.tag!, parsed.ciphertext!);
  if (codec.type === 'security') return gcmOpen(securityKey(token), parsed.iv!, parsed.tag!, parsed.data!);
  const expected = createHmac('sha256', macKey(token, codec.purpose)).update(parsed.payload!).digest();
  const supplied = Buffer.from(parsed.mac!, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('Integrity check failed.');
  return Buffer.from(parsed.payload!, 'utf8');
}

/** Writes the same content in the same format under another token. */
export function sealFile(codec: FileCodec, plain: Buffer, token: string): Buffer {
  if (codec.type === 'envelope') {
    const salt = randomBytes(16);
    const { iv, tag, data } = gcmSeal(scryptSync(rootKey(token, codec.purpose), salt, 32), plain);
    return Buffer.from(JSON.stringify({ version: 1, salt: salt.toString('base64'), iv, tag, ciphertext: data }));
  }
  if (codec.type === 'security') return Buffer.from(JSON.stringify(gcmSeal(securityKey(token), plain)));
  const payload = plain.toString('utf8');
  return Buffer.from(JSON.stringify({ payload, mac: createHmac('sha256', macKey(token, codec.purpose)).update(payload).digest('hex') }));
}
