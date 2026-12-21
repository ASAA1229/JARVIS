/**
 * Local embeddings through Ollama's batch endpoint (POST /api/embed with `input: string[]`).
 *
 * - Default model nomic-embed-text (override with JARVIS_EMBED_MODEL).
 * - The base URL comes from the provider router's loopback Ollama provider; anything that is not
 *   loopback is refused, so chunk text is never sent to a remote or cloud embedding service.
 * - The model's presence is checked with GET /api/tags; when it is not pulled (or Ollama is down)
 *   the service reports `available: false` with a reason and callers fall back to keyword-only.
 * - Vectors are cached by sha256(model + text) in a bounded LRU, batched, and dimension-checked.
 */
import { resolveLocalEmbeddingEndpoint } from '../memory/semanticIndex.js';
import { sha256 } from './text.js';
import { isLocalModelHost } from '../ai/modelHosts.js';

export interface EmbeddingStatus {
  available: boolean;
  model: string;
  dimension?: number | undefined;
  reason?: string | undefined;
  baseUrl?: string | undefined;
}

export interface EmbeddingProvider {
  readonly model: string;
  status(force?: boolean): Promise<EmbeddingStatus>;
  /** Returns null when embeddings are unavailable (caller falls back to keyword-only). */
  embed(texts: string[], signal?: AbortSignal, kind?: EmbedKind): Promise<number[][] | null>;
}

export type EmbedKind = 'document' | 'query';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const BATCH_SIZE = 16;
const MAX_INPUT_CHARS = 8000;
const CACHE_LIMIT = 5000;
const RETRY_AFTER_MS = 30_000;

export interface OllamaEmbeddingOptions {
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Expected dimension; a response with another dimension is rejected. */
  expectedDimension?: number;
  now?: () => number;
}

export class OllamaEmbeddingService implements EmbeddingProvider {
  readonly model: string;
  private readonly baseUrl: string | null;
  private readonly embedUrl: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private expectedDim: number | undefined;
  private readonly cache = new Map<string, number[]>();
  private unavailable: { until: number; reason: string } | null = null;
  private statusCache: { at: number; value: EmbeddingStatus } | null = null;

