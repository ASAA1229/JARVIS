/**
 * Chat conversations kept locally in VS Code storage (never sent anywhere except as the history of a request to the
 * loopback JARVIS). Sizes are capped so the store cannot grow without bound.
 */

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  ts: number;
  /** Slash command that produced or started this message. */
  command?: string;
  /** How the UI should treat code blocks: commit blocks get a Commit button, deploy blocks need per-command confirmation. */
  kind?: 'normal' | 'commit' | 'deploy' | 'notice' | 'error';
  /** Index of the code block that holds the drafted commit message (kind 'commit'). */
  commitIndex?: number;
  /** Produced by agent mode: the agent loop itself reviews the proposed edits, so no separate Review button. */
  agent?: boolean;
  model?: string;
  local?: boolean;
  sources?: string[];
}

export interface Conversation { id: string; title: string; createdAt: number; updatedAt: number; messages: ChatMessage[] }
export interface ConversationSummary { id: string; title: string; updatedAt: number; count: number }

export interface MementoLike { get<T>(key: string, fallback: T): T; update(key: string, value: unknown): PromiseLike<void> | void }

export const CONVERSATION_LIMITS = { conversations: 40, messages: 80, messageChars: 60_000, titleChars: 60 } as const;
const KEY = 'jarvis.conversations';
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export class ConversationStore {
  private items: Conversation[];

  constructor(private readonly memento: MementoLike) {
    const stored = memento.get<Conversation[]>(KEY, []);
    this.items = Array.isArray(stored) ? stored.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages)) : [];
  }

  private save(): void {
    this.items.sort((a, b) => b.updatedAt - a.updatedAt);
    this.items = this.items.slice(0, CONVERSATION_LIMITS.conversations);
    void this.memento.update(KEY, this.items);
  }

  list(): ConversationSummary[] {
    return [...this.items].sort((a, b) => b.updatedAt - a.updatedAt).map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.messages.length }));
  }

  get(id: string): Conversation | undefined { return this.items.find((c) => c.id === id); }

  create(title = 'New chat', now = Date.now()): Conversation {
    const conversation: Conversation = { id: newId(), title: title.slice(0, CONVERSATION_LIMITS.titleChars), createdAt: now, updatedAt: now, messages: [] };
    this.items.unshift(conversation);
    this.save();
    return conversation;
  }

  append(id: string, message: Omit<ChatMessage, 'id' | 'ts'> & { id?: string; ts?: number }): ChatMessage {
    const conversation = this.get(id);
    if (!conversation) throw new Error('Conversation not found.');
    const full: ChatMessage = { ...message, id: message.id ?? newId(), ts: message.ts ?? Date.now(), content: message.content.slice(0, CONVERSATION_LIMITS.messageChars) };
    conversation.messages.push(full);
    if (conversation.messages.length > CONVERSATION_LIMITS.messages) conversation.messages.splice(0, conversation.messages.length - CONVERSATION_LIMITS.messages);
    conversation.updatedAt = full.ts;
    if (conversation.title === 'New chat' && full.role === 'user') conversation.title = titleFrom(full.content);
    this.save();
    return full;
  }

  replaceContent(id: string, messageId: string, content: string): void {
    const message = this.get(id)?.messages.find((m) => m.id === messageId);
    if (message) { message.content = content.slice(0, CONVERSATION_LIMITS.messageChars); this.save(); }
  }

  rename(id: string, title: string): void {
    const conversation = this.get(id);
    if (conversation && title.trim()) { conversation.title = title.trim().slice(0, CONVERSATION_LIMITS.titleChars); this.save(); }
  }

  delete(id: string): void { this.items = this.items.filter((c) => c.id !== id); this.save(); }

  /** Recent user/assistant turns for the model; notices and errors are not history. */
  history(id: string, maxMessages = 12): Array<{ role: 'user' | 'assistant'; content: string }> {
    const conversation = this.get(id);
    if (!conversation) return [];
    return conversation.messages.filter((m) => m.kind !== 'notice' && m.kind !== 'error').slice(-maxMessages).map((m) => ({ role: m.role, content: m.content }));
  }
}

export function titleFrom(text: string): string {
  const line = (text.split('\n').find((part) => part.trim()) ?? 'New chat').trim();
  return line.length > CONVERSATION_LIMITS.titleChars ? line.slice(0, CONVERSATION_LIMITS.titleChars - 1) + '…' : line;
}
