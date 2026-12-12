/**
 * Generic MCP client over stdio, shared by every MCP-based integration.
 *
 * - The server process gets the SDK's minimal default environment plus only the variables the integration passes;
 *   JARVIS's own secrets (owner token, API keys) are never inherited.
 * - Server stderr is discarded: third-party servers may log message content.
 * - Every call has a timeout; a dropped connection is re-established once with back-off before the call fails.
 * - Tool results are returned as parsed JSON when the server sent JSON text, otherwise as text.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface McpServerLaunch {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  /** Extra environment variables for this server only. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface McpToolResult {
  readonly isError: boolean;
  /** Parsed JSON when the tool returned JSON text, else the joined text. */
  readonly value: unknown;
}

export class McpCallError extends Error {
  constructor(readonly kind: 'connect' | 'timeout' | 'protocol' | 'closed', message: string) {
    super(message);
    this.name = 'McpCallError';
  }
}

export interface McpConnection {
  listTools(timeoutMs?: number): Promise<string[]>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<McpToolResult>;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function decodeContent(content: unknown): unknown {
  if (!Array.isArray(content)) return null;
  const texts = content.filter((item): item is { type: 'text'; text: string } => !!item && (item as { type?: unknown }).type === 'text' && typeof (item as { text?: unknown }).text === 'string').map((item) => item.text);
  // FastMCP returns one text item per list element for list results.
  const parsed = texts.map((text) => { try { return JSON.parse(text) as unknown; } catch { return text; } });
  return parsed.length === 1 ? parsed[0] : parsed;
}

export class McpStdioConnection implements McpConnection {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;

  constructor(private readonly launch: McpServerLaunch, private readonly connectTimeoutMs = 20_000) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const transport = new StdioClientTransport({
        command: this.launch.command,
        args: [...this.launch.args],
        ...(this.launch.cwd ? { cwd: this.launch.cwd } : {}),
        env: { ...getDefaultEnvironment(), ...(this.launch.env ?? {}) },
        stderr: 'ignore',
      });
      const client = new Client({ name: 'jarvis', version: '1.0.0' });
      transport.onclose = () => { if (this.client === client) this.client = null; };
      try {
        await client.connect(transport, { timeout: this.connectTimeoutMs });
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw new McpCallError('connect', `${this.launch.name} MCP server did not start (${error instanceof Error ? error.name : 'error'})`);
      }
      this.client = client;
      return client;
    })();
    try { return await this.connecting; } finally { this.connecting = null; }
  }

  async listTools(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string[]> {
    const client = await this.connect();
    const result = await client.listTools(undefined, { timeout: timeoutMs });
    return result.tools.map((tool) => tool.name);
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<McpToolResult> {
    for (let attempt = 0; ; attempt += 1) {
      const client = await this.connect();
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
        const structured = (result as { structuredContent?: { result?: unknown } }).structuredContent;
        const value = structured && 'result' in structured ? structured.result : decodeContent(result.content);
        return { isError: result.isError === true, value };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/timed? ?out/i.test(message)) throw new McpCallError('timeout', `${this.launch.name} tool ${name} timed out`);
        const closed = this.client === null || /closed|not connected|EPIPE/i.test(message);
        if (closed && attempt === 0) {
          this.client = null;
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        throw new McpCallError(closed ? 'closed' : 'protocol', `${this.launch.name} tool ${name} failed`);
      }
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => undefined);
  }
}
