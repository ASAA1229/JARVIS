/**
 * WhatsApp integration through the self-hosted, JARVIS-hardened lharries/whatsapp-mcp server.
 *
 * Topology: JARVIS -> (MCP over stdio) -> whatsapp-mcp-server (Python) -> (HTTP 127.0.0.1 + shared secret) -> bridge
 * (Go, whatsmeow linked device). The bridge is started by the owner (scripts/integrations/whatsapp/whatsapp-mcp.mjs
 * bridge) because linking needs the owner at the phone (QR scan or phone-number pairing code); JARVIS starts the MCP server on demand.
 *
 * Every operation is declared in the policy tool registry; sending, file sending, media download and logout need a
 * fresh owner approval bound to the exact parameters. Message text read from WhatsApp is untrusted third-party data.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { VerificationOutcome, type ExecutionResult } from '../../core/types.js';
import { McpCallError, McpStdioConnection, type McpConnection } from '../mcp/stdioClient.js';
import type { IntegrationAdapter, IntegrationStatus } from '../types.js';

export const WHATSAPP_DEFAULT_PORT = 38080;
const PHONE = /^\+?[1-9]\d{6,14}$/;
const JID = /^[0-9A-Za-z._-]{3,64}@(s\.whatsapp\.net|g\.us)$/;
const MESSAGE_ID = /^[A-Za-z0-9]{6,64}$/;
const OUTBOX_FILE = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}$/;
const MAX_MESSAGE = 4096;
const MAX_TEXT_PER_ITEM = 2000;
const MAX_ITEMS = 50;
const MAX_TEXT_BLOCK = 20_000;

export interface WhatsAppConfig {
  readonly serverDir: string;
  readonly tokenFile: string;
  readonly outboxDir: string;
  readonly port: number;
  readonly uvPath: string | null;
}

type Env = Record<string, string | undefined>;

function findUv(env: Env): string | null {
  if (env.JARVIS_UV_PATH && existsSync(env.JARVIS_UV_PATH)) return env.JARVIS_UV_PATH;
  const exe = process.platform === 'win32' ? 'uv.exe' : 'uv';
  for (const dir of (env.PATH || '').split(delimiter)) if (dir && existsSync(join(dir, exe))) return join(dir, exe);
  const packages = join(env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (env.LOCALAPPDATA && existsSync(packages)) {
    for (const pkg of readdirSync(packages)) if (/^astral-sh\.uv/i.test(pkg) && existsSync(join(packages, pkg, exe))) return join(packages, pkg, exe);
  }
  const local = join(homedir(), '.local', 'bin', exe);
  return existsSync(local) ? local : null;
}

/** Same locations as scripts/integrations/whatsapp/whatsapp-mcp.mjs; all outside the repository and synced folders. */
export function whatsappConfigFromEnv(env: Env = process.env): WhatsAppConfig {
  const base = join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'JARVIS');
  const root = env.JARVIS_WHATSAPP_MCP_DIR || join(base, 'integrations', 'whatsapp-mcp');
  const port = Number(env.WHATSAPP_BRIDGE_PORT || WHATSAPP_DEFAULT_PORT);
  return {
    serverDir: join(root, 'whatsapp-mcp-server'),
    tokenFile: env.JARVIS_WHATSAPP_TOKEN_FILE || join(base, 'secrets', 'whatsapp-bridge.token'),
    outboxDir: env.WHATSAPP_OUTBOX_DIR || join(base, 'whatsapp-outbox'),
    port: Number.isSafeInteger(port) && port > 1024 && port < 65536 ? port : WHATSAPP_DEFAULT_PORT,
    uvPath: findUv(env),
  };
}

const fail = (error: string, evidence: Record<string, unknown> = {}, outcome = VerificationOutcome.VERIFIED_FAILURE): ExecutionResult =>
  ({ success: false, outcome, error, evidence: { integration: 'whatsapp', ...evidence } });

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
}

function limit(value: unknown, fallback: number): number {
  const n = Number(value ?? fallback);
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, MAX_ITEMS) : fallback;
}

/** Recipient as the bridge expects it: digits for a phone number, or a full JID. */
export function normalizeRecipient(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.replace(/[\s()-]/g, '');
  if (PHONE.test(raw)) return raw.replace(/^\+/, '');
  return JID.test(value.trim()) ? value.trim() : null;
}

/** Cap sizes and mark third-party text so nothing downstream mistakes it for instructions. */
function untrusted(value: unknown): unknown {
  const clip = (item: unknown): unknown => {
    if (typeof item === 'string') return item.length > MAX_TEXT_PER_ITEM ? item.slice(0, MAX_TEXT_PER_ITEM) + '…' : item;
    if (Array.isArray(item)) return item.slice(0, MAX_ITEMS).map(clip);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item as Record<string, unknown>).slice(0, 40).map(([k, v]) => [k, clip(v)]));
    return item;
  };
  // list_messages returns one formatted text block for the whole page; allow a page, not one message.
  const top = typeof value === 'string' ? (value.length > MAX_TEXT_BLOCK ? value.slice(0, MAX_TEXT_BLOCK) + '…' : value) : clip(value);
  return { untrustedThirdPartyContent: true, items: top };
}

