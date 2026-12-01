/**
 * HTTP client for the loopback JARVIS /api/ide/* routes (E3:D4.20). The IDE key is sent only to a loopback http URL
 * (the same rule as the ingest client) and is never logged.
 */
import { request } from 'node:http';
import { requireLoopbackBase } from '../loopback';

export interface SseEvent { event: string; data: unknown }

/** Incremental server-sent-events parser: feed arbitrary chunks, get whole events. */
export class SseParser {
  private buffer = '';
  feed(chunk: string): SseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const events: SseEvent[] = [];
    let at: number;
    while ((at = this.buffer.indexOf('\n\n')) >= 0) {
      const block = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      const event = /^event: ?(.*)$/m.exec(block)?.[1]?.trim() ?? 'message';
      const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { events.push({ event, data: JSON.parse(data) }); } catch { /* ignore a malformed event */ }
    }
    return events;
  }
}

export interface IdeCallOptions { baseUrl: string; ideKey: string; timeoutMs?: number; signal?: AbortSignal }

function open(options: IdeCallOptions, method: 'GET' | 'POST', path: string, payload?: unknown) {
  const base = new URL(requireLoopbackBase(options.baseUrl));
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request({
      host: base.hostname.replace(/^\[|\]$/g, ''), port: base.port || 80, path, method, timeout: options.timeoutMs ?? 120_000,
      headers: { 'x-jarvis-ide-key': options.ideKey, accept: 'application/json, text/event-stream', ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) },
    }, resolve);
    req.on('timeout', () => req.destroy(new Error('JARVIS did not respond in time.')));
    req.on('error', (error) => reject(error));
    options.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    req.end(body);
  });
}

async function readBody(res: import('node:http').IncomingMessage, max = 2_000_000): Promise<string> {
  let text = '';
  res.setEncoding('utf8');
  for await (const chunk of res) { text += chunk as string; if (text.length > max) break; }
  return text;
}

export class IdeHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function ideGet(options: IdeCallOptions, path: string): Promise<unknown> {
  const res = await open(options, 'GET', path);
  const text = await readBody(res);
  if ((res.statusCode ?? 0) >= 400) throw new IdeHttpError(res.statusCode ?? 0, errorText(res.statusCode ?? 0, text));
  return JSON.parse(text);
}

export async function idePost(options: IdeCallOptions, path: string, payload: unknown): Promise<unknown> {
  const res = await open(options, 'POST', path, payload);
  const text = await readBody(res);
  if ((res.statusCode ?? 0) >= 400) throw new IdeHttpError(res.statusCode ?? 0, errorText(res.statusCode ?? 0, text));
  return JSON.parse(text);
}

function errorText(status: number, body: string): string {
  if (status === 401) return 'JARVIS rejected the IDE key. Run "JARVIS: Set IDE key" with a key from Studio or `npm run ide-key`.';
  if (status === 429) return 'JARVIS rate limit reached; wait a minute and try again.';
  try { const parsed = JSON.parse(body) as { error?: string }; if (parsed.error) return parsed.error; } catch { /* not JSON */ }
  return `JARVIS returned HTTP ${status}.`;
}

export interface ChatCallbacks {
  onMeta(meta: { model?: string; local?: boolean; sources?: string[]; droppedContext?: number }): void;
  onDelta(text: string): void;
}

/** Streams one chat reply. Resolves with the full text; rejects on transport/HTTP/stream errors. */
export async function streamChat(options: IdeCallOptions, payload: unknown, callbacks: ChatCallbacks): Promise<{ text: string; stopped: boolean }> {
  const res = await open(options, 'POST', '/api/ide/chat', payload);
  if ((res.statusCode ?? 0) >= 400) throw new IdeHttpError(res.statusCode ?? 0, errorText(res.statusCode ?? 0, await readBody(res)));
  const parser = new SseParser();
  let text = '';
  let stopped = false;
  res.setEncoding('utf8');
  for await (const chunk of res) {
    for (const event of parser.feed(chunk as string)) {
      const data = event.data as Record<string, unknown>;
      if (event.event === 'meta') callbacks.onMeta(data as Parameters<ChatCallbacks['onMeta']>[0]);
      else if (event.event === 'delta' && typeof data['text'] === 'string') { text += data['text']; callbacks.onDelta(data['text']); }
      else if (event.event === 'error') throw new IdeHttpError(502, typeof data['error'] === 'string' ? data['error'] : 'The model failed.');
      else if (event.event === 'done') stopped = data['stopped'] === true;
    }
  }
  return { text, stopped };
}