  constructor(options: OllamaEmbeddingOptions = {}) {
    const env = process.env;
    this.model = options.model ?? env.JARVIS_EMBED_MODEL ?? 'nomic-embed-text';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(this.model)) throw new Error('Embedding model name is invalid.');
    // The embed endpoint always comes from the provider router (src/memory/semanticIndex), never a literal here.
    const endpoint = resolveLocalEmbeddingEndpoint(options.baseUrl ? { ...env, OLLAMA_URL: options.baseUrl } : env);
    if (options.baseUrl && !endpoint) OllamaEmbeddingService.checkLoopback(options.baseUrl);
    this.embedUrl = endpoint ? OllamaEmbeddingService.checkLoopback(endpoint.url) + new URL(endpoint.url).pathname : null;
    this.baseUrl = endpoint ? OllamaEmbeddingService.checkLoopback(endpoint.url) : null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.expectedDim = options.expectedDimension;
    this.now = options.now ?? Date.now;
  }

  private static checkLoopback(base: string): string {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || !isLocalModelHost(url.hostname) || url.username || url.password) {
      throw new Error('Embeddings must use a loopback (or JARVIS_AI_LOCAL_HOSTS) Ollama endpoint; remote or cloud embedding hosts are not allowed.');
    }
    return `${url.protocol}//${url.host}`;
  }

  /** Remember the dimension the vector index was built with. */
  setExpectedDimension(dim: number | undefined): void { this.expectedDim = dim; }

  private async post(url: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; json: unknown }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
    });
    const text = await readCapped(response);
    let json: unknown;
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    return { status: response.status, json };
  }

  async status(force = false): Promise<EmbeddingStatus> {
    if (!this.baseUrl) return { available: false, model: this.model, reason: 'No loopback Ollama provider is configured.' };
    if (!force && this.statusCache && this.now() - this.statusCache.at < 15_000) return this.statusCache.value;
    let value: EmbeddingStatus;
    try {
      const response = await this.fetchImpl(this.baseUrl + '/api/tags', { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const payload = JSON.parse(await readCapped(response)) as { models?: Array<{ name?: unknown; model?: unknown }> };
      const names = (payload.models ?? []).flatMap((m) => [m.name, m.model]).filter((n): n is string => typeof n === 'string');
      const present = names.some((name) => name === this.model || name === this.model + ':latest' || name.split(':')[0] === this.model.split(':')[0] && !this.model.includes(':'));
      value = present
        ? { available: true, model: this.model, baseUrl: this.baseUrl, ...(this.expectedDim ? { dimension: this.expectedDim } : {}) }
        : { available: false, model: this.model, baseUrl: this.baseUrl, reason: `Embedding model "${this.model}" is not pulled. Run: ollama pull ${this.model}` };
    } catch (error) {
      value = { available: false, model: this.model, baseUrl: this.baseUrl, reason: 'Ollama is not reachable (' + (error instanceof Error ? error.message : 'error') + '). Falling back to keyword-only search.' };
    }
    this.statusCache = { at: this.now(), value };
    return value;
  }

  /** nomic-embed models are trained with task prefixes; other models get the raw text. */
  private prefixed(text: string, kind: EmbedKind): string {
    if (!this.model.startsWith('nomic-embed')) return text;
    return (kind === 'query' ? 'search_query: ' : 'search_document: ') + text;
  }

  async embed(rawTexts: string[], signal?: AbortSignal, kind: EmbedKind = 'document'): Promise<number[][] | null> {
    if (!this.embedUrl || !rawTexts.length) return rawTexts.length ? null : [];
    if (this.unavailable && this.now() < this.unavailable.until) return null;
    const texts = rawTexts.map((t) => this.prefixed(t.slice(0, MAX_INPUT_CHARS - 20), kind));
    const keys = texts.map((t) => sha256(this.model + '|' + t));
    const out: Array<number[] | undefined> = keys.map((k) => this.cache.get(k));
    const missing = out.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
    try {
      for (let start = 0; start < missing.length; start += BATCH_SIZE) {
        const slice = missing.slice(start, start + BATCH_SIZE);
        const { status, json } = await this.post(this.embedUrl!, { model: this.model, input: slice.map((i) => texts[i]!.slice(0, MAX_INPUT_CHARS) || ' ') }, signal);
        if (status === 404) { this.markUnavailable(`Embedding model "${this.model}" is not pulled. Run: ollama pull ${this.model}`); return null; }
        if (status < 200 || status >= 300) { this.markUnavailable('Ollama embedding request failed with HTTP ' + status); return null; }
        const embeddings = (json as { embeddings?: unknown }).embeddings;
        if (!Array.isArray(embeddings) || embeddings.length !== slice.length) { this.markUnavailable('Ollama returned an unexpected embedding count.'); return null; }
        for (let j = 0; j < slice.length; j++) {
          const vector = embeddings[j];
          if (!Array.isArray(vector) || !vector.length || vector.length > 8192 || !vector.every((v) => typeof v === 'number' && Number.isFinite(v))) {
            this.markUnavailable('Ollama returned an invalid vector.'); return null;
          }
          if (this.expectedDim !== undefined && vector.length !== this.expectedDim) {
            this.markUnavailable(`Embedding dimension ${vector.length} does not match the index dimension ${this.expectedDim}; reindex after changing models.`);
            return null;
          }
          this.expectedDim ??= vector.length;
          out[slice[j]!] = vector as number[];
          this.remember(keys[slice[j]!]!, vector as number[]);
        }
      }
    } catch (error) {
      if (signal?.aborted) return null;
      this.markUnavailable('Ollama is not reachable (' + (error instanceof Error ? error.message : 'error') + ').');
      return null;
    }
    return out as number[][];
  }

  private remember(key: string, vector: number[]): void {
    if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(key, vector);
  }

  private markUnavailable(reason: string): void {
    this.unavailable = { until: this.now() + RETRY_AFTER_MS, reason };
    this.statusCache = { at: this.now(), value: { available: false, model: this.model, ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}), reason } };
  }

  /** Last failure reason (when embeddings are currently backed off). */
  lastReason(): string | undefined { return this.unavailable && this.now() < this.unavailable.until ? this.unavailable.reason : undefined; }
  /** Clear the back-off so the next call retries (used by reindex and tests). */
  reset(): void { this.unavailable = null; this.statusCache = null; }
  cacheSize(): number { return this.cache.size; }
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => undefined); throw new Error('response too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** Minimal slice of the multi-LLM orchestrator (src/ai getLlmOrchestrator()) used for embeddings. */
export interface EmbedOrchestrator {
  embed(input: string[], options: { containsPrivateData: boolean; only?: { provider: 'ollama'; model?: string } }, signal?: AbortSignal): Promise<{ vectors: number[][]; model: string }>;
}

/**
 * Embeddings routed through the multi-LLM orchestrator's "embed" task, pinned to the local Ollama
 * provider and flagged as private data so it can never route to a cloud provider. Any failure
 * returns null (keyword-only fallback) with the reason kept for status().
 */
export class OrchestratorEmbeddings implements EmbeddingProvider {
  readonly model: string;
  private reason: string | undefined;
  private dim: number | undefined;

  constructor(private readonly orchestrator: EmbedOrchestrator, model = process.env.JARVIS_EMBED_MODEL ?? 'nomic-embed-text') { this.model = model; }

  async status(): Promise<EmbeddingStatus> {
    return this.reason ? { available: false, model: this.model, reason: this.reason } : { available: true, model: this.model, ...(this.dim ? { dimension: this.dim } : {}) };
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][] | null> {
    if (!texts.length) return [];
    try {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        const batch = texts.slice(i, i + BATCH_SIZE).map((t) => t.slice(0, MAX_INPUT_CHARS) || ' ');
        const result = await this.orchestrator.embed(batch, { containsPrivateData: true, only: { provider: 'ollama', model: this.model } }, signal);
        if (result.vectors.length !== batch.length) throw new Error('unexpected embedding count');
        for (const v of result.vectors) {
          if (this.dim !== undefined && v.length !== this.dim) throw new Error(`embedding dimension ${v.length} does not match ${this.dim}`);
          this.dim ??= v.length;
          out.push(v);
        }
      }
      this.reason = undefined;
      return out;
    } catch (error) {
      this.reason = 'Orchestrator embeddings failed (' + (error instanceof Error ? error.message : 'error') + '); keyword-only search.';
      return null;
    }
  }
}

/** An embedding provider that is always unavailable (keyword-only deployments and tests). */
export class NoEmbeddings implements EmbeddingProvider {
  readonly model = 'none';
  constructor(private readonly why = 'Embeddings are disabled.') {}
  async status(): Promise<EmbeddingStatus> { return { available: false, model: this.model, reason: this.why }; }
  async embed(texts: string[], _signal?: AbortSignal, _kind?: EmbedKind): Promise<number[][] | null> { return texts.length ? null : []; }
}
