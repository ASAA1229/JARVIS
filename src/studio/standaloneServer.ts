import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { join, resolve, sep } from 'node:path';
import { AIProviderError } from '../ai/aiProvider.js';
import { OllamaProvider } from '../ai/ollamaProvider.js';
import { AuditLogger } from '../audit/audit.js';
import { SiteAiGateway } from '../gateway/siteAiGateway.js';
import { SiteClientStore } from '../gateway/siteClientStore.js';
import { isStudioStaticPath, serveStudioStatic } from '../server/studioRoutes.js';
import { StudioOwnerAuth } from './standaloneAuth.js';

const SESSION_COOKIE = 'jarvis_studio_session';
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 20;
const MAX_BODY_BYTES = 64 * 1024;
const CHAT_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const API_KEY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
const STATIC_ROOT = resolve(process.cwd(), 'src', 'studio', 'standalone');
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

interface StudioSession {
  expiresAt: number;
}

interface ServerOptions {
  host: string;
  port: number;
  apiHost: string;
  apiPort: number;
  corePort: number;
  allowedHosts: string[];
  ollamaUrl: string;
  ollamaModel: string;
  authPath: string;
  keyPath: string;
  auditPath: string;
  tls?: { key: Buffer; cert: Buffer };
}

function readPort(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a TCP port from 1 through 65535.`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a TCP port from 1 through 65535.`);
  return port;
}

function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host.toLowerCase() === 'localhost';
}

function getOptions(env: NodeJS.ProcessEnv): ServerOptions {
  const host = env['JARVIS_STUDIO_HOST']?.trim() || '127.0.0.1';
  const apiHost = env['JARVIS_STUDIO_API_HOST']?.trim() || host;
  const port = readPort('JARVIS_STUDIO_PORT', env['JARVIS_STUDIO_PORT'], 54403);
  const apiPort = readPort('JARVIS_STUDIO_API_PORT', env['JARVIS_STUDIO_API_PORT'], 54404);
  const corePort = readPort('JARVIS_STUDIO_CORE_PORT', env['JARVIS_STUDIO_CORE_PORT'] ?? env['PORT'], 3000);
  if (port === apiPort) throw new Error('JARVIS_STUDIO_PORT and JARVIS_STUDIO_API_PORT must be different.');
  if (port === corePort) throw new Error('JARVIS_STUDIO_PORT must be different from JARVIS_STUDIO_CORE_PORT.');
  if (apiPort === corePort) throw new Error('JARVIS_STUDIO_API_PORT must be different from JARVIS_STUDIO_CORE_PORT.');

  const certPath = env['JARVIS_STUDIO_TLS_CERT']?.trim();
  const keyPath = env['JARVIS_STUDIO_TLS_KEY']?.trim();
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both JARVIS_STUDIO_TLS_CERT and JARVIS_STUDIO_TLS_KEY, or neither.');
  const tls = certPath && keyPath
    ? { cert: readFileSync(certPath), key: readFileSync(keyPath) }
    : undefined;
  if ((!isLoopback(host) || !isLoopback(apiHost)) && !tls) {
    throw new Error('Studio listeners bound to a non-loopback address require TLS certificate and key files.');
  }

  const configuredAllowedHosts = env['JARVIS_STUDIO_ALLOWED_HOSTS']?.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const allowedHosts = configuredAllowedHosts?.length ? configuredAllowedHosts : isLoopback(host) ? ['127.0.0.1', 'localhost', '::1'] : [];
  if (!allowedHosts.length) throw new Error('Set JARVIS_STUDIO_ALLOWED_HOSTS when JARVIS_STUDIO_HOST is non-loopback.');

  const ollamaUrl = (env['OLLAMA_URL']?.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  let parsedOllamaUrl: URL;
  try { parsedOllamaUrl = new URL(ollamaUrl); } catch { throw new Error('OLLAMA_URL must be an absolute local HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(parsedOllamaUrl.protocol) || !isLoopback(parsedOllamaUrl.hostname)) {
    throw new Error('Standalone Studio only connects to a loopback Ollama URL.');
  }
  if (parsedOllamaUrl.pathname !== '/' || parsedOllamaUrl.username || parsedOllamaUrl.password ||
      parsedOllamaUrl.search || parsedOllamaUrl.hash) {
    throw new Error('OLLAMA_URL must not contain a path, credentials, query or fragment.');
  }

  return {
    host, port, apiHost, apiPort, corePort, allowedHosts, ollamaUrl: parsedOllamaUrl.origin,
    ollamaModel: env['OLLAMA_MODEL']?.trim() || 'llama3.2:latest',
    authPath: env['JARVIS_STUDIO_AUTH_PATH']?.trim() || './data/studio-owner.json',
    keyPath: env['JARVIS_STUDIO_KEYS_PATH']?.trim() || './data/studio-site-clients.json',
    auditPath: env['JARVIS_STUDIO_AUDIT_PATH']?.trim() || './data/studio-gateway-audit.log',
    ...(tls ? { tls } : {}),
  };
}

function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(type)) return null;
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function cookieValue(req: IncomingMessage): string | undefined {
  const cookie = req.headers.cookie;
  if (typeof cookie !== 'string') return undefined;
  for (const part of cookie.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === SESSION_COOKIE) return value.join('=');
  }
  return undefined;
}

