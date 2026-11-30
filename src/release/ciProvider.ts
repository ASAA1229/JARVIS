/**
 * CI provider boundary (Jenkins build-to-manifest handoff, JARVIS-GAP-023).
 *
 * Jenkins is disabled by default and fail-closed: only JARVIS_JENKINS_ENABLED=true plus complete
 * explicit configuration enables it; Jenkins-looking variables alone never do. Build identity is accepted only when it is complete
 * and explicit; release coordinates (customer/product/version/release) are never inferred
 * from branch names or artifact paths, as the operations guide requires.
 */
export interface CiBuildIdentity {
  gitCommit: string;
  buildNumber: string;
  runUrl: string;
  repository: string;
}

export interface CiProvider {
  /** 'jenkins' is always the disabled boundary; 'mock' is a local in-memory implementation. */
  readonly kind: 'jenkins' | 'mock';
  readonly enabled: boolean;
  /** Read the immutable identity of a finished build. Disabled: always refuses. */
  getBuildIdentity(buildNumber: string): Promise<CiBuildIdentity>;
  /** Trigger a build. Disabled: always refuses. */
  triggerBuild(parameters: Record<string, string>): Promise<{ buildNumber: string }>;
}

export class CiIntegrationDisabledError extends Error {
  constructor(action: string) {
    super(`Jenkins integration is not enabled (${action}): an approved controller, pipeline definition, credentials and trust policy are required. Nothing was contacted.`);
  }
}

export class DisabledCiProvider implements CiProvider {
  readonly kind = 'jenkins' as const;
  readonly enabled = false as const;
  async getBuildIdentity(): Promise<CiBuildIdentity> { throw new CiIntegrationDisabledError('getBuildIdentity'); }
  async triggerBuild(): Promise<{ buildNumber: string }> { throw new CiIntegrationDisabledError('triggerBuild'); }
}

/**
 * Local, deterministic CI provider for development and dry runs (D2.16). It performs no network
 * or process access: "triggering" a build records an immutable identity from explicitly supplied
 * commit/repository parameters. It exists so the build-to-manifest handoff can be exercised
 * without a Jenkins controller; it is never a substitute for a real approved controller.
 */
export class MockCiProvider implements CiProvider {
  readonly kind = 'mock' as const;
  readonly enabled = true;
  private readonly builds = new Map<string, CiBuildIdentity>();
  private next = 1;

  async getBuildIdentity(buildNumber: string): Promise<CiBuildIdentity> {
    const identity = this.builds.get(buildNumber);
    if (!identity) throw new Error(`Mock CI has no build ${buildNumber}.`);
    return { ...identity };
  }

  async triggerBuild(parameters: Record<string, string>): Promise<{ buildNumber: string }> {
    const buildNumber = String(this.next);
    const identity = validateBuildIdentity({
      gitCommit: parameters['GIT_COMMIT'],
      repository: parameters['REPOSITORY'],
      buildNumber,
      runUrl: `http://localhost/mock-ci/job/${buildNumber}/`,
    });
    this.next += 1;
    this.builds.set(buildNumber, identity);
    return { buildNumber };
  }
}

/**
 * Real Jenkins REST provider (JARVIS-GAP-023). NOT_YET_AVAILABLE for live use: it needs an approved
 * controller URL, user and API token. It is only constructed when JARVIS_JENKINS_ENABLED=true AND
 * JENKINS_URL, JENKINS_USER, JENKINS_API_TOKEN and JENKINS_JOB are all present; the HTTP client is
 * injectable so tests never touch the network. The token is never included in errors.
 */
export interface JenkinsConfig { baseUrl: string; user: string; apiToken: string; job: string; repository: string }
export type JenkinsFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

