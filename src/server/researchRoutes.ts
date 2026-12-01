/**
 * JARVIS Studio, Research view API (/api/research/*). Owner session (DEVICE_MANAGE) required.
 *
 * Answers are written by the LOCAL model only: the evidence can include private organization documents, so
 * the router request is classified private and can never go to a paid cloud provider. Changing the research
 * configuration (allowlist, weights, provider enablement) and owner verification of a source need a fresh
 * authenticator code when TOTP is enabled. Saving a result as knowledge only creates a PENDING proposal.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OllamaProvider } from '../ai/ollamaProvider.js';
import { providerRouter } from '../ai/providerRouter.js';
import { AgentRequestLimiter } from '../conversation/agentRequestLimiter.js';
import type { KnowledgeLearning } from '../knowledge/learning.js';
import { LearningError } from '../knowledge/learning.js';
import { buildPlan, ResearchError, type Generator, type ResearchEngine } from '../research/engine.js';
import { mergeConfig, saveResearchConfig } from '../research/config.js';
import { topicSensitivity } from '../research/claims.js';
import type { ResearchSessionStore } from '../research/sessionStore.js';
import type { ResearchConfig, ValidationStatus } from '../research/types.js';
import { ownerRequest, STEP_UP_REQUIRED, stepUpSatisfied, type OwnerRouteDeps } from './ownerRouteSupport.js';

export interface ResearchRouteDeps extends OwnerRouteDeps {
  engine: ResearchEngine;
  store: ResearchSessionStore;
  learning?: KnowledgeLearning;
  getConfig(): ResearchConfig;
  /** Persist and activate a new configuration. Undefined means the config is read-only. */
  setConfig?(config: ResearchConfig): void;
}

const RESEARCH_LIMIT_PER_5_MIN = 10;

export function isResearchApiPath(pathname: string): boolean {
  return pathname === '/api/research' || pathname.startsWith('/api/research/');
}

/** Local-only answer generator (router request is private, so a cloud provider is never eligible). */
export function localGenerator(model?: string): Generator | null {
  const decision = providerRouter.route({ taskType: 'conversation', containsPrivateData: true, formats: ['ollama'] });
  const config = decision.provider;
  if (!config || !config.local) return null;
  const chosen = model ?? config.model;
  const provider = new OllamaProvider({ baseUrl: config.baseUrl, model: chosen, ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}) });
  return async (messages, signal) => {
    try {
      const text = await provider.chat(messages, { temperature: 0.1 }, signal);
      providerRouter.reportSuccess(config.id);
      return { text, model: chosen };
    } catch (error) {
      providerRouter.reportFailure(config.id);
      throw error;
    }
  };
}

export class ResearchRoutes {
  private readonly limiter = new AgentRequestLimiter(RESEARCH_LIMIT_PER_5_MIN);
  constructor(private readonly deps: ResearchRouteDeps) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { jarvis, json } = this.deps;
    const request = await ownerRequest(this.deps, req, res, url, 'Research');
    if (!request) return;
    const { device, method, input } = request;
    const path = url.pathname;

    if (method === 'GET' && path === '/api/research/providers') {
      const config = this.deps.getConfig();
      return json(res, 200, { providers: this.deps.engine.providerStatus(), weights: config.weights, fetchAllowlist: config.fetchAllowlist, freshnessWindowDays: config.freshnessWindowDays, editable: Boolean(this.deps.setConfig) });
    }

