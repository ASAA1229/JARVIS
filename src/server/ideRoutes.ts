/**
 * JARVIS for VS Code backend (E3:D4.20).
 *
 *   POST /api/ide/chat        IDE key only: streaming chat (SSE). Reuses the Studio context and rules.
 *   POST /api/ide/search      IDE key only: search approved episodes, memory and documents.
 *   GET  /api/ide/standards   IDE key only: list organization standards sources (?id=<id> reads one).
 *   GET  /api/ide/status      IDE key only: key scope and provider routing summary (no secrets).
 *   GET  /api/ide-keys                 owner session (DEVICE_MANAGE): list keys
 *   POST /api/ide-keys/create          owner session {name, requestsPerMinute?}: binds the key to the owner device
 *   POST /api/ide-keys/revoke          owner session {id}
 *
 * An IDE key is accepted ONLY by /api/ide/*. No other route (device API, approvals, gateway, Studio,
 * learning, owner panels) recognises it, and /api/ide/* ignores owner sessions. All /api/ide/* requests
 * must come from a loopback socket, are rate limited per key, and are audited without request content.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditLogger } from '../audit/audit.js';
import { AIProviderError, type AIChatOptions, type AIMessage, type AIProvider } from '../ai/aiProvider.js';
import { chatCompletion } from '../ai/providerClient.js';
import { OllamaProvider } from '../ai/ollamaProvider.js';
import { providerRouter } from '../ai/providerRouter.js';
import { Permission, type DeviceRecord } from '../core/types.js';
import type { EpisodeStore } from '../learning/episodeStore.js';
import { redactText } from '../learning/redaction.js';
import { ideEditorBlock, ideRules, IdeRequestError, parseIdeChatRequest, type ReferenceItem } from '../ide/ideChat.js';
import type { ChatPipeline, ModelHandle, ModelRequest } from '../pipeline/index.js';
import { IdeKeyStore, type PublicIdeKey } from '../ide/ideKeys.js';
import { listStandards, readStandard, standardsRoots, type StandardsRoots } from '../ide/standards.js';

export const IDE_PREFIX = '/api/ide/';
export const IDE_KEYS_PREFIX = '/api/ide-keys';
export const isIdePath = (pathname: string) => pathname.startsWith(IDE_PREFIX) || pathname === IDE_KEYS_PREFIX || pathname.startsWith(IDE_KEYS_PREFIX + '/');

const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const MAX_REQUEST_BYTES = 400 * 1024;
const MAX_REPLY_CHARS = 64_000;
const MAX_CONCURRENT_STREAMS = 2;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
let lastAuthFailureAudit = 0;

export interface IdeProviderHandle {
  provider: AIProvider;
  model: string;
  /** True for the loopback local provider. */
  local: boolean;
  report?: (ok: boolean) => void;
}

export interface IdeRouteContext {
  keys: IdeKeyStore;
  episodes: EpisodeStore | undefined;
  audit: Pick<AuditLogger, 'record'>;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  authorize(req: IncomingMessage, sessionId: string, path: string, body: unknown): { valid: boolean; device?: DeviceRecord; error?: string };
  json(res: ServerResponse, status: number, data: unknown): void;
  /** The shared reasoning pipeline (src/pipeline), the same instance Studio chat uses. */
  pipeline: ChatPipeline;
  persona(): string;
  /** Test seam; the default routes through providerRouter (local first, cloud only when the owner authorized it). */
  providerFactory?: (request: { model?: string; containsPrivateData: boolean }) => IdeProviderHandle | null;
  standardsRoots?: () => StandardsRoots;
}

