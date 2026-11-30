import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createCiProvider, DisabledCiProvider, JenkinsCiProvider, type JenkinsFetch } from '../src/release/ciProvider.js';
import { LocalArtifactRepository, createArtifactRepository, DisabledArtifactRepository } from '../src/release/artifactRepository.js';
import { publishBuildArtifact, retrieveVerifiedArtifact } from '../src/release/releasePipeline.js';

// TEST DATA: fake controller and tokens; no network is used.
const sha = 'b'.repeat(40);
const cfg = { baseUrl: 'https://jenkins.test/', user: 'u', apiToken: 'SECRET-TOKEN', job: 'jarvis', repository: 'ASAA1229/JARVIS' };
function fakeFetch(): JenkinsFetch {
  return async (url, init) => {
    const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => ({ ok: status < 400, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body });
    if (init?.method === 'POST' && url.includes('/buildWithParameters')) return res(201, {}, { location: 'https://jenkins.test/queue/item/7/' });
    if (url.includes('/queue/item/7/')) return res(200, { executable: { number: 12 } });
    if (url.endsWith('/job/jarvis/12/api/json')) return res(200, { url: 'https://jenkins.test/job/jarvis/12/', building: false, result: 'SUCCESS', actions: [{}, { lastBuiltRevision: { SHA1: sha } }] });
    if (url.endsWith('/job/jarvis/13/api/json')) return res(200, { url: 'https://jenkins.test/job/jarvis/13/', building: true });
    return res(404);
  };
}

test('Jenkins provider triggers, resolves and validates a build (simulated controller)', async () => {
  const provider = new JenkinsCiProvider(cfg, fakeFetch(), 2, 0);
  const { buildNumber } = await provider.triggerBuild({ GIT_COMMIT: sha });
  assert.equal(buildNumber, '12');
  const identity = await provider.getBuildIdentity('12');
  assert.equal(identity.gitCommit, sha);
  assert.equal(identity.repository, 'ASAA1229/JARVIS');
  await assert.rejects(provider.getBuildIdentity('13'), /not a finished successful build/);
  await assert.rejects(provider.getBuildIdentity('../x'), /numeric build number/);
});

test('Jenkins provider rejects insecure config and never leaks the token in errors', async () => {
  assert.throws(() => new JenkinsCiProvider({ ...cfg, baseUrl: 'http://jenkins.test' }), /HTTPS/);
  assert.throws(() => new JenkinsCiProvider({ ...cfg, baseUrl: 'https://a:b@jenkins.test' }), /credentials/);
  assert.throws(() => new JenkinsCiProvider({ ...cfg, job: '../evil' }), /job name/);
  const provider = new JenkinsCiProvider(cfg, fakeFetch(), 1, 0);
  const err = await provider.getBuildIdentity('99').catch((e: Error) => e);
  assert.ok(err instanceof Error && !err.message.includes('SECRET-TOKEN'));
});

test('Jenkins stays disabled by default; enabled only by flag plus complete configuration', () => {
  const full = { JENKINS_URL: 'https://jenkins.test', JENKINS_USER: 'u', JENKINS_API_TOKEN: 't', JENKINS_JOB: 'jarvis' };
  assert.ok(createCiProvider({}) instanceof DisabledCiProvider);
  assert.ok(createCiProvider(full) instanceof DisabledCiProvider);
  assert.ok(createCiProvider({ JARVIS_JENKINS_ENABLED: 'true', JENKINS_URL: full.JENKINS_URL }) instanceof DisabledCiProvider);
  assert.ok(createCiProvider({ ...full, JARVIS_JENKINS_ENABLED: 'true', JENKINS_URL: 'http://remote.test' }) instanceof DisabledCiProvider);
  assert.ok(createCiProvider({ ...full, JARVIS_JENKINS_ENABLED: 'true' }) instanceof JenkinsCiProvider);
});

test('local artifact lifecycle: approval required, immutable, verified and traversal-safe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-artifacts-'));
  const repo = new LocalArtifactRepository(dir);
  const bytes = Buffer.from('TEST DATA build output');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const ci = { kind: 'mock' as const, enabled: true, getBuildIdentity: async () => ({ gitCommit: sha, buildNumber: '5', runUrl: 'https://ci.test/5/', repository: 'ASAA1229/JARVIS' }), triggerBuild: async () => ({ buildNumber: '5' }) };
  await assert.rejects(publishBuildArtifact(ci, repo, { buildNumber: '5', name: 'jarvis', version: '1.0.0', bytes }), /explicit owner authorization/);
  const published = await publishBuildArtifact(ci, repo, { buildNumber: '5', name: 'jarvis', version: '1.0.0', bytes, ownerApprovedSha256: digest });
  assert.equal(published.location, 'local://jarvis@1.0.0');
  await assert.rejects(publishBuildArtifact(ci, repo, { buildNumber: '5', name: 'jarvis', version: '1.0.0', bytes, ownerApprovedSha256: digest }), /immutable/);
  assert.deepEqual(await retrieveVerifiedArtifact(repo, 'jarvis', '1.0.0', digest), bytes);
  await assert.rejects(retrieveVerifiedArtifact(repo, 'jarvis', '1.0.0', 'c'.repeat(64)), /checksum/);
  writeFileSync(join(dir, 'jarvis', '1.0.0', 'artifact.bin'), 'tampered');
  await assert.rejects(retrieveVerifiedArtifact(repo, 'jarvis', '1.0.0', digest), /checksum/);
  await assert.rejects(repo.retrieve('../x', '1.0.0', digest), /invalid/);
  assert.deepEqual(repo.list(), [{ name: 'jarvis', version: '1.0.0' }]);
  assert.match(readFileSync(join(dir, 'jarvis', '1.0.0', 'identity.json'), 'utf8'), /buildNumber/);
});

test('artifact repository selection: Nexus never enabled; local needs an explicit directory', () => {
  assert.ok(createArtifactRepository({ NEXUS_URL: 'https://nexus.test' }) instanceof DisabledArtifactRepository);
  assert.ok(createArtifactRepository({ JARVIS_ARTIFACT_REPOSITORY: 'local' }) instanceof DisabledArtifactRepository);
  assert.equal(createArtifactRepository({ JARVIS_ARTIFACT_REPOSITORY: 'local', JARVIS_ARTIFACT_DIR: tmpdir() }).kind, 'local');
});
