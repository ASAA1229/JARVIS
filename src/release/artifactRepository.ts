/**
 * Artifact repository / CI provider contracts (JARVIS-GAP-023/024).
 *
 * No real Jenkins or Nexus integration exists here and none is enabled: the
 * "disabled" implementations refuse every call. A mock repository is provided so
 * the trust policy (immutable identity, checksum, provenance, explicit owner
 * authorization) can be tested without credentials or network access.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ArtifactIdentity {
  name: string;
  version: string;
  sha256: string;
  gitCommit: string;
  buildNumber: string;
}

export interface PublishAuthorization {
  /** Must be explicitly granted by the owner for this exact artifact digest. */
  ownerApprovedSha256: string;
}

export interface ArtifactRepository {
  readonly kind: string;
  publish(identity: ArtifactIdentity, bytes: Buffer, authorization: PublishAuthorization | undefined): Promise<{ location: string }>;
  retrieve(name: string, version: string, expectedSha256: string): Promise<Buffer>;
}

export class ExternalIntegrationDisabledError extends Error {
  constructor(kind: string) { super(`${kind} integration is not enabled: approved endpoint, credentials and trust policy are required.`); }
}

/** Real Nexus/Jenkins placeholders: fail closed until an owner-approved configuration exists. */
export class DisabledArtifactRepository implements ArtifactRepository {
  constructor(readonly kind: 'nexus' | 'jenkins') {}
  async publish(): Promise<{ location: string }> { throw new ExternalIntegrationDisabledError(this.kind); }
  async retrieve(): Promise<Buffer> { throw new ExternalIntegrationDisabledError(this.kind); }
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function validateIdentity(identity: ArtifactIdentity, bytes: Buffer): void {
  if (!NAME.test(identity.name) || !SEMVER.test(identity.version)) throw new Error('Artifact name or version is invalid.');
  if (!GIT_SHA.test(identity.gitCommit) || !/^[1-9]\d{0,9}$/.test(identity.buildNumber)) throw new Error('Artifact provenance (commit/build number) is invalid.');
  if (!/^[0-9a-f]{64}$/.test(identity.sha256) || identity.sha256 !== sha256(bytes)) throw new Error('Artifact checksum does not match its bytes.');
}

/** In-memory repository enforcing the trust policy; used for tests and dry runs only. */
export class MockArtifactRepository implements ArtifactRepository {
  readonly kind = 'mock';
  private readonly store = new Map<string, { identity: ArtifactIdentity; bytes: Buffer }>();

  async publish(identity: ArtifactIdentity, bytes: Buffer, authorization: PublishAuthorization | undefined): Promise<{ location: string }> {
    validateIdentity(identity, bytes);
    if (!authorization || authorization.ownerApprovedSha256 !== identity.sha256) throw new Error('Publication requires explicit owner authorization for this exact artifact digest.');
    const key = `${identity.name}@${identity.version}`;
    if (this.store.has(key)) throw new Error(`${key} is immutable and already published.`);
    this.store.set(key, { identity: { ...identity }, bytes: Buffer.from(bytes) });
    return { location: `mock://${key}` };
  }

  async retrieve(name: string, version: string, expectedSha256: string): Promise<Buffer> {
    const entry = this.store.get(`${name}@${version}`);
    if (!entry) throw new Error('Artifact not found.');
    // Trust is decided by the digest obtained through a separate authenticated channel, never by the repository.
    if (sha256(entry.bytes) !== expectedSha256) throw new Error('Retrieved artifact failed checksum verification; it was discarded.');
    return Buffer.from(entry.bytes);
  }

  /** Test hook simulating repository-side tampering. */
  tamper(name: string, version: string): void {
    const entry = this.store.get(`${name}@${version}`);
    if (entry) entry.bytes = Buffer.concat([entry.bytes, Buffer.from('x')]);
  }
}

/**
 * Free, local filesystem artifact repository (artifact lifecycle without Nexus, which is paused/paid).
 * Same trust policy as the mock: identity validation, owner approval of the exact digest, immutable
 * coordinates, and digest verification on retrieval. Names and versions are validated so no path can
 * escape the root directory.
 */
export class LocalArtifactRepository implements ArtifactRepository {
  readonly kind = 'local';
  constructor(private readonly root: string) {}

  private paths(name: string, version: string) {
    if (!NAME.test(name) || !SEMVER.test(version)) throw new Error('Artifact name or version is invalid.');
    const dir = join(this.root, name, version);
    return { dir, data: join(dir, 'artifact.bin'), meta: join(dir, 'identity.json') };
  }

  async publish(identity: ArtifactIdentity, bytes: Buffer, authorization: PublishAuthorization | undefined): Promise<{ location: string }> {
    validateIdentity(identity, bytes);
    if (!authorization || authorization.ownerApprovedSha256 !== identity.sha256) throw new Error('Publication requires explicit owner authorization for this exact artifact digest.');
    const p = this.paths(identity.name, identity.version);
    if (existsSync(p.data)) throw new Error(`${identity.name}@${identity.version} is immutable and already published.`);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.data, bytes, { flag: 'wx' });
    writeFileSync(p.meta, JSON.stringify(identity, null, 2), { flag: 'wx' });
    if (sha256(readFileSync(p.data)) !== identity.sha256) throw new Error('Read-back verification failed after publish.');
    return { location: `local://${identity.name}@${identity.version}` };
  }

  async retrieve(name: string, version: string, expectedSha256: string): Promise<Buffer> {
    const p = this.paths(name, version);
    if (!existsSync(p.data)) throw new Error('Artifact not found.');
    const bytes = readFileSync(p.data);
    if (sha256(bytes) !== expectedSha256) throw new Error('Retrieved artifact failed checksum verification; it was discarded.');
    return bytes;
  }

  list(): Array<{ name: string; version: string }> {
    if (!existsSync(this.root)) return [];
    const out: Array<{ name: string; version: string }> = [];
    for (const name of readdirSync(this.root)) {
      if (!NAME.test(name)) continue;
      for (const version of readdirSync(join(this.root, name))) {
        if (SEMVER.test(version) && existsSync(join(this.root, name, version, 'artifact.bin'))) out.push({ name, version });
      }
    }
    return out;
  }
}

/**
 * Repository selection (D2.17). Nexus stays disabled; only the explicit, local-only
 * JARVIS_ARTIFACT_REPOSITORY=mock (memory) or =local with JARVIS_ARTIFACT_DIR (free filesystem store) select a repository. No endpoint or credential
 * variable can enable a live repository.
 */
export function createArtifactRepository(env: Record<string, string | undefined> = process.env): ArtifactRepository {
  const mode = env['JARVIS_ARTIFACT_REPOSITORY'];
  if (mode === 'mock') return new MockArtifactRepository();
  if (mode === 'local' && env['JARVIS_ARTIFACT_DIR']) return new LocalArtifactRepository(resolve(env['JARVIS_ARTIFACT_DIR']));
  return new DisabledArtifactRepository('nexus');
}
