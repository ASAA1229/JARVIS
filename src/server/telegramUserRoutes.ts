/**
 * Telegram personal-account sign-in API (/api/integrations/telegram-user/*), owner only (signed device session
 * with DEVICE_MANAGE; sign-in and sign-out need a fresh authenticator code when TOTP is enabled).
 *
 *   GET  .../status          verified state (getMe), never the session
 *   POST .../start {phone?}  Telegram sends a login code (defaults to JARVIS_OWNER_PHONE)
 *   POST .../verify {code, password?}  finishes sign-in; answers { passwordRequired } for two-step verification
 *   POST .../logout          signs the session out on Telegram and deletes it locally
 *
 * Responses and audit records never contain the session, codes or passwords.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TelegramLoginError, type TelegramUserLogin } from '../integrations/telegram/telegramUserLogin.js';
import { ownerRequest, STEP_UP_REQUIRED, stepUpSatisfied, type OwnerRouteDeps } from './ownerRouteSupport.js';

export const TELEGRAM_USER_PREFIX = '/api/integrations/telegram-user';

export const isTelegramUserRoute = (pathname: string): boolean => pathname.startsWith(`${TELEGRAM_USER_PREFIX}/`);

export async function handleTelegramUserRoute(
  deps: OwnerRouteDeps & { login: TelegramUserLogin }, req: IncomingMessage, res: ServerResponse, url: URL,
): Promise<void> {
  const { json, login } = deps;
  const action = url.pathname.slice(TELEGRAM_USER_PREFIX.length + 1);
  const request = await ownerRequest(deps, req, res, url, 'Telegram sign-in', 16 * 1024);
  if (!request) return;
  const { device, method, input } = request;
  const audit = deps.jarvis.audit;
  try {
    if (action === 'status' && method === 'GET') return json(res, 200, await login.status());
    if (method !== 'POST' || !['start', 'verify', 'logout'].includes(action)) return json(res, 404, { error: 'Unknown Telegram sign-in route' });
    if (action !== 'verify' && !stepUpSatisfied(deps.jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
    if (action === 'start') {
      const result = await login.start(input['phone']);
      audit.record('TELEGRAM_LOGIN_CODE_REQUESTED', { via: result.via }, device.id);
      return json(res, 202, result);
    }
    if (action === 'verify') {
      const result = await login.verify({ code: input['code'], password: input['password'] });
      if ('connected' in result) audit.record('SOCIAL_ACCOUNT_CONNECTED', { platform: 'telegram', method: 'phone-code' }, device.id);
      return json(res, 200, result);
    }
    const result = await login.logout();
    audit.record('SOCIAL_ACCOUNT_DISCONNECTED', { platform: 'telegram', method: 'phone-code', ...result }, device.id);
    return json(res, 200, result);
  } catch (error) {
    if (error instanceof TelegramLoginError) {
      audit.record('TELEGRAM_LOGIN_REJECTED', { action, status: error.status }, device.id);
      return json(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    return json(res, 500, { error: 'Telegram sign-in failed unexpectedly' });
  }
}
