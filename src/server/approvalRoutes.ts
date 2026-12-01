/**
 * Bulk approval API (E3:D4.26). Owner-only: every route needs a signed session from a DEVICE_MANAGE device.
 *
 *   GET  /api/approvals/queues                     registered queues with pending counts
 *   GET  /api/approvals/items?queue=<id>           pending items of one queue (task items carry a risk level)
 *   POST /api/approvals/bulk/preview               {queueId, action, filter?, includeHighRisk?}
 *   POST /api/approvals/bulk/execute               {queueId, action, filter?, expectedCount, confirm:true,
 *                                                   totpCode?, includeHighRisk?, highRiskConfirmation?}
 *   GET  /api/approvals/batches                    recent batches
 *   POST /api/approvals/batches/undo               {batchId}
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BulkApprovalError, type BulkFilter } from '../approvals/bulkApproval.js';
import type { ApprovalRuntime } from '../approvals/runtime.js';
import type { JarvisCoreService } from '../core/service.js';
import { Permission, type DeviceRecord } from '../core/types.js';

export interface OwnerRouteContext {
  jarvis: JarvisCoreService;
  /** Undefined when no owner control token is configured. */
  runtime: ApprovalRuntime | undefined;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  authorize(req: IncomingMessage, sessionId: string, path: string, body: unknown): { valid: boolean; device?: DeviceRecord; error?: string };
  json(res: ServerResponse, status: number, data: unknown): void;
}

export const APPROVALS_PREFIX = '/api/approvals/';

export const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Shared owner authentication for the storage-backed routes. Sends the error response itself and returns null on failure. */
export async function authenticateOwner(req: IncomingMessage, res: ServerResponse, url: URL, ctx: OwnerRouteContext): Promise<{ device: DeviceRecord; sessionId: string; input: Record<string, unknown>; runtime: ApprovalRuntime } | null> {
  const sessionId = req.headers['x-session-id'];
  if (typeof sessionId !== 'string') { ctx.json(res, 401, { error: 'Missing authenticated device session' }); return null; }
  const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
  const body = hasBody ? await ctx.readJsonBody(req) : undefined;
  if (hasBody && !isObject(body)) { ctx.json(res, 400, { error: 'JSON body must be an object' }); return null; }
  const auth = ctx.authorize(req, sessionId, url.pathname, body);
  if (!auth.valid || !auth.device) { ctx.json(res, 401, { error: auth.error || 'Signed request authentication failed' }); return null; }
  if (!auth.device.permissions.includes(Permission.DEVICE_MANAGE)) { ctx.json(res, 403, { error: 'Approval and memory controls require device-management permission' }); return null; }
  if (!ctx.runtime) { ctx.json(res, 503, { error: 'Structured storage needs a configured owner control token' }); return null; }
  return { device: auth.device, sessionId, input: (body ?? {}) as Record<string, unknown>, runtime: ctx.runtime };
}

function timestamp(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(parsed)) throw new BulkApprovalError('invalid_request', `${name} must be a date or timestamp.`);
  return parsed;
}

export function parseFilter(raw: unknown): BulkFilter {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) throw new BulkApprovalError('invalid_request', 'filter must be an object.');
  const text = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || value.length > 120) throw new BulkApprovalError('invalid_request', `filter.${key} must be a short string.`);
    return value;
  };
  const ids = raw['ids'];
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && id.length <= 200))) {
    throw new BulkApprovalError('invalid_request', 'filter.ids must be an array of ids.');
  }
  return {
    source: text('source'), project: text('project'), from: timestamp(raw['from'], 'filter.from'), to: timestamp(raw['to'], 'filter.to'),
    ...(Array.isArray(ids) ? { ids: ids as string[] } : {}),
  };
}

export function sendBulkError(ctx: OwnerRouteContext, res: ServerResponse, error: unknown): void {
  if (error instanceof BulkApprovalError) return ctx.json(res, error.status, { error: error.message, code: error.code, ...(error.detail ?? {}) });
  ctx.json(res, 500, { error: error instanceof Error ? error.message : 'Bulk approval failed' });
}

export async function handleApprovalRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: OwnerRouteContext): Promise<void> {
  const owner = await authenticateOwner(req, res, url, ctx);
  if (!owner) return;
  const { device, sessionId, input, runtime } = owner;
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const context = { actor: device.id, sessionId };
  try {
    if (method === 'GET' && path === '/api/approvals/queues') return ctx.json(res, 200, { queues: await runtime.bulk.listQueues() });
    if (method === 'GET' && path === '/api/approvals/items') {
      const queue = runtime.registry.get(url.searchParams.get('queue') ?? '');
      if (!queue) return ctx.json(res, 404, { error: 'Unknown approval queue' });
      return ctx.json(res, 200, { queue: queue.id, kind: queue.kind ?? 'learning', items: (await queue.list()).slice(0, 500) });
    }
    if (method === 'POST' && path === '/api/approvals/bulk/preview') {
      const preview = await runtime.bulk.preview(String(input['queueId'] ?? ''), input['action'] as 'approve' | 'reject', parseFilter(input['filter']), input['includeHighRisk'] === true);
      return ctx.json(res, 200, preview);
    }
    if (method === 'POST' && path === '/api/approvals/bulk/execute') {
      const result = await runtime.bulk.execute({
        queueId: String(input['queueId'] ?? ''), action: input['action'] as 'approve' | 'reject', filter: parseFilter(input['filter']),
        expectedCount: typeof input['expectedCount'] === 'number' ? input['expectedCount'] : -1, confirm: input['confirm'] === true, context,
        ...(typeof input['totpCode'] === 'string' ? { totpCode: input['totpCode'] } : {}),
        includeHighRisk: input['includeHighRisk'] === true,
        ...(typeof input['highRiskConfirmation'] === 'string' ? { highRiskConfirmation: input['highRiskConfirmation'] } : {}),
      });
      return ctx.json(res, 200, result);
    }
    if (method === 'GET' && path === '/api/approvals/batches') return ctx.json(res, 200, { batches: runtime.bulk.listBatches() });
    if (method === 'POST' && path === '/api/approvals/batches/undo') {
      return ctx.json(res, 200, await runtime.bulk.undo(String(input['batchId'] ?? ''), context));
    }
    return ctx.json(res, 404, { error: 'Unknown approvals route' });
  } catch (error) {
    return sendBulkError(ctx, res, error);
  }
}