/** Cloud providers have no streaming adapter yet: the full reply is yielded as one chunk. */
class CloudProvider implements AIProvider {
  readonly id: string;
  constructor(private readonly config: Parameters<typeof chatCompletion>[0]) { this.id = config.id; }
  get model() { return this.config.model; }
  async chat(messages: AIMessage[], options: AIChatOptions = {}, signal?: AbortSignal): Promise<string> {
    return chatCompletion(this.config, messages, options, signal ?? AbortSignal.timeout(120_000));
  }
  async *stream(messages: AIMessage[], options: AIChatOptions = {}, signal?: AbortSignal): AsyncIterable<string> {
    try { yield await this.chat(messages, options, signal); } catch (error) {
      throw error instanceof AIProviderError ? error : new AIProviderError('network');
    }
  }
  async healthCheck() { return { available: true, modelAvailable: true, model: this.config.model }; }
}

/** Local first. A paid cloud provider is chosen only when providerRouter says the owner authorized it. */
export function defaultIdeProvider(request: { model?: string; containsPrivateData: boolean }): IdeProviderHandle | null {
  const decision = providerRouter.route({ taskType: 'developer', containsPrivateData: request.containsPrivateData });
  const config = decision.provider;
  if (!config) return null;
  const report = (ok: boolean) => (ok ? providerRouter.reportSuccess(config.id) : providerRouter.reportFailure(config.id));
  if (config.local) {
    const model = request.model && MODEL_PATTERN.test(request.model) ? request.model : config.model;
    return {
      provider: new OllamaProvider({ baseUrl: config.baseUrl, model, ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}) }),
      model, local: true, report,
    };
  }
  return { provider: new CloudProvider(config), model: config.model, local: false, report };
}

const presentedKey = (req: IncomingMessage): string | undefined => {
  const direct = req.headers['x-jarvis-ide-key'];
  if (typeof direct === 'string') return direct.trim();
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return undefined;
};

const isLoopbackSocket = (req: IncomingMessage) => LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? '');
const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) + '…' : value);

export class IdeRoutes {
  private readonly activeStreams = new Map<string, number>();