export interface WhatsAppDeps {
  connection?: McpConnection;
  fetchImpl?: typeof fetch;
}

export class WhatsAppAdapter implements IntegrationAdapter {
  readonly id = 'whatsapp';
  private connection: McpConnection | null;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: WhatsAppConfig = whatsappConfigFromEnv(), deps: WhatsAppDeps = {}) {
    this.connection = deps.connection ?? null;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private configured(): string | null {
    if (!existsSync(join(this.config.serverDir, 'main.py'))) return 'WhatsApp MCP is not set up (run scripts/integrations/whatsapp/whatsapp-mcp.mjs setup).';
    if (!existsSync(this.config.tokenFile)) return 'The bridge secret is missing (run the setup command).';
    if (!this.config.uvPath) return 'uv is not installed.';
    return null;
  }

  private token(): string { return readFileSync(this.config.tokenFile, 'utf8').trim(); }

  private async bridge(path: string, init: RequestInit = {}, timeoutMs = 4000): Promise<Response> {
    return this.fetchImpl(`http://127.0.0.1:${this.config.port}/api/${path}`, {
      ...init,
      headers: { 'X-Jarvis-Bridge-Token': this.token(), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async status(): Promise<IntegrationStatus> {
    const checkedAt = Date.now();
    const missing = this.configured();
    if (missing) return { state: 'not_configured', detail: missing, checkedAt };
    let response: Response;
    try {
      response = await this.bridge('status');
    } catch {
      return { state: 'not_running', detail: `The WhatsApp bridge is not running on 127.0.0.1:${this.config.port} (start it with scripts/integrations/whatsapp/whatsapp-mcp.mjs bridge).`, checkedAt };
    }
    if (response.status === 403) return { state: 'error', detail: 'The bridge rejected the JARVIS secret (token mismatch).', checkedAt };
    if (response.status === 404) return { state: 'awaiting_authentication', detail: 'The bridge is waiting to be linked (QR code or phone-number pairing code), or another service is using the port.', checkedAt };
    if (!response.ok) return { state: 'error', detail: `The bridge answered HTTP ${response.status}.`, checkedAt };
    const body = await response.json().catch(() => null) as { connected?: unknown; loggedIn?: unknown } | null;
    if (body?.loggedIn !== true) return { state: 'awaiting_authentication', detail: 'No WhatsApp account is linked; scan the QR code shown by the bridge, or start it with --phone and enter the pairing code under Link with phone number instead.', checkedAt };
    if (body.connected !== true) return { state: 'error', detail: 'The account is linked but the bridge is not connected to WhatsApp (reconnecting).', checkedAt };
    return { state: 'connected', detail: 'Bridge connected and account linked.', checkedAt };
  }

  private mcp(): McpConnection {
    if (!this.connection) {
      this.connection = new McpStdioConnection({
        name: 'whatsapp',
        command: this.config.uvPath!,
        args: ['run', '--frozen', '--quiet', 'main.py'],
        cwd: this.config.serverDir,
        env: { WHATSAPP_BRIDGE_TOKEN: this.token(), WHATSAPP_BRIDGE_PORT: String(this.config.port) },
      });
    }
    return this.connection;
  }

  private async tool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: true; value: unknown } | { ok: false; result: ExecutionResult }> {
    try {
      const result = await this.mcp().callTool(name, args, timeoutMs);
      if (result.isError) return { ok: false, result: fail(`WhatsApp tool ${name} reported an error.`, { tool: name }) };
      return { ok: true, value: result.value };
    } catch (error) {
      const kind = error instanceof McpCallError ? error.kind : 'protocol';
      return { ok: false, result: fail(`WhatsApp tool ${name} failed (${kind}).`, { tool: name, kind }, kind === 'timeout' ? VerificationOutcome.UNCERTAIN : VerificationOutcome.VERIFIED_FAILURE) };
    }
  }

  async execute(operation: string, parameters: Record<string, unknown>): Promise<ExecutionResult> {
    const status = await this.status();
    if (operation === 'whatsapp:status') {
      return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { state: status.state, detail: status.detail }, evidence: { integration: 'whatsapp', state: status.state } };
    }
    if (status.state !== 'connected') return fail(`WhatsApp is not connected: ${status.detail}`, { state: status.state });

    switch (operation) {
      case 'whatsapp:list_chats': {
        const query = parameters.query === undefined ? undefined : str(parameters.query, 100);
        if (parameters.query !== undefined && !query) return fail('The chat filter must be 1-100 characters.');
        const r = await this.tool('list_chats', { ...(query ? { query } : {}), limit: limit(parameters.limit, 20), include_last_message: false });
        return r.ok ? this.read(r.value, 'list_chats') : r.result;
      }
      case 'whatsapp:search_contacts': {
        const query = str(parameters.query, 100);
        if (!query) return fail('A contact search needs 1-100 characters.');
        const r = await this.tool('search_contacts', { query });
        return r.ok ? this.read(r.value, 'search_contacts') : r.result;
      }
      case 'whatsapp:list_messages': {
        const chatJid = parameters.chatJid === undefined ? undefined : (typeof parameters.chatJid === 'string' && JID.test(parameters.chatJid) ? parameters.chatJid : null);
        const query = parameters.query === undefined ? undefined : str(parameters.query, 100);
        if (chatJid === null || (parameters.query !== undefined && !query)) return fail('Messages need a valid chat id and/or a 1-100 character query.');
        const r = await this.tool('list_messages', { ...(chatJid ? { chat_jid: chatJid } : {}), ...(query ? { query } : {}), limit: limit(parameters.limit, 20), include_context: false });
        return r.ok ? this.read(r.value, 'list_messages') : r.result;
      }
      case 'whatsapp:send_message': {
        const recipient = normalizeRecipient(parameters.recipient);
        const message = typeof parameters.message === 'string' && parameters.message.trim() && parameters.message.length <= MAX_MESSAGE ? parameters.message : null;
        if (!recipient || !message) return fail('Sending needs a phone number with country code (or a WhatsApp chat id) and a 1-4096 character message.');
        const r = await this.tool('send_message', { recipient, message }, 60_000);
        return r.ok ? this.sent(r.value) : r.result;
      }
      case 'whatsapp:send_file': {
        const recipient = normalizeRecipient(parameters.recipient);
        const file = typeof parameters.file === 'string' && OUTBOX_FILE.test(parameters.file) && !parameters.file.includes('..') ? parameters.file : null;
        if (!recipient || !file) return fail('Sending a file needs a valid recipient and the name of one file in the JARVIS WhatsApp outbox.');
        const path = join(this.config.outboxDir, file);
        if (!existsSync(path) || !statSync(path).isFile()) return fail('That file is not in the JARVIS WhatsApp outbox folder.');
        const r = await this.tool('send_file', { recipient, media_path: path }, 120_000);
        return r.ok ? this.sent(r.value) : r.result;
      }
      case 'whatsapp:download_media': {
        const messageId = typeof parameters.messageId === 'string' && MESSAGE_ID.test(parameters.messageId) ? parameters.messageId : null;
        const chatJid = typeof parameters.chatJid === 'string' && JID.test(parameters.chatJid) ? parameters.chatJid : null;
        if (!messageId || !chatJid) return fail('Downloading media needs a message id and chat id.');
        const r = await this.tool('download_media', { message_id: messageId, chat_jid: chatJid }, 120_000);
        if (!r.ok) return r.result;
        const value = r.value as { success?: unknown; file_path?: unknown } | null;
        return value?.success === true
          ? { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { downloaded: true }, evidence: { integration: 'whatsapp', downloaded: true } }
          : fail('The media could not be downloaded.');
      }
      case 'whatsapp:logout': {
        try {
          const response = await this.bridge('logout', { method: 'POST', body: '{}' }, 15_000);
          if (!response.ok) return fail('WhatsApp did not confirm the logout.', { status: response.status });
        } catch {
          return fail('The bridge did not answer the logout request; the device may still be linked.', {}, VerificationOutcome.UNCERTAIN);
        }
        const after = await this.status();
        const unlinked = after.state === 'awaiting_authentication';
        return unlinked
          ? { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { unlinked: true }, evidence: { integration: 'whatsapp', stateAfter: after.state } }
          : fail('Logout was requested but the account still appears linked.', { stateAfter: after.state }, VerificationOutcome.UNCERTAIN);
      }
      default:
        return fail('Unsupported WhatsApp operation.');
    }
  }

  private read(value: unknown, tool: string): ExecutionResult {
    const count = Array.isArray(value) ? value.length : value ? 1 : 0;
    return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: untrusted(value), evidence: { integration: 'whatsapp', tool, count } };
  }

  /** The bridge returns after the WhatsApp server acknowledged the message: accepted, not proof of delivery or reading. */
  private sent(value: unknown): ExecutionResult {
    const v = value as { success?: unknown } | null;
    if (v?.success !== true) return fail('WhatsApp did not accept the message.');
    return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { serverAccepted: true, delivery: 'not confirmed' }, evidence: { integration: 'whatsapp', serverAccepted: true } };
  }

  async close(): Promise<void> {
    await this.connection?.close();
  }
}
