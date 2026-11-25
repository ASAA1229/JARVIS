/**
 * Shared owner-route plumbing for the research and knowledge APIs: signed device session, DEVICE_MANAGE
 * permission, JSON body, and the fresh-authenticator step-up used by state-changing decisions.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JarvisCoreService } from '../core/service.js';
import { Permission, type DeviceRecord } from '../core/types.js';

export interface OwnerRouteDeps {
  jarvis: JarvisCoreService;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  authorize(req: IncomingMessage, sessionId: string, path: string, body: unknown): { valid: boolean; device?: DeviceRecord; error?: string };
  json(res: ServerResponse, status: number, data: unknown): void;
}

export interface OwnerRequest {
  device: DeviceRecord;
  sessionId: string;
  method: string;
  input: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Authenticates the request; writes the error response and returns null when it fails. */
export async function ownerRequest(deps: OwnerRouteDeps, req: IncomingMessage, res: ServerResponse, url: URL, label: string, maxBody = 256 * 1024): Promise<OwnerRequest | null> {
  const sessionId = req.headers['x-session-id'];
  if (typeof sessionId !== 'string') { deps.json(res, 401, { error: 'Missing authenticated device session' }); return null; }
  const method = req.method ?? 'GET';
  const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
  let body: unknown;
  try {
    body = hasBody ? await deps.readJsonBody(req, maxBody) : undefined;
  } catch (error) {
    deps.json(res, /too large/i.test(String((error as Error).message)) ? 413 : 400, { error: (error as Error).message });
    return null;
  }
  if (hasBody && !isObject(body)) { deps.json(res, 400, { error: 'JSON body must be an object' }); return null; }
  const auth = deps.authorize(req, sessionId, url.pathname, body);
  if (!auth.valid || !auth.device) { deps.json(res, 401, { error: auth.error || 'Signed request authentication failed' }); return null; }
  if (!auth.device.permissions.includes(Permission.DEVICE_MANAGE)) { deps.json(res, 403, { error: `${label} requires device-management permission` }); return null; }
  return { device: auth.device, sessionId, method, input: (body ?? {}) as Record<string, unknown> };
}

/** True when the request may proceed: TOTP is off, or a fresh valid authenticator code is present. */
export function stepUpSatisfied(jarvis: JarvisCoreService, device: DeviceRecord, input: Record<string, unknown>): boolean {
  const security = jarvis.deviceSecurity;
  if (security?.getTotpStatus() !== 'ENABLED') return true;
  return typeof input['totpCode'] === 'string' && security.verifyStepUp(device, input['totpCode']);
}

export const STEP_UP_REQUIRED = { error: 'Fresh authenticator verification required' } as const;
