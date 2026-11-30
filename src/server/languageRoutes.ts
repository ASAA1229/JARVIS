/**
 * JARVIS language layer routes (E3:D4.23): /api/language/*
 *
 * Owner session only: every route needs a signed session from a DEVICE_MANAGE device. Nothing here executes
 * anything; the routes correct text, manage the owner's terminology, and convert JSON to and from English
 * using the local model only. Audit records carry lengths and counts, never the text itself.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JarvisCoreService } from '../core/service.js';
import { Permission, type DeviceRecord } from '../core/types.js';
import { extractFromConversation, extractFromEpisodes, extractFromRegistry, extractFromRepoNames, extractFromText } from '../language/learn.js';
import { TermError, type TermInput, type TermScope, type TermStatus } from '../language/terminology.js';
import { LanguageService } from '../language/service.js';
import { validateJson, type JsonSchema } from '../language/schema.js';
import type { Detail } from '../language/jsonEnglish.js';

export interface LanguageRouteContext {
  jarvis: JarvisCoreService;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  authorize(req: IncomingMessage, sessionId: string, path: string, body: unknown): { valid: boolean; device?: DeviceRecord; error?: string };
  json(res: ServerResponse, status: number, data: unknown): void;
  /** Owner token and state path give encrypted persistence; without a token the routes answer 503. */
  ownerControlToken?: string | undefined;
  statePath?: string | undefined;
  /** Approved development episodes (a vocabulary source). */
  episodes?: () => Array<{ id?: string; status?: string; episode: { workspace?: string; prompt?: string; assistantSummary?: string } }>;
  /** Test seam. */
  service?: LanguageService;
}

export const LANGUAGE_PREFIX = '/api/language/';
export const isLanguageRoute = (pathname: string): boolean => pathname.startsWith(LANGUAGE_PREFIX);

const MAX_BODY = 256 * 1024;
const MAX_TEXT = 20_000;
const services = new Map<string, LanguageService>();

export function languageServiceFor(ctx: LanguageRouteContext): LanguageService | undefined {
  if (ctx.service) return ctx.service;
  if (!ctx.ownerControlToken) return undefined;
  const key = ctx.statePath ?? './data/jarvis';
  let service = services.get(key);
  if (!service) {
    service = new LanguageService({ ownerControlToken: ctx.ownerControlToken, basePath: ctx.statePath ?? './data/jarvis' });
    services.set(key, service);
  }
  return service;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = MAX_TEXT): string | undefined => (typeof value === 'string' && value.length <= max ? value : undefined);
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : undefined);

function termInput(input: Record<string, unknown>): TermInput | string {
  const term = text(input['term'], 200);
  const expansion = text(input['expansion'], 400);
  if (!term || !expansion) return 'term and expansion are required strings';
  const synonyms = input['synonyms'] === undefined ? [] : strings(input['synonyms']);
  const examples = input['examples'] === undefined ? [] : strings(input['examples']);
  if (!synonyms || !examples) return 'synonyms and examples must be arrays of strings';
  const scope = input['scope'] === undefined ? 'user' : input['scope'];
  if (scope !== 'user' && scope !== 'project' && scope !== 'org') return 'scope must be user, project or org';
  const project = input['project'] === undefined ? undefined : text(input['project'], 200);
  if (input['project'] !== undefined && project === undefined) return 'project must be a string';
  return { term, expansion, synonyms, examples, scope: scope as TermScope, ...(project ? { project } : {}), source: 'manual' };
}