const JOB = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export class JenkinsCiProvider implements CiProvider {
  readonly kind = 'jenkins' as const;
  readonly enabled = true as const;
  private readonly base: URL;
  private readonly auth: string;
  constructor(private readonly config: JenkinsConfig, private readonly fetchImpl: JenkinsFetch = fetch as unknown as JenkinsFetch, private readonly pollAttempts = 30, private readonly pollDelayMs = 1000) {
    this.base = new URL(config.baseUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname);
    if (this.base.protocol !== 'https:' && !(this.base.protocol === 'http:' && loopback)) throw new Error('Jenkins URL must use HTTPS (HTTP only for loopback).');
    if (this.base.username || this.base.password || this.base.search || this.base.hash) throw new Error('Jenkins URL must not contain credentials, query or fragment.');
    if (!JOB.test(config.job)) throw new Error('Jenkins job name is invalid.');
    if (!config.user || !config.apiToken) throw new Error('Jenkins user and API token are required.');
    this.auth = 'Basic ' + Buffer.from(config.user + ':' + config.apiToken).toString('base64');
  }

  private url(path: string): string {
    return new URL(path, this.base.toString().replace(/\/?$/, '/')).toString();
  }

  private async call(path: string, method = 'GET') {
    const response = await this.fetchImpl(this.url(path), { method, headers: { Authorization: this.auth }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Jenkins request failed with HTTP ' + response.status + '.');
    return response;
  }

  async triggerBuild(parameters: Record<string, string>): Promise<{ buildNumber: string }> {
    const query = new URLSearchParams(parameters).toString();
    const queued = await this.call('job/' + this.config.job + '/buildWithParameters?' + query, 'POST');
    const location = queued.headers.get('location');
    const match = location ? /\/queue\/item\/(\d+)\/?$/.exec(new URL(location, this.base).pathname) : null;
    if (!match) throw new Error('Jenkins did not return a queue item.');
    for (let i = 0; i < this.pollAttempts; i += 1) {
      const item = await (await this.call('queue/item/' + match[1] + '/api/json')).json() as { executable?: { number?: number }; cancelled?: boolean };
      if (item.cancelled) throw new Error('Jenkins build was cancelled in the queue.');
      if (item.executable?.number) return { buildNumber: String(item.executable.number) };
      if (this.pollDelayMs > 0) await new Promise((r) => setTimeout(r, this.pollDelayMs));
    }
    throw new Error('Jenkins build did not start in time.');
  }

  async getBuildIdentity(buildNumber: string): Promise<CiBuildIdentity> {
    if (!/^[1-9]\d{0,9}$/.test(buildNumber)) throw new Error('Build identity requires a positive numeric build number.');
    const build = await (await this.call('job/' + this.config.job + '/' + buildNumber + '/api/json')).json() as { url?: string; building?: boolean; result?: string; actions?: Array<{ lastBuiltRevision?: { SHA1?: string } }> };
    if (build.building || build.result !== 'SUCCESS') throw new Error('Jenkins build ' + buildNumber + ' is not a finished successful build.');
    const gitCommit = build.actions?.find((a) => a.lastBuiltRevision?.SHA1)?.lastBuiltRevision?.SHA1;
    return validateBuildIdentity({ gitCommit, buildNumber, runUrl: build.url, repository: this.config.repository });
  }
}

/** Provider selection: disabled unless explicitly and completely configured (flag + all settings). */
export function createCiProvider(env: Record<string, string | undefined> = process.env, fetchImpl?: JenkinsFetch): CiProvider {
  if (env['JARVIS_CI_PROVIDER'] === 'mock') return new MockCiProvider();
  const { JENKINS_URL: url, JENKINS_USER: user, JENKINS_API_TOKEN: apiToken, JENKINS_JOB: job } = env;
  if (env['JARVIS_JENKINS_ENABLED'] === 'true' && url && user && apiToken && job) {
    try { return new JenkinsCiProvider({ baseUrl: url, user, apiToken, job, repository: env['JARVIS_JENKINS_REPOSITORY'] ?? '' }, fetchImpl); } catch { return new DisabledCiProvider(); }
  }
  return new DisabledCiProvider();
}

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Strict validation of a build identity supplied by a CI system. Throws on anything incomplete or ambiguous. */
export function validateBuildIdentity(identity: Partial<CiBuildIdentity>): CiBuildIdentity {
  if (!/^[0-9a-f]{40}$/.test(identity.gitCommit ?? '')) throw new Error('Build identity requires the full 40-character Git commit.');
  if (!/^[1-9]\d{0,9}$/.test(identity.buildNumber ?? '')) throw new Error('Build identity requires a positive numeric build number.');
  let url: URL;
  try { url = new URL(identity.runUrl ?? ''); } catch { throw new Error('Build identity requires a valid run URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Run URL must be http(s) without credentials, query or fragment.');
  if (!REPOSITORY.test(identity.repository ?? '')) throw new Error('Build identity requires an explicit owner/repository.');
  return { gitCommit: identity.gitCommit!, buildNumber: identity.buildNumber!, runUrl: url.toString(), repository: identity.repository! };
}

export interface ReleaseCoordinates { customer: string; product: string; version: string; release: string }

/**
 * Manifest inputs come only from explicitly supplied coordinates. A branch name or artifact
 * path is never a source: passing coordinates that merely echo the branch is rejected.
 */
export function manifestInputs(identity: CiBuildIdentity, coordinates: Partial<ReleaseCoordinates> | undefined, branch?: string): CiBuildIdentity & ReleaseCoordinates {
  const verified = validateBuildIdentity(identity);
  if (!coordinates) throw new Error('Authoritative release coordinates (customer, product, version, release) must be supplied; they are never inferred.');
  for (const key of ['customer', 'product', 'version', 'release'] as const) {
    const value = coordinates[key];
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new Error(`Release coordinate "${key}" is missing or invalid.`);
    if (branch && value.toLowerCase() === branch.toLowerCase().replace(/^origin\//, '')) throw new Error(`Release coordinate "${key}" must not be derived from the branch name.`);
  }
  return { ...verified, ...(coordinates as ReleaseCoordinates) };
}