    if (path === '/api/research/config') {
      if (method === 'GET') return json(res, 200, { config: this.deps.getConfig() });
      if (method === 'PUT') {
        if (!this.deps.setConfig) return json(res, 503, { error: 'The research configuration is read-only here' });
        if (!stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
        const merged = mergeConfig(input['config'], this.deps.getConfig());
        this.deps.setConfig(merged);
        jarvis.audit.record('RESEARCH_CONFIG_UPDATED', { providers: Object.entries(merged.providers).filter(([, v]) => v).map(([k]) => k), allowlistSize: merged.fetchAllowlist.length }, device.id);
        return json(res, 200, { config: merged });
      }
      return json(res, 405, { error: 'Unsupported method' });
    }

    if (method === 'POST' && path === '/api/research/plan') {
      const query = typeof input['query'] === 'string' ? input['query'].trim() : '';
      if (query.length < 3 || query.length > 1000) return json(res, 400, { error: 'The question must be 3-1000 characters.' });
      const config = this.deps.getConfig();
      const sensitivity = topicSensitivity(query, config.sensitivityKeywords);
      return json(res, 200, { plan: buildPlan(query), sensitivity, freshnessWindowDays: config.freshnessWindowDays[sensitivity] });
    }

    if (method === 'POST' && path === '/api/research/ask') {
      const query = input['query'];
      if (typeof query !== 'string') return json(res, 400, { error: 'query must be a string' });
      const urls = input['urls'];
      if (urls !== undefined && (!Array.isArray(urls) || urls.length > 5 || !urls.every((u) => typeof u === 'string' && u.length <= 2000))) return json(res, 400, { error: 'urls must be up to 5 URL strings' });
      if (input['external'] !== undefined && typeof input['external'] !== 'boolean') return json(res, 400, { error: 'external must be a boolean' });
      const limit = this.limiter.consume(device.id);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSeconds));
        return json(res, 429, { error: 'Research rate limit reached for this device.', retryAfterSeconds: limit.retryAfterSeconds });
      }
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      try {
        const session = await this.deps.engine.research({ query, deviceId: device.id, ...(urls ? { ownerUrls: urls as string[] } : {}), ...(typeof input['external'] === 'boolean' ? { external: input['external'] } : {}) }, controller.signal);
        jarvis.audit.record('RESEARCH_ASKED', { sessionId: session.id, queryLength: query.length, sources: session.sources.length, status: session.status, providers: session.providersUsed }, device.id);
        return json(res, 200, { session });
      } catch (error) {
        if (error instanceof ResearchError) return json(res, 400, { error: error.message });
        return json(res, 500, { error: 'Research failed' });
      }
    }

    if (method === 'GET' && path === '/api/research/sessions') return json(res, 200, { sessions: this.deps.store.list() });

    const match = /^\/api\/research\/sessions\/([0-9a-f-]{36})(?:\/(save))?$/.exec(path);
    if (match) {
      const session = this.deps.store.get(match[1]!);
      if (!session) return json(res, 404, { error: 'Research session not found' });
      if (!match[2]) {
        if (method === 'GET') return json(res, 200, { session });
        if (method === 'DELETE') { this.deps.store.delete(session.id); return json(res, 200, { success: true }); }
        return json(res, 405, { error: 'Unsupported method' });
      }
      if (method !== 'POST') return json(res, 405, { error: 'Unsupported method' });
      if (!this.deps.learning) return json(res, 503, { error: 'Knowledge learning is unavailable; configure owner control first' });
      try {
        const proposal = this.deps.learning.proposeResearch({ deviceId: device.id, session });
        session.proposalId = proposal.id;
        this.deps.store.save(session);
        jarvis.audit.record('KNOWLEDGE_PROPOSED', { kind: 'research', proposalId: proposal.id }, device.id);
        return json(res, 201, { proposal: { id: proposal.id, status: proposal.status, title: proposal.title } });
      } catch (error) {
        return json(res, error instanceof LearningError ? 400 : 500, { error: error instanceof LearningError ? error.message : 'Could not save the result' });
      }
    }

    if (method === 'POST' && path === '/api/research/verify') {
      const sessionId = input['sessionId'];
      const sourceId = input['sourceId'];
      const status = input['status'];
      if (typeof sessionId !== 'string' || typeof sourceId !== 'string' || !(status === 'verified' || status === 'disputed' || status === 'unverified')) {
        return json(res, 400, { error: 'sessionId, sourceId and status (verified|disputed|unverified) are required' });
      }
      const session = this.deps.store.get(sessionId);
      const source = session?.sources.find((s) => s.id === sourceId);
      if (!session || !source) return json(res, 404, { error: 'Source not found' });
      if (!stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
      this.deps.store.setValidation(source, status as ValidationStatus);
      jarvis.audit.record('RESEARCH_SOURCE_VALIDATED', { status, tier: source.tier }, device.id);
      return json(res, 200, { success: true, note: 'Applies to future research that gathers this source.' });
    }

    return json(res, 404, { error: 'Unknown research route' });
  }
}

export function persistingSetConfig(path: string, holder: { current: ResearchConfig }): (config: ResearchConfig) => void {
  return (config) => { holder.current = config; saveResearchConfig(path, config); };
}