export async function handleLanguageRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: LanguageRouteContext): Promise<void> {
  const sessionId = req.headers['x-session-id'];
  if (typeof sessionId !== 'string') return ctx.json(res, 401, { error: 'Missing authenticated device session' });
  const method = req.method ?? 'GET';
  const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
  let body: unknown;
  try {
    body = hasBody ? await ctx.readJsonBody(req, MAX_BODY) : undefined;
  } catch (error) {
    return ctx.json(res, /too large/i.test(String((error as Error).message)) ? 413 : 400, { error: (error as Error).message });
  }
  if (hasBody && !isObject(body)) return ctx.json(res, 400, { error: 'JSON body must be an object' });
  const auth = ctx.authorize(req, sessionId, url.pathname, body);
  if (!auth.valid || !auth.device) return ctx.json(res, 401, { error: auth.error || 'Signed request authentication failed' });
  const device = auth.device;
  if (!device.permissions.includes(Permission.DEVICE_MANAGE)) return ctx.json(res, 403, { error: 'The language tools require device-management permission' });
  const service = languageServiceFor(ctx);
  if (!service) return ctx.json(res, 503, { error: 'The language tools need a configured owner control token for encrypted storage' });

  const input = (body ?? {}) as Record<string, unknown>;
  const path = url.pathname.slice(LANGUAGE_PREFIX.length).replace(/\/+$/, '');
  const audit = (type: string, details: Record<string, unknown>) => ctx.jarvis.audit.record(type, details, device.id);
  const bad = (message: string) => ctx.json(res, 400, { error: message });

  try {
    // ---- auto-correct ----
    if (method === 'POST' && path === 'correct') {
      const value = text(input['text']);
      if (value === undefined) return bad(`text must be a string of at most ${MAX_TEXT} characters`);
      const project = input['project'] === undefined ? undefined : text(input['project'], 200);
      const result = input['useModel'] === true
        ? await service.correctWithModel(value, project ? { project } : {})
        : service.correct(value, project ? { project } : {});
      audit('LANGUAGE_CORRECT', { textLength: value.length, changes: result.changes.length, suggestions: result.suggestions.length, model: input['useModel'] === true });
      return ctx.json(res, 200, result);
    }
    if (method === 'POST' && path === 'correct/feedback') {
      const from = text(input['from'], 100);
      const to = text(input['to'], 100);
      if (!from || !to || typeof input['accepted'] !== 'boolean') return bad('from, to and accepted (boolean) are required');
      service.recordFeedback(from, to, input['accepted']);
      audit('LANGUAGE_CORRECT_FEEDBACK', { fromLength: from.length, toLength: to.length, accepted: input['accepted'] });
      return ctx.json(res, 200, { ok: true });
    }

    // ---- terminology ----
    if (path === 'terms' || path.startsWith('terms/')) {
      const rest = path === 'terms' ? '' : path.slice('terms/'.length);
      if (method === 'GET' && rest === '') {
        const status = url.searchParams.get('status') ?? undefined;
        const scope = url.searchParams.get('scope') ?? undefined;
        if ((status && status !== 'pending' && status !== 'approved') || (scope && !['user', 'project', 'org'].includes(scope))) return bad('Invalid status or scope filter');
        const project = url.searchParams.get('project') ?? undefined;
        const query = url.searchParams.get('q') ?? undefined;
        const terms = service.terms.list({
          ...(status ? { status: status as TermStatus } : {}), ...(scope ? { scope: scope as TermScope } : {}),
          ...(project ? { project } : {}), ...(query ? { query } : {}),
        });
        return ctx.json(res, 200, { terms, pending: service.terms.list({ status: 'pending' }).length, approved: service.terms.list({ status: 'approved' }).length });
      }
      if (method === 'POST' && rest === '') {
        const fields = termInput(input);
        if (typeof fields === 'string') return bad(fields);
        const term = service.terms.add(fields, input['status'] === 'pending' ? 'pending' : 'approved');
        audit('LANGUAGE_TERM_ADDED', { termLength: term.term.length, status: term.status });
        return ctx.json(res, 201, { term });
      }
      if (method === 'POST' && rest === 'approve-all') {
        const scope = input['scope'] === undefined ? undefined : input['scope'];
        if (scope !== undefined && scope !== 'user' && scope !== 'project' && scope !== 'org') return bad('Invalid scope');
        const project = input['project'] === undefined ? undefined : text(input['project'], 200);
        const result = service.terms.approveAll({ ...(scope ? { scope: scope as TermScope } : {}), ...(project ? { project } : {}) });
        audit('LANGUAGE_TERMS_APPROVE_ALL', { approved: result.approved });
        return ctx.json(res, 200, result);
      }
      if (method === 'POST' && rest === 'undo') {
        const token = text(input['token'], 100);
        if (!token) return bad('token is required');
        const result = service.terms.undo(token);
        audit('LANGUAGE_TERMS_UNDO', { reverted: result.reverted });
        return ctx.json(res, 200, result);
      }
      if (method === 'POST' && rest === 'expand') {
        const value = text(input['text']);
        if (value === undefined) return bad('text must be a string');
        const project = input['project'] === undefined ? undefined : text(input['project'], 200);
        const result = service.expand(value, project, true);
        audit('LANGUAGE_TERMS_EXPAND', { textLength: value.length, annotations: result.annotations.length });
        return ctx.json(res, 200, result);
      }
      if (method === 'POST' && rest === 'learn') {
        const candidates: TermInput[] = [];
        const projectName = input['project'] === undefined ? undefined : text(input['project'], 200);
        const pasted = input['text'] === undefined ? undefined : text(input['text']);
        if (input['text'] !== undefined && pasted === undefined) return bad('text must be a string');
        if (pasted) candidates.push(...extractFromText(pasted, { source: 'pasted-text', ...(projectName ? { project: projectName, scope: 'project' as const } : {}) }));
        if (Array.isArray(input['conversation'])) {
          const messages = (input['conversation'] as unknown[]).filter((m): m is { role: string; content: string } => isObject(m) && typeof m['role'] === 'string' && typeof m['content'] === 'string').slice(0, 200);
          candidates.push(...extractFromConversation(messages));
        }
        if (input['sources'] !== false) {
          candidates.push(...extractFromEpisodes(ctx.episodes?.() ?? []));
          try {
            const listed = await ctx.jarvis.developer.execute('dev:repo_list', {});
            if (listed.success && Array.isArray(listed.data)) {
              const names = (listed.data as Array<{ name?: unknown }>).map((r) => r.name).filter((n): n is string => typeof n === 'string');
              candidates.push(...extractFromRepoNames(names));
              candidates.push(...extractFromRegistry(names.map((name) => ({ name })), {}));
            }
          } catch { /* repositories are an optional source */ }
        }
        const result = service.terms.ingest(candidates);
        audit('LANGUAGE_TERMS_LEARN', { candidates: candidates.length, added: result.added });
        return ctx.json(res, 200, { ...result, pending: service.terms.list({ status: 'pending' }).length });
      }
      const idMatch = /^([0-9a-f]{16})(?:\/(approve|reject))?$/.exec(rest);
      if (idMatch) {
        const id = idMatch[1]!;
        const action = idMatch[2];
        if (action === 'approve' && method === 'POST') {
          const term = service.terms.approve(id);
          audit('LANGUAGE_TERM_APPROVED', { termLength: term.term.length });
          return ctx.json(res, 200, { term });
        }
        if (action === 'reject' && method === 'POST') {
          const removed = service.terms.reject(id);
          if (!removed) return ctx.json(res, 404, { error: 'Term not found' });
          audit('LANGUAGE_TERM_REJECTED', {});
          return ctx.json(res, 200, { ok: true });
        }
        if (!action && method === 'GET') {
          const term = service.terms.get(id);
          return term ? ctx.json(res, 200, { term }) : ctx.json(res, 404, { error: 'Term not found' });
        }
        if (!action && (method === 'PATCH' || method === 'PUT')) {
          const patch: Partial<TermInput> = {};
          if (input['term'] !== undefined) { const v = text(input['term'], 200); if (!v) return bad('term must be a string'); patch.term = v; }
          if (input['expansion'] !== undefined) { const v = text(input['expansion'], 400); if (!v) return bad('expansion must be a string'); patch.expansion = v; }
          if (input['synonyms'] !== undefined) { const v = strings(input['synonyms']); if (!v) return bad('synonyms must be an array of strings'); patch.synonyms = v; }
          if (input['examples'] !== undefined) { const v = strings(input['examples']); if (!v) return bad('examples must be an array of strings'); patch.examples = v; }
          if (input['scope'] !== undefined) { if (!['user', 'project', 'org'].includes(String(input['scope']))) return bad('Invalid scope'); patch.scope = input['scope'] as TermScope; }
          if (input['project'] !== undefined) { const v = text(input['project'], 200); if (v === undefined) return bad('project must be a string'); patch.project = v; }
          const term = service.terms.update(id, patch);
          audit('LANGUAGE_TERM_UPDATED', { termLength: term.term.length });
          return ctx.json(res, 200, { term });
        }
        if (!action && method === 'DELETE') {
          if (!service.terms.remove(id)) return ctx.json(res, 404, { error: 'Term not found' });
          audit('LANGUAGE_TERM_REMOVED', {});
          return ctx.json(res, 200, { ok: true });
        }
      }
      return ctx.json(res, 404, { error: 'Unknown terminology route' });
    }

    // ---- JSON <-> English ----
    if (method === 'POST' && path === 'json-to-english') {
      let value: unknown = input['json'];
      if (typeof value === 'string') {
        if (value.length > MAX_TEXT * 4) return bad('json is too large');
        try { value = JSON.parse(value); } catch { return ctx.json(res, 200, { valid: false, error: 'The input is not valid JSON.' }); }
      } else if (value === undefined) return bad('json is required');
      const detail = input['detail'] === undefined ? 'normal' : input['detail'];
      if (detail !== 'brief' && detail !== 'normal' && detail !== 'full') return bad('detail must be brief, normal or full');
      const result = await service.jsonToEnglish(value, { detail: detail as Detail, polish: input['polish'] === true });
      audit('LANGUAGE_JSON_TO_ENGLISH', { outputLength: result.text.length, polished: result.polished });
      return ctx.json(res, 200, { valid: true, ...result });
    }
    if (method === 'POST' && path === 'english-to-json') {
      const value = text(input['text'], 8000);
      if (!value) return bad('text must be a non-empty string of at most 8000 characters');
      if (input['schema'] !== undefined && !isObject(input['schema'])) return bad('schema must be an object');
      const result = await service.englishToJson(value, input['schema'] ? { schema: input['schema'] as JsonSchema } : {});
      audit('LANGUAGE_ENGLISH_TO_JSON', { textLength: value.length, valid: result.valid, attempts: result.attempts });
      return ctx.json(res, 200, result);
    }
    if (method === 'POST' && path === 'validate') {
      const schema = input['schema'];
      if (!isObject(schema) || input['json'] === undefined) return bad('schema (object) and json are required');
      const errors = validateJson(schema as JsonSchema, input['json']);
      return ctx.json(res, 200, { valid: errors.length === 0, errors });
    }
    return ctx.json(res, 404, { error: 'Unknown language route' });
  } catch (error) {
    if (error instanceof TermError) return ctx.json(res, 400, { error: error.message });
    return ctx.json(res, 500, { error: 'Language request failed' });
  }
}
