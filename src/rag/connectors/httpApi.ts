/**
 * Read-only HTTP API connector.
 *
 * - GET only (there is no code path that sends another method).
 * - Base URL must be loopback or private-LAN (no public hosts), no credentials in the URL.
 * - Only allowlisted paths can be fetched; a pattern is an exact path or a prefix ending in "/*".
 *   Paths with "..", "//", backslashes or encoded dots/slashes are rejected.
 * - Redirects are refused (a redirect could leave the allowlist).
 * - Auth comes from an environment variable NAMED in the config (it must start with
 *   JARVIS_RAG_CONNECTOR_); the value is never stored, logged or returned.
 */
import { RagError } from '../types.js';
import { assertSelfHostedUrl } from '../stores/common.js';
import type { ConnectorConfig } from '../control.js';

export type HttpApiConfig = Extract<ConnectorConfig, { kind: 'http-api' }>;

const AUTH_ENV = /^JARVIS_RAG_CONNECTOR_[A-Z0-9_]{1,48}$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,40}$/;
const MAX_BYTES = 2 * 1024 * 1024;

export function normalizePath(path: string): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 300) throw new RagError('Connector paths must start with "/" and be at most 300 characters.', 'invalid_config');
  if (/[\\\u0000-\u001f]/.test(path) || path.includes('//')) throw new RagError('Connector path contains forbidden characters.', 'invalid_config');
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { throw new RagError('Connector path is not valid percent-encoding.', 'invalid_config'); }
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.') || /%2e|%2f|%5c/i.test(path)) throw new RagError('Connector path must not contain dot segments or encoded separators.', 'invalid_config');
  return path;
}

export function pathAllowed(allowed: string[], requestPath: string): boolean {
  let pathname: string;
  try { pathname = normalizePath(requestPath.split('?')[0]!); } catch { return false; }
  return allowed.some((pattern) => (pattern.endsWith('/*') ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern));
}

export function validateHttpConnector(input: unknown): HttpApiConfig {
  const c = input as Record<string, unknown>;
  if (!c || typeof c !== 'object') throw new RagError('Connector config must be an object.', 'invalid_config');
  const id = String(c.id ?? '');
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) throw new RagError('Connector id must be 1-40 lowercase letters, digits, hyphens or underscores.', 'invalid_config');
  const collection = String(c.collection ?? '');
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(collection)) throw new RagError('Connector collection is invalid.', 'invalid_config');
  const url = assertSelfHostedUrl(String(c.baseUrl ?? ''), 'HTTP connector');
  if (url.search) throw new RagError('Connector base URL must not contain a query string.', 'invalid_config');
  const allowedPaths = Array.isArray(c.allowedPaths) ? c.allowedPaths.map(String) : [];
  const paths = Array.isArray(c.paths) ? c.paths.map(String) : [];
  if (!allowedPaths.length) throw new RagError('At least one allowlisted path is required.', 'invalid_config');
  if (allowedPaths.length > 50 || paths.length > 50) throw new RagError('Too many connector paths (max 50).', 'invalid_config');
  for (const pattern of allowedPaths) normalizePath(pattern.endsWith('/*') ? pattern.slice(0, -1) : pattern.replace(/\*$/, ''));
  if (allowedPaths.some((p) => p.includes('*') && !p.endsWith('/*'))) throw new RagError('Wildcards are only allowed as a trailing "/*".', 'invalid_config');
  for (const p of paths) {
    normalizePath(p.split('?')[0]!);
    if (!pathAllowed(allowedPaths, p)) throw new RagError(`Sync path ${p} is not covered by the allowlist.`, 'invalid_config');
  }
  const authEnv = c.authEnv === undefined || c.authEnv === '' ? undefined : String(c.authEnv);
  if (authEnv && !AUTH_ENV.test(authEnv)) throw new RagError('authEnv must be an environment variable name starting with JARVIS_RAG_CONNECTOR_.', 'invalid_config');
  const authScheme = c.authScheme === 'header' ? 'header' : 'bearer';
  const authHeader = c.authHeader === undefined || c.authHeader === '' ? undefined : String(c.authHeader);
  if (authHeader && !HEADER_NAME.test(authHeader)) throw new RagError('authHeader is not a valid header name.', 'invalid_config');
  return { id, kind: 'http-api', collection, baseUrl: url.origin + url.pathname.replace(/\/$/, ''), allowedPaths, paths, authEnv, authScheme, authHeader };
}

export class HttpApiConnector {
  constructor(
    private readonly config: HttpApiConfig,
    private readonly options: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  ) {}

  /** GET one allowlisted path; anything outside the allowlist is rejected before any network call. */
  async get(path: string): Promise<{ text: string; contentType: string }> {
    if (!pathAllowed(this.config.allowedPaths, path)) throw new RagError(`Path ${path.slice(0, 80)} is not in the connector allowlist.`, 'forbidden_path');
    const headers: Record<string, string> = { Accept: 'application/json, text/plain, text/html, text/markdown;q=0.9' };
    if (this.config.authEnv) {
      const secret = (this.options.env ?? process.env)[this.config.authEnv];
      if (!secret) throw new RagError(`Connector auth variable ${this.config.authEnv} is not set.`, 'auth_missing');
      if (this.config.authScheme === 'header') headers[this.config.authHeader ?? 'X-API-Key'] = secret;
      else headers.Authorization = 'Bearer ' + secret;
    }
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(this.config.baseUrl + path, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
    } catch (error) {
      throw new RagError('Connector request failed: ' + (error instanceof Error ? error.message : 'network error'), 'connector_unreachable');
    }
    if (!response.ok) throw new RagError(`Connector request returned HTTP ${response.status}.`, 'connector_error');
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_BYTES) throw new RagError('Connector response exceeds 2 MB.', 'connector_error');
    const text = await response.text();
    if (text.length > MAX_BYTES) throw new RagError('Connector response exceeds 2 MB.', 'connector_error');
    return { text, contentType: response.headers.get('content-type') ?? '' };
  }

  async fetchAll(): Promise<Array<{ path: string; text: string; contentType: string }>> {
    const out: Array<{ path: string; text: string; contentType: string }> = [];
    for (const path of this.config.paths) out.push({ path, ...(await this.get(path)) });
    return out;
  }
}
