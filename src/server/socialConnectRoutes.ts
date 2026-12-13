/**
 * Social account linking API (/api/integrations/social/*).
 *
 * Owner routes (signed device session with DEVICE_MANAGE; state changes need a fresh authenticator code when TOTP is
 * enabled): list verified status, start a sign-in, finish one by pasting the redirect URL, set or clear the
 * owner's developer-app client credentials, YouTube device-code sign-in, Telegram bot token, disconnect.
 *
 * The loopback callback (GET /api/integrations/social/:platform/callback) is opened by the owner's browser after
 * signing in on the platform's own page. It carries no session; the single-use state bound to the sign-in request
 * is its authorization. Responses and audit records never contain tokens, codes, secrets or state values.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSocialPlatformId, OAUTH_PLATFORMS, type SocialPlatformId } from '../integrations/social/platforms.js';
import { SOCIAL_ACCOUNT_IDS, SocialConnectError, type SocialAccountId, type SocialConnector } from '../integrations/social/socialConnector.js';
import { ownerRequest, STEP_UP_REQUIRED, stepUpSatisfied, type OwnerRouteDeps } from './ownerRouteSupport.js';

export const SOCIAL_PREFIX = '/api/integrations/social';

export interface SocialRouteDeps extends OwnerRouteDeps {
  connector: SocialConnector;
}

export function isSocialRoute(pathname: string): boolean {
  return pathname === SOCIAL_PREFIX || pathname.startsWith(`${SOCIAL_PREFIX}/`);
}

const isAccountId = (value: string): value is SocialAccountId => (SOCIAL_ACCOUNT_IDS as readonly string[]).includes(value);

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function callbackPage(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
  res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p>You can close this tab and return to JARVIS.</p></body></html>`);
}

export class SocialConnectRoutes {
  constructor(private readonly deps: SocialRouteDeps) {}

  private get audit() { return this.deps.jarvis.audit; }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { json, connector } = this.deps;
    const parts = url.pathname.slice(SOCIAL_PREFIX.length).split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    // Browser redirect from the platform's sign-in page: authorized by the single-use state, not a device session.
    if (method === 'GET' && parts.length === 2 && parts[1] === 'callback') {
      const platform = parts[0]!;
      if (!isSocialPlatformId(platform)) return callbackPage(res, 404, 'Unknown platform', 'This sign-in link does not belong to a JARVIS integration.');
      return this.finish(platform, url.searchParams, 'callback', (ok, message) =>
        callbackPage(res, ok ? 200 : 400, ok ? `${OAUTH_PLATFORMS[platform].name} connected` : 'Connection failed', message));
    }

    const request = await ownerRequest(this.deps, req, res, url, 'Social account linking');
    if (!request) return;
    const { device, input } = request;
    const stepUp = () => stepUpSatisfied(this.deps.jarvis, device, input);

    try {
      if (parts.length === 0) {
        if (method !== 'GET') return json(res, 405, { error: 'Unsupported method' });
        const fresh = url.searchParams.get('fresh') === '1';
        const accounts = await Promise.all(SOCIAL_ACCOUNT_IDS.map((id) => connector.status(id, { fresh })));
        return json(res, 200, { accounts, redirectBase: connector.redirectBase });
      }

      const id = parts[0]!;
      if (!isAccountId(id)) return json(res, 404, { error: 'Unknown social platform' });
      const action = parts.slice(1).join('/');

      if (action === '' && method === 'GET') return json(res, 200, { account: await connector.status(id, { fresh: true }) });

      if (action === 'disconnect' && method === 'POST') {
        if (!stepUp()) return json(res, 401, STEP_UP_REQUIRED);
        const result = await connector.disconnect(id);
        this.audit.record('SOCIAL_ACCOUNT_DISCONNECTED', { platform: id, removed: result.removed, revoked: result.revoked }, device.id);
        return json(res, 200, result);
      }

      if (id === 'telegram') {
        if (action === 'bot-token' && method === 'POST') {
          if (!stepUp()) return json(res, 401, STEP_UP_REQUIRED);
          const token = input['botToken'];
          if (typeof token !== 'string') return json(res, 400, { error: 'botToken is required' });
          try {
            const { botUsername } = await connector.connectTelegramBot(token.trim());
            this.audit.record('SOCIAL_ACCOUNT_CONNECTED', { platform: 'telegram', method: 'bot-token' }, device.id);
            return json(res, 200, { connected: true, botUsername });
          } catch (error) {
            this.audit.record('SOCIAL_CONNECT_REJECTED', { platform: 'telegram', method: 'bot-token' }, device.id);
            throw error;
          }
        }
        return json(res, 404, { error: 'Unknown Telegram route. For phone-number sign-in use /api/integrations/telegram-user/start.' });
      }

      const platform: SocialPlatformId = id;
      if (action === 'connect' && method === 'POST') {
        if (!stepUp()) return json(res, 401, STEP_UP_REQUIRED);
        const started = connector.startConnect(platform, device.id);
        this.audit.record('SOCIAL_CONNECT_STARTED', { platform, method: 'browser-oauth' }, device.id);
        return json(res, 201, started);
      }

      if (action === 'complete' && method === 'POST') {
        // For redirect URIs the browser cannot deliver to JARVIS: the owner pastes the full redirected URL.
        const pasted = input['callbackUrl'];
        if (typeof pasted !== 'string' || pasted.length > 8192) return json(res, 400, { error: 'callbackUrl is required' });
        let params: URLSearchParams;
        try { params = new URL(pasted).searchParams; } catch { return json(res, 400, { error: 'callbackUrl is not a URL' }); }
        return this.finish(platform, params, 'pasted', (ok, message) => json(res, ok ? 200 : 400, ok ? { connected: true, detail: message } : { error: message }));
      }

      if (action === 'client') {
        if (method !== 'PUT' && method !== 'DELETE') return json(res, 405, { error: 'Unsupported method' });
        if (!stepUp()) return json(res, 401, STEP_UP_REQUIRED);
        if (method === 'DELETE') {
          const removed = connector.clearClient(platform);
          this.audit.record('SOCIAL_CLIENT_CLEARED', { platform, removed }, device.id);
          return json(res, 200, { removed });
        }
        const clientId = input['clientId'];
        const clientSecret = input['clientSecret'];
        if (typeof clientId !== 'string' || (clientSecret !== undefined && typeof clientSecret !== 'string')) return json(res, 400, { error: 'clientId (and clientSecret where required) must be strings' });
        connector.setClient(platform, clientId.trim(), typeof clientSecret === 'string' ? clientSecret.trim() : undefined);
        this.audit.record('SOCIAL_CLIENT_CONFIGURED', { platform, withSecret: typeof clientSecret === 'string' }, device.id);
        return json(res, 200, { configured: true, redirectUri: connector.redirectUri(platform) });
      }

      if (action === 'device/start' && method === 'POST') {
        if (!stepUp()) return json(res, 401, STEP_UP_REQUIRED);
        const started = await connector.startDeviceCode(platform, device.id);
        this.audit.record('SOCIAL_CONNECT_STARTED', { platform, method: 'device-code' }, device.id);
        return json(res, 201, started);
      }

      if (action === 'device/poll' && method === 'POST') {
        const handle = input['handle'];
        if (typeof handle !== 'string' || handle.length > 128) return json(res, 400, { error: 'handle is required' });
        const result = await connector.pollDeviceCode(platform, handle);
        if (result.status === 'connected') this.audit.record('SOCIAL_ACCOUNT_CONNECTED', { platform, method: 'device-code' }, result.deviceId ?? device.id);
        return json(res, 200, { status: result.status });
      }

      return json(res, 404, { error: 'Unknown social integration route' });
    } catch (error) {
      if (error instanceof SocialConnectError) return json(res, error.status, { error: error.message });
      return json(res, 500, { error: 'Social account request failed' });
    }
  }

  private async finish(platform: SocialPlatformId, params: URLSearchParams, via: 'callback' | 'pasted', reply: (ok: boolean, message: string) => void): Promise<void> {
    const name = OAUTH_PLATFORMS[platform].name;
    try {
      const { deviceId } = await this.deps.connector.completeConnect(platform, params);
      const status = await this.deps.connector.status(platform, { fresh: true });
      this.audit.record('SOCIAL_ACCOUNT_CONNECTED', { platform, method: 'browser-oauth', via, verified: status.state === 'connected' }, deviceId);
      reply(true, status.state === 'connected' ? `${name} is linked and verified.` : `${name} sign-in was saved, but verification failed: ${status.detail}`);
    } catch (error) {
      this.audit.record('SOCIAL_CONNECT_REJECTED', { platform, method: 'browser-oauth', via });
      reply(false, error instanceof SocialConnectError ? error.message : `The ${name} sign-in could not be completed.`);
    }
  }
}