function clientAddress(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade',
]);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class StandaloneStudioServer {
  private readonly options: ServerOptions;
  private readonly auth: StudioOwnerAuth;
  private readonly setupToken?: string;
  private readonly sessions = new Map<string, StudioSession>();
  private readonly loginFailures = new Map<string, number[]>();
  private readonly clients: SiteClientStore;
  private readonly gateway: SiteAiGateway;
  private server?: Server | HttpsServer;

  constructor(setupTokenOverride?: string) {
    this.options = getOptions(process.env);
    this.auth = new StudioOwnerAuth(this.options.authPath);
    this.setupToken = this.auth.isConfigured() ? undefined : setupTokenOverride ?? randomBytes(32).toString('base64url');
    this.clients = new SiteClientStore(this.options.keyPath);
    this.gateway = new SiteAiGateway({
      host: this.options.apiHost,
      ...(this.options.tls ? { tls: this.options.tls } : {}),
      store: this.clients,
      audit: new AuditLogger(this.options.auditPath),
      modelEndpoint: () => ({
        id: 'studio-local-ollama',
        baseUrl: this.options.ollamaUrl + '/v1',
        model: this.options.ollamaModel,
        format: 'openai',
      }),
    });
    if (!existsSync(STATIC_ROOT)) throw new Error(`Studio web assets are missing at ${STATIC_ROOT}.`);
  }

  async start(): Promise<void> {
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      if (!this.setSecurityHeaders(req, res)) return;
      void this.handle(req, res).catch((error: unknown) => {
        console.error('[Studio] Request failed:', error instanceof Error ? error.name : 'Unknown error');
        if (!res.headersSent) json(res, 500, { error: 'Studio request could not be completed.' });
        else res.destroy();
      });
    };
    this.server = this.options.tls
      ? createHttpsServer(this.options.tls, handler)
      : createServer(handler);
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.options.port, this.options.host, () => {
        this.server!.off('error', reject);
        resolve();
      });
    });
    try {
      await this.gateway.start(this.options.apiPort);
    } catch (error) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
      this.server = undefined;
      throw error;
    }
    console.log(`JARVIS Studio is listening at ${this.origin()}/studio/`);
    console.log(`Studio API requests proxy to http://127.0.0.1:${this.options.corePort} (loopback only).`);
    console.log(`Studio text API is listening at ${this.origin(this.options.apiPort)}/v1`);
    if (this.setupToken) console.log(`One-time Studio setup code: ${this.setupToken}`);
  }

  async stop(): Promise<void> {
    await this.gateway.stop();
    if (!this.server?.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((error) => error ? reject(error) : resolve());
    });
  }

  private origin(port = this.options.port): string {
    return `${this.options.tls ? 'https' : 'http'}://${this.options.allowedHosts[0]}:${port}`;
  }

  private apiBaseUrl(req: IncomingMessage): string {
    const url = new URL(`${this.options.tls ? 'https' : 'http'}://${req.headers.host}`);
    url.port = String(this.options.apiPort);
    url.pathname = '/v1';
    return url.toString().replace(/\/$/, '');
  }

  private setSecurityHeaders(req: IncomingMessage, res: ServerResponse): boolean {
    const host = req.headers.host ?? '';
    let hostname = '';
    try { hostname = new URL(`http://${host}`).hostname.toLowerCase(); } catch { /* rejected below */ }
    if (!this.options.allowedHosts.includes(hostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Host not allowed');
      return false;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (this.options.tls) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    return true;
  }

  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (typeof origin !== 'string') return false;
    try {
      const parsed = new URL(origin);
      const expectedProtocol = this.options.tls ? 'https:' : 'http:';
      return parsed.protocol === expectedProtocol && parsed.host === req.headers.host;
    } catch {
      return false;
    }
  }

  private allowLoginAttempt(address: string): boolean {
    const now = Date.now();
    const recent = (this.loginFailures.get(address) ?? []).filter((timestamp) => timestamp > now - 15 * 60_000);
    if (this.loginFailures.size > 1000) this.loginFailures.clear();
    this.loginFailures.set(address, recent);
    return recent.length < 5;
  }

  private recordLoginFailure(address: string): void {
    const failures = this.loginFailures.get(address) ?? [];
    if (this.loginFailures.size > 1000) this.loginFailures.clear();
    failures.push(Date.now());
    this.loginFailures.set(address, failures);
  }

  private createSession(res: ServerResponse): boolean {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) return false;
    const sessionId = randomBytes(32).toString('base64url');
    this.sessions.set(sessionId, { expiresAt: now + SESSION_LIFETIME_MS });
    const secure = this.options.tls ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${secure}`);
    return true;
  }

  private isAuthenticated(req: IncomingMessage): boolean {
    const sessionId = cookieValue(req);
    if (!sessionId) return false;
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `${this.options.tls ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';
    const path = url.pathname;
    if (isStudioStaticPath(path)) {
      if (!isLoopback(this.options.host)) return json(res, 403, { error: 'The owner Studio is available only on a loopback listener.' });
      if (method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' });
        res.end();
        return;
      }
      return serveStudioStatic(url, res);
    }
    if (method === 'GET' && path === '/deviceCrypto.js') {
      if (!isLoopback(this.options.host)) return json(res, 403, { error: 'The owner Studio is available only on a loopback listener.' });
      return this.proxyCore(req, res);
    }
    if (path.startsWith('/api/')) {
      if (path !== '/api/standalone-studio' && !path.startsWith('/api/standalone-studio/')) {
        return this.proxyCore(req, res);
      }
      url.pathname = '/api/studio' + path.slice('/api/standalone-studio'.length);
      if (method === 'GET' && url.pathname === '/api/studio/auth/status') {
        return json(res, 200, { setupRequired: !this.auth.isConfigured() });
      }
      if (method === 'GET' && url.pathname === '/api/studio/auth/session') {
        return json(res, 200, { authenticated: this.isAuthenticated(req) });
      }

      if (method === 'POST' && ['/api/studio/auth/setup', '/api/studio/auth/login', '/api/studio/auth/logout'].includes(url.pathname) && !this.originAllowed(req)) {
        return json(res, 403, { error: 'Request origin is not allowed.' });
      }

      if (method === 'POST' && url.pathname === '/api/studio/auth/setup') {
        if (!this.setupToken || this.auth.isConfigured()) return json(res, 409, { error: 'Studio owner account is already configured.' });
        const body = await readJson(req);
        if (!body) return json(res, 400, { error: 'Expected a JSON body.' });
        if (!safeEqualText(String(body['setupCode'] ?? ''), this.setupToken)) return json(res, 401, { error: 'Setup code is invalid.' });
        if (typeof body['password'] !== 'string') return json(res, 400, { error: 'Password is required.' });
        try {
          this.auth.setup(body['password']);
          if (!this.createSession(res)) return json(res, 429, { error: 'The maximum number of Studio sessions is active.' });
          return json(res, 201, { authenticated: true });
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : 'Account setup failed.' });
        }
      }

      if (method === 'POST' && url.pathname === '/api/studio/auth/login') {
        const address = clientAddress(req);
        if (!this.allowLoginAttempt(address)) return json(res, 429, { error: 'Too many sign-in attempts. Try again in 15 minutes.' });
        const body = await readJson(req);
        if (!body || typeof body['password'] !== 'string') return json(res, 400, { error: 'Password is required.' });
        if (!this.auth.verify(body['password'])) {
          this.recordLoginFailure(address);
          return json(res, 401, { error: 'Password is incorrect.' });
        }
        this.loginFailures.delete(address);
        if (!this.createSession(res)) return json(res, 429, { error: 'The maximum number of Studio sessions is active.' });
        return json(res, 200, { authenticated: true });
      }

      if (method === 'POST' && url.pathname === '/api/studio/auth/logout') {
        const sessionId = cookieValue(req);
        if (sessionId) this.sessions.delete(sessionId);
        const secure = this.options.tls ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
        return json(res, 200, { authenticated: false });
      }

      if (!this.isAuthenticated(req)) return json(res, 401, { error: 'Sign in to JARVIS Studio.' });

      if (method === 'GET' && url.pathname === '/api/studio/config') {
        return json(res, 200, {
          apiBaseUrl: this.apiBaseUrl(req),
          model: this.options.ollamaModel,
        });
      }

      if (method === 'GET' && url.pathname === '/api/studio/keys') {
        return json(res, 200, { clients: this.clients.list() });
      }

      if (method === 'POST' && url.pathname === '/api/studio/keys') {
        if (!this.originAllowed(req)) return json(res, 403, { error: 'Request origin is not allowed.' });
        const body = await readJson(req);
        if (!body || typeof body['name'] !== 'string') return json(res, 400, { error: 'A key name is required.' });
        const name = body['name'].trim().toLowerCase();
        if (!API_KEY_NAME_PATTERN.test(name)) return json(res, 400, { error: 'Use 2-48 lowercase letters, digits or hyphens for the key name.' });
        try {
          const created = this.clients.create(name);
          return json(res, 201, { client: created.client, apiKey: created.apiKey, apiBaseUrl: this.apiBaseUrl(req) });
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : 'Could not create API key.' });
        }
      }

      const keyMatch = /^\/api\/studio\/keys\/([a-f0-9]{12})$/.exec(url.pathname);
      if (method === 'DELETE' && keyMatch) {
        if (!this.originAllowed(req)) return json(res, 403, { error: 'Request origin is not allowed.' });
        try {
          return json(res, 200, { client: this.clients.revoke(keyMatch[1]!) });
        } catch (error) {
          return json(res, 404, { error: error instanceof Error ? error.message : 'Could not revoke API key.' });
        }
      }

      if (method === 'POST' && url.pathname === '/api/studio/chat') {
        if (!this.originAllowed(req)) return json(res, 403, { error: 'Request origin is not allowed.' });
        const body = await readJson(req);
        if (!body || !Array.isArray(body['messages']) || body['messages'].length < 1 || body['messages'].length > 20) {
          return json(res, 400, { error: 'Messages must contain 1-20 conversation turns.' });
        }
        let totalChars = 0;
        const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
        for (const raw of body['messages']) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json(res, 400, { error: 'Each message must be an object.' });
          const item = raw as Record<string, unknown>;
          if (!['user', 'assistant'].includes(item['role'] as string) || typeof item['content'] !== 'string' ||
              !item['content'].trim() || item['content'].length > 16_000) {
            return json(res, 400, { error: 'Messages must have a user or assistant role and 1-16000 characters.' });
          }
          totalChars += item['content'].length;
          if (totalChars > 48_000) return json(res, 413, { error: 'Conversation exceeds the 48000-character limit.' });
          messages.push({ role: item['role'] as 'user' | 'assistant', content: item['content'] });
        }
        if (!messages.some((item) => item.role === 'user')) return json(res, 400, { error: 'At least one user message is required.' });
        const model = typeof body['model'] === 'string' && CHAT_MODEL_PATTERN.test(body['model'])
          ? body['model']
          : this.options.ollamaModel;
        try {
          const provider = new OllamaProvider({ baseUrl: this.options.ollamaUrl, model });
          const reply = await provider.chat(messages);
          return json(res, 200, { reply, model });
        } catch (error) {
          if (!(error instanceof AIProviderError)) throw error;
          if (error.kind === 'timeout') return json(res, 502, { error: 'Local model request timed out.' });
          if (error.kind === 'http_error' || error.kind === 'rate_limited') {
            return json(res, 502, { error: `Local model request failed with HTTP ${error.status ?? 502}.` });
          }
          if (error.kind === 'invalid_response') return json(res, 502, { error: 'Local model returned an invalid response.' });
          return json(res, 502, { error: 'Local model service is unavailable.' });
        }
      }
      return json(res, 404, { error: 'Studio API route not found.' });
    }

    if (method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' });
      res.end();
      return;
    }
    if (method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' });
      res.end();
      return;
    }
    return this.serveStatic(path, res);
  }

  private proxyCore(req: IncomingMessage, res: ServerResponse): void {
    if (!isLoopback(this.options.host)) return json(res, 403, { error: 'Core Studio API proxying is available only on a loopback listener.' });
    if (MUTATING_METHODS.has((req.method ?? 'GET').toUpperCase()) && !this.originAllowed(req)) {
      return json(res, 403, { error: 'Request origin is not allowed.' });
    }

    const connectionTokens = new Set(
      (typeof req.headers.connection === 'string' ? req.headers.connection : '')
        .split(',').map((header) => header.trim().toLowerCase()).filter(Boolean),
    );
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const normalized = name.toLowerCase();
      if (value !== undefined && !HOP_BY_HOP_HEADERS.has(normalized) && !connectionTokens.has(normalized)) {
        headers[name] = value;
      }
    }
    headers['host'] = `127.0.0.1:${this.options.corePort}`;

    let clientDisconnected = false;
    const upstream = httpRequest({
      hostname: '127.0.0.1',
      port: this.options.corePort,
      method: req.method,
      path: req.url ?? '/',
      headers,
    }, (upstreamResponse) => {
      const responseHeaders: OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        const normalized = name.toLowerCase();
        if (value !== undefined && !HOP_BY_HOP_HEADERS.has(normalized)) responseHeaders[name] = value;
      }
      res.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
      upstreamResponse.on('error', (error) => {
        console.error('[Studio proxy] Core response failed:', error.message);
        res.destroy(error);
      });
      upstreamResponse.pipe(res);
    });

    upstream.on('error', (error) => {
      if (clientDisconnected) return;
      console.error('[Studio proxy] Core request failed:', error.message);
      if (!res.headersSent) json(res, 502, { error: 'JARVIS Core is unavailable for Studio requests.' });
      else res.destroy(error);
    });
    req.on('aborted', () => {
      clientDisconnected = true;
      upstream.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        upstream.destroy();
      }
    });
    req.pipe(upstream);
  }

  private serveStatic(path: string, res: ServerResponse): void {
    if (path !== '/standalone' && path !== '/standalone/' && !path.startsWith('/standalone/')) {
      res.writeHead(404); res.end(); return;
    }
    const relativePath = path === '/standalone' || path === '/standalone/' ? 'index.html' : path.slice('/standalone/'.length);
    const segments = relativePath.split('/');
    if (!segments.every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part) && !part.includes('..'))) {
      res.writeHead(404); res.end(); return;
    }
    const extension = relativePath.slice(relativePath.lastIndexOf('.'));
    const contentType = CONTENT_TYPES[extension];
    const file = resolve(STATIC_ROOT, ...segments);
    if (!contentType || !file.startsWith(STATIC_ROOT + sep) || !existsSync(file)) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
  }
}
