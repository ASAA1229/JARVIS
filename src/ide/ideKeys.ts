/**
 * IDE keys for JARVIS for VS Code (E3:D4.20).
 *
 * An IDE key is a separate credential from the ingest key. It authorises ONLY the /api/ide/* routes:
 * streaming chat, search over approved knowledge, and reading the organization standards sources.
 * It is never accepted by the device API, approvals, gateway keys or any owner panel. Only a SHA-256
 * hash is stored; the plaintext key is shown once at creation. Keys are created and revoked by the owner
 * (Studio Learning page, or `npm run ide-key`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const IDE_SCOPE = 'ide:assist' as const;

export interface IdeKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  scope: typeof IDE_SCOPE;
  createdAt: string;
  revokedAt?: string;
  requestsPerMinute: number;
  /** Owner device whose approved memory/documents this key may search (set when created from Studio or with --device). */
  ownerDeviceId?: string;
  usage: { accepted: number; rejected: number; lastUsedAt?: string };
}
export type PublicIdeKey = Omit<IdeKeyRecord, 'keyHash'>;

export const IDE_KEY_PATTERN = /^jid_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
const DEVICE_PATTERN = /^[A-Za-z0-9_-]{4,80}$/;
const MAX_KEYS = 50;
const hashKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');
const toPublic = ({ keyHash: _hash, ...rest }: IdeKeyRecord): PublicIdeKey => ({ ...rest, usage: { ...rest.usage } });

export class IdeKeyStore {
  private keys: IdeKeyRecord[] = [];
  private readonly windows = new Map<string, number[]>();

  constructor(private readonly path: string) { this.load(); }

  /** Reload from disk so CLI changes (create/revoke) apply to a running server. */
  load(): void {
    if (!existsSync(this.path)) { this.keys = []; return; }
    const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { schemaVersion?: number; keys?: IdeKeyRecord[] };
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.keys)) throw new Error('IDE key store has an unsupported schema.');
    for (const key of parsed.keys) {
      if (!key || !/^[a-f0-9]{12}$/.test(key.id) || !NAME_PATTERN.test(key.name) || !/^[a-f0-9]{64}$/.test(key.keyHash) || key.scope !== IDE_SCOPE) {
        throw new Error('IDE key store contains an invalid record.');
      }
    }
    this.keys = parsed.keys;
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, keys: this.keys }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, this.path);
  }

  list(): PublicIdeKey[] { this.load(); return this.keys.map(toPublic); }

  create(name: string, options: { requestsPerMinute?: number; ownerDeviceId?: string } = {}): { key: PublicIdeKey; ideKey: string } {
    this.load();
    const requestsPerMinute = options.requestsPerMinute ?? 60;
    if (!NAME_PATTERN.test(name)) throw new Error('Key name must be 2-48 lowercase letters, digits or hyphens.');
    if (!Number.isSafeInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 600) throw new Error('requestsPerMinute must be 1-600.');
    if (options.ownerDeviceId !== undefined && !DEVICE_PATTERN.test(options.ownerDeviceId)) throw new Error('ownerDeviceId is invalid.');
    if (this.keys.some((key) => key.name === name && !key.revokedAt)) throw new Error(`An active IDE key named "${name}" already exists.`);
    if (this.keys.length >= MAX_KEYS) throw new Error('IDE key limit reached; revoke unused keys.');
    let id = randomBytes(6).toString('hex');
    while (this.keys.some((key) => key.id === id)) id = randomBytes(6).toString('hex');
    const ideKey = `jid_${id}_${randomBytes(32).toString('base64url')}`;
    const record: IdeKeyRecord = {
      id, name, keyHash: hashKey(ideKey), scope: IDE_SCOPE, createdAt: new Date().toISOString(), requestsPerMinute,
      ...(options.ownerDeviceId ? { ownerDeviceId: options.ownerDeviceId } : {}),
      usage: { accepted: 0, rejected: 0 },
    };
    this.keys.push(record);
    this.persist();
    return { key: toPublic(record), ideKey };
  }

  revoke(idOrName: string): PublicIdeKey {
    this.load();
    const record = this.keys.find((key) => !key.revokedAt && (key.id === idOrName || key.name === idOrName));
    if (!record) throw new Error('No active IDE key matches that id or name.');
    record.revokedAt = new Date().toISOString();
    this.persist();
    return toPublic(record);
  }

  /** Constant-time hash comparison; returns the active key or null. */
  authenticate(presented: unknown): PublicIdeKey | null {
    if (typeof presented !== 'string' || presented.length > 80) return null;
    const match = IDE_KEY_PATTERN.exec(presented);
    if (!match) return null;
    this.load();
    const record = this.keys.find((key) => key.id === match[1]);
    if (!record || record.revokedAt) return null;
    const expected = Buffer.from(record.keyHash, 'hex');
    const actual = Buffer.from(hashKey(presented), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual) ? toPublic(record) : null;
  }

  /** Sliding one-minute window; false when the key is over its limit. */
  allow(key: PublicIdeKey, now = Date.now()): boolean {
    const recent = (this.windows.get(key.id) ?? []).filter((time) => now - time < 60_000);
    if (recent.length >= key.requestsPerMinute) { this.windows.set(key.id, recent); return false; }
    recent.push(now);
    this.windows.set(key.id, recent);
    return true;
  }

  recordUsage(id: string, accepted: boolean): void {
    this.load();
    const record = this.keys.find((key) => key.id === id);
    if (!record) return;
    if (accepted) record.usage.accepted += 1; else record.usage.rejected += 1;
    record.usage.lastUsedAt = new Date().toISOString();
    this.persist();
  }
}