  constructor(private readonly ctx: IdeRouteContext) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (url.pathname === IDE_KEYS_PREFIX || url.pathname.startsWith(IDE_KEYS_PREFIX + '/')) return this.manageKeys(req, res, url);
    return this.handleIde(req, res, url);
  }

  // ---------------- IDE key routes ----------------
  private async handleIde(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { ctx } = this;
    if (!isLoopbackSocket(req)) return ctx.json(res, 403, { error: 'The IDE API is loopback only' });
    const key = ctx.keys.authenticate(presentedKey(req));
    if (!key) {
      const now = Date.now();
      if (now - lastAuthFailureAudit > 10_000) { lastAuthFailureAudit = now; ctx.audit.record('IDE_AUTH_FAILED', {}); }
      return ctx.json(res, 401, { error: 'A valid IDE key is required' });
    }
    if (!ctx.keys.allow(key)) {
      ctx.audit.record('IDE_RATE_LIMITED', { keyId: key.id });
      res.setHeader('Retry-After', '60');
      return ctx.json(res, 429, { error: 'IDE rate limit exceeded' });
    }
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/api/ide/status') {
      const status = providerRouter.status();
      ctx.keys.recordUsage(key.id, true);
      return ctx.json(res, 200, {
        key: { id: key.id, name: key.name, scope: key.scope, deviceBound: Boolean(key.ownerDeviceId) },
        routingMode: status.mode,
        providers: status.providers.map((provider) => ({ id: provider.id, local: provider.local, available: provider.available })),
        episodesAvailable: Boolean(ctx.episodes),
      });
    }
    if (method === 'GET' && path === '/api/ide/standards') {
      const roots = (ctx.standardsRoots ?? (() => standardsRoots()))();
      const id = url.searchParams.get('id');
      ctx.keys.recordUsage(key.id, true);
      if (id === null) {
        ctx.audit.record('IDE_STANDARDS_LISTED', { keyId: key.id });
        return ctx.json(res, 200, { sources: listStandards(roots) });
      }
      const result = readStandard(roots, id);
      ctx.audit.record('IDE_STANDARDS_READ', { keyId: key.id, id, found: result.found });
      if (!result.found) return ctx.json(res, result.reason === 'unknown-id' ? 404 : 200, { found: false, id, reason: result.reason });
      return ctx.json(res, 200, result);
    }
    if (method === 'POST' && path === '/api/ide/search') return this.search(req, res, key);
    if (method === 'POST' && path === '/api/ide/chat') return this.chat(req, res, key);
    return ctx.json(res, 404, { error: 'Unknown IDE route' });
  }

  private async search(req: IncomingMessage, res: ServerResponse, key: PublicIdeKey): Promise<void> {
    const { ctx } = this;
    const body = await ctx.readJsonBody(req, 16 * 1024) as Record<string, unknown> | null;
    const query = body && typeof body === 'object' ? body['query'] : undefined;
    if (typeof query !== 'string' || !query.trim() || query.length > 2000) return ctx.json(res, 400, { error: 'query must be a non-empty string up to 2000 characters' });
    const limit = typeof body?.['limit'] === 'number' ? Math.min(Math.max(Math.floor(body['limit'] as number), 1), 10) : 5;
    const text = redactText(query.trim());
    const notices: string[] = [];
    const episodes = ctx.episodes
      ? ctx.episodes.search(text, limit).map((item) => ({ id: item.id, score: item.score, text: clip(redactText(item.text), 1500) }))
      : [];
    if (!ctx.episodes) notices.push('Encrypted episode storage is unavailable.');
    let reference: ReferenceItem[] = [];
    if (key.ownerDeviceId) {
      try { reference = (await ctx.pipeline.reference(text, { deviceId: key.ownerDeviceId })).map((item) => ({ label: item.label, content: item.content })).slice(0, 10); } catch { notices.push('Memory and document search failed.'); }
    } else notices.push('This key is not bound to an owner device, so memory and documents are not searched. Create the key in Studio to bind it.');
    ctx.keys.recordUsage(key.id, true);
    ctx.audit.record('IDE_SEARCH', { keyId: key.id, queryLength: text.length, episodes: episodes.length, reference: reference.length });
    return ctx.json(res, 200, { episodes, reference: reference.map((item) => ({ label: item.label, content: clip(redactText(item.content), 1500) })), notices });
  }

  private async chat(req: IncomingMessage, res: ServerResponse, key: PublicIdeKey): Promise<void> {
    const { ctx } = this;
    let request;
    try { request = parseIdeChatRequest(await ctx.readJsonBody(req, MAX_REQUEST_BYTES), MODEL_PATTERN); } catch (error) {
      ctx.keys.recordUsage(key.id, false);
      return ctx.json(res, 400, { error: error instanceof IdeRequestError ? error.message : 'Invalid request body' });
    }
    if ((this.activeStreams.get(key.id) ?? 0) >= MAX_CONCURRENT_STREAMS) return ctx.json(res, 429, { error: 'Too many replies are already streaming for this key' });

    // The same pipeline and memory service as Studio chat. Approved memory in the prompt makes it private
    // (local provider only), which the pipeline decides after retrieval.
    const models = (modelRequest: ModelRequest): ModelHandle[] => {
      const handle = (ctx.providerFactory ?? defaultIdeProvider)({ ...(request.model ? { model: request.model } : {}), containsPrivateData: modelRequest.containsPrivateData });
      return handle ? [{ id: handle.provider.id, model: handle.model, local: handle.local, stream: (messages, options, signal) => handle.provider.stream(messages, options, signal), report: handle.report }] : [];
    };
    const editor = ideEditorBlock(request.context);
    const controller = new AbortController();
    this.activeStreams.set(key.id, (this.activeStreams.get(key.id) ?? 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const sse = (event: string, data: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    let replyLength = 0;
    let failed = false;
    let stopped = false;
    let referenceItems = 0;
    let local = true;
    try {
      for await (const event of ctx.pipeline.run({
        text: request.text, conversationId: `ide:${key.id}`, source: 'ide', history: request.history,
        persona: [ctx.persona().trim(), ideRules(request)].filter(Boolean).join('\n\n'),
        ...(key.ownerDeviceId ? { deviceId: key.ownerDeviceId } : {}), ...(request.model ? { model: request.model } : {}),
        ...(editor ? { extraSystem: [editor] } : {}), temperature: 0.3,
        maxTokens: request.mode === 'chat' ? 768 : 2048,
      }, controller.signal, models)) {
        if (event.type === 'meta') {
          referenceItems = event.meta.sources.length; local = event.meta.local;
          sse('meta', { model: event.meta.model, local: event.meta.local, sources: event.meta.sources, intent: event.meta.intent, droppedContext: request.context.dropped });
        } else if (event.type === 'delta') {
          replyLength += event.text.length;
          sse('delta', { text: event.text });
        } else if (event.type === 'done') {
          stopped = event.stopped;
        } else {
          failed = true;
          sse('error', { error: `The model did not complete the reply (${event.kind}). Check that Ollama is running.` });
        }
      }
    } finally {
      const left = (this.activeStreams.get(key.id) ?? 1) - 1;
      if (left <= 0) this.activeStreams.delete(key.id); else this.activeStreams.set(key.id, left);
    }
    ctx.keys.recordUsage(key.id, !failed);
    ctx.audit.record('IDE_CHAT', {
      keyId: key.id, command: request.command ?? null, mode: request.mode, requestLength: request.text.length, responseLength: replyLength,
      referenceItems, contextFiles: request.context.files.length, local, stopped, failed,
    });
    if (!failed) sse('done', { stopped });
    if (!res.writableEnded) res.end();
  }

  // ---------------- owner key management ----------------
  private async manageKeys(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { ctx } = this;
    const sessionId = req.headers['x-session-id'];
    if (typeof sessionId !== 'string') return ctx.json(res, 401, { error: 'Missing authenticated device session' });
    const method = req.method ?? 'GET';
    const body = method === 'GET' ? undefined : await ctx.readJsonBody(req);
    if (method !== 'GET' && (!body || typeof body !== 'object' || Array.isArray(body))) return ctx.json(res, 400, { error: 'JSON body must be an object' });
    const auth = ctx.authorize(req, sessionId, url.pathname, body);
    if (!auth.valid || !auth.device) return ctx.json(res, 401, { error: auth.error || 'Signed request authentication failed' });
    const device = auth.device;
    if (!device.permissions.includes(Permission.DEVICE_MANAGE)) return ctx.json(res, 403, { error: 'IDE key management requires device-management permission' });
    const input = (body ?? {}) as Record<string, unknown>;
    if (method === 'GET' && url.pathname === IDE_KEYS_PREFIX) return ctx.json(res, 200, { keys: ctx.keys.list() });
    if (method === 'POST' && url.pathname === `${IDE_KEYS_PREFIX}/create`) {
      try {
        const rpm = input['requestsPerMinute'];
        const { key, ideKey } = ctx.keys.create(String(input['name'] ?? ''), { ...(typeof rpm === 'number' ? { requestsPerMinute: rpm } : {}), ownerDeviceId: device.id });
        ctx.audit.record('IDE_KEY_CREATED', { keyId: key.id, name: key.name }, device.id);
        return ctx.json(res, 201, { key, ideKey, notice: 'The key is shown once and is not stored in plaintext.' });
      } catch (error) {
        return ctx.json(res, 400, { error: error instanceof Error ? error.message : 'Key creation failed' });
      }
    }
    if (method === 'POST' && url.pathname === `${IDE_KEYS_PREFIX}/revoke`) {
      try {
        const key = ctx.keys.revoke(String(input['id'] ?? ''));
        ctx.audit.record('IDE_KEY_REVOKED', { keyId: key.id, name: key.name }, device.id);
        return ctx.json(res, 200, { key });
      } catch (error) {
        return ctx.json(res, 404, { error: error instanceof Error ? error.message : 'Key revoke failed' });
      }
    }
    return ctx.json(res, 404, { error: 'Unknown IDE key route' });
  }
}
