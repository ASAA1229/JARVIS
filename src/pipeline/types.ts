/** Shared types for the JARVIS reasoning pipeline (used by Studio chat and the VS Code IDE chat). */
import type { AIChatOptions, AIMessage } from '../ai/aiProvider.js';

export type Intent = 'chat' | 'code' | 'research' | 'json' | 'action';
export const INTENTS: readonly Intent[] = ['chat', 'code', 'research', 'json', 'action'];

/** Optional local-model intent classifier. Returns undefined when it cannot decide. Never required. */
export type IntentClassifier = (text: string, signal?: AbortSignal) => Promise<Intent | undefined>;

export type ContextKind = 'memory' | 'conversation' | 'episode' | 'document' | 'graph' | 'rag';

/** One piece of reference evidence. Items from stores carry their approval status so validation can drop the rest. */
export interface ContextItem {
  label: string;
  content: string;
  kind: ContextKind;
  /** Anything other than 'approved' (or absent for sources that only ever return approved data) is dropped. */
  status?: string | undefined;
  revoked?: boolean | undefined;
  /** RAG citation number, shown as [n] in the answer. */
  citation?: number | undefined;
}

/** A model the pipeline may call. Handles are tried in order; fallback happens only before the first token. */
export interface ModelHandle {
  id: string;
  model: string;
  local: boolean;
  stream(messages: AIMessage[], options: AIChatOptions, signal: AbortSignal): AsyncIterable<string>;
  report?: ((ok: boolean) => void) | undefined;
}

export interface ModelRequest { model?: string | undefined; intent: Intent; containsPrivateData: boolean }

export interface PipelineRequest {
  /** Raw user text (already size-validated by the caller). */
  text: string;
  /** Conversation id: the Studio conversation id, or `ide:<keyId>` for the IDE. Keys short-term memory. */
  conversationId: string;
  deviceId?: string | undefined;
  source: 'studio' | 'ide';
  project?: string | undefined;
  model?: string | undefined;
  /** Bound local inference when a caller knows the expected response size. */
  maxTokens?: number | undefined;
  /** Prior turns, most recent last. Studio reads them from its store; the IDE extension sends them. */
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  persona: string;
  /** Extra system rules (for example the IDE edit protocol). */
  extraRules?: string | undefined;
  /** Extra system messages placed before the history (for example sanitised editor context). */
  extraSystem?: string[] | undefined;
  temperature?: number | undefined;
}

export interface PipelineMeta {
  model: string;
  local: boolean;
  intent: Intent;
  sources: string[];
  corrected: boolean;
  corrections: Array<{ from: string; to: string }>;
  notes: string[];
}

export type PipelineEvent =
  | { type: 'meta'; meta: PipelineMeta }
  | { type: 'delta'; text: string }
  | { type: 'done'; stopped: boolean; reply: string; model: string; local: boolean; fellBack: boolean }
  | { type: 'error'; kind: string; reply: string; model: string; local: boolean };

export interface PipelineLimits {
  /** Total characters allowed in the prompt (system + context + history + user). */
  maxPromptChars: number;
  maxContextItems: number;
  maxItemChars: number;
  maxReplyChars: number;
  /** A model that has not produced its first token within this time is abandoned for the next candidate. */
  firstTokenTimeoutMs: number;
  /** Hard ceiling for a whole reply. */
  totalTimeoutMs: number;
}

export const DEFAULT_LIMITS: PipelineLimits = {
  maxPromptChars: 48_000, maxContextItems: 14, maxItemChars: 2500, maxReplyChars: 20_000, firstTokenTimeoutMs: 90_000, totalTimeoutMs: 300_000,
};
