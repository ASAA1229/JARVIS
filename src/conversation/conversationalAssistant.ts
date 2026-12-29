/**
 * JARVIS conversational agent.
 * Uses versioned role-separated prompts and a locally validated JSON response contract.
 * It never executes tools; action-like requests are delegated to the policy-controlled planner.
 */
import { providerRouter } from '../ai/providerRouter.js';
import { ollamaEnabled } from '../ai/modelHosts.js';
import { chatCompletion, ProviderCallError } from '../ai/providerClient.js';
import {
  buildConversationPrompt,
  CONVERSATION_RESPONSE_SCHEMA,
  parseConversationModelResponse,
  PromptMemoryItem,
  PromptConversationMessage,
} from './promptContract.js';

export interface ConversationMemory extends PromptMemoryItem {}

const MAX_REQUEST_LENGTH = 6000;

export interface ConversationalAnswerResult {
  answer: string;
  persistInHistory: boolean;
  /** Set when no model answer came back; the answer then explains this reason. */
  failure?: ConversationFailureReason;
}

function normalized(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function isActionRequest(text: string): boolean {
  return /\b(open|launch|bring\s+up|close|quit|exit|start|stop|click|type|paste|copy|zoom|press|run|execute|delete|remove|restore|create file|write file|edit file|read file|list files|search files|schedule|cancel schedule|remember|forget|save|(?:list|show) (?:my )?memories|what do you remember|(?:update|correct) memory|send|call|message|install|shutdown|restart|list windows|show windows|show my windows|(?:what|which) (?:apps?|windows|applications|programs) (?:are )?(?:open|running|installed)|(?:what|which|tell me|get|check|show) (?:is |me )?(?:the )?(?:os version|windows version|system memory|memory usage|ram usage|battery status|(?:[a-z]: )?(?:drive )?disk space)|switch to|focus|(?:list|show) (?:my )?schedules|every \d+ (?:minutes?|hours?)|find (?:a )?files?|(?:create|make|write|save) (?:a )?(?:new )?file|in file|show (?:me )?(?:the |my )?files?|show me file|list (?:the )?installed apps?|show (?:the )?installed apps?|discover installed apps|draft email|compose email|whatsapp|sms)\b|(?:write|enter)\s+.{1,500}\s+(?:in|into)\s+[a-z0-9._-]{1,64}\b/i.test(text);
}

function identityAnswer(text: string, memory: ConversationMemory[]): string | null {
  const value = normalized(text);
  if (/^(hi|hello|hey|good morning|good afternoon|good evening)( jarvis)?$/.test(value)) {
    return 'Hello, sir. How can I help you today?';
  }
  if (/^(who are you|what are you|introduce yourself|tell me about yourself|tell me about jarvis|describe yourself)$/.test(value)) {
    return 'I am JARVIS, your personal AI assistant, built by you. I am designed to answer questions, help with software and everyday tasks, and interact with supported applications through the security and approval controls you established. My capabilities depend on the integrations currently available, and I will tell you when something is not supported.';
  }
  if (/^(who created you|who built you|who made you)$/.test(value)) {
    return 'You created me, sir. You are developing JARVIS as your personal AI assistant, with the long-term goal of building a secure assistant that can work across your devices.';
  }
  if (/^(tell me about myself|tell me about me|what do you know about me|who am i|describe me|what are my interests|what projects am i working on|what do you remember about me)$/.test(value)) {
    if (!memory.length) {
      return 'Sir, I do not have any owner memories available to this session. I know from this project context that you are developing JARVIS, but I do not want to guess at other personal details.';
    }
    const items = memory.slice(0, 8).map((item) => item.content.trim()).filter(Boolean);
    return items.length
      ? 'Sir, here is what I can confirm from the personal information available to me:\n' + items.map((item) => '- ' + item).join('\n')
      : 'Sir, I do not have any relevant personal memories available right now.';
  }
  if (/^(what is artificial intelligence|define artificial intelligence|what is ai)$/.test(value)) {
    return 'Artificial intelligence (AI) is a field of computing focused on building systems that perform tasks such as understanding language, recognizing patterns, solving problems, and generating content. Different AI systems use different techniques, and not every system learns or reasons in the same way.';
  }
  if (/^(what is generative ai|define generative ai)$/.test(value)) {
    return 'Generative AI is a type of AI that creates new content—such as text, code, images, audio, or video—based on patterns learned from training data. A language model can generate an answer from your prompt and relevant context; retrieval tools can provide supporting information from your own approved data.';
  }
  if (/^(what is machine learning|define machine learning)$/.test(value)) {
    return 'Machine learning is a branch of AI in which a system learns patterns from data to make predictions or produce outputs, rather than relying only on hand-written rules. Examples include spam detection, recommendations, and image classification.';
  }
  return null;
}


/** Ollama context window used for conversation (num_ctx), and the share of it kept free for the reply. */
export const CONVERSATION_CONTEXT_TOKENS = 4096;
export const CONVERSATION_REPLY_TOKENS = 1024;
/**
 * Conservative characters-per-token for the JSON-encoded prompt. Real English text is closer to 4; JSON escaping and
 * the chat template push it down, so 3 keeps the prompt inside the window instead of letting Ollama cut it.
 */
const CHARS_PER_TOKEN = 3;
export const CONVERSATION_PROMPT_CHAR_BUDGET = (CONVERSATION_CONTEXT_TOKENS - CONVERSATION_REPLY_TOKENS) * CHARS_PER_TOKEN;
/**
 * History beyond the last few turns costs a CPU-only machine tens of seconds of prompt reading and makes small local
 * models echo the history instead of answering. Measured on the owner's laptop (llama3.2:1b, CPU): ~9,000 characters
 * of history took 86 s and produced an unusable reply.
 */
export const CONVERSATION_HISTORY_CHAR_BUDGET = 4000;

/**
 * Keep the newest history messages that fit in the characters left after the fixed prompt. Whole messages only, in
 * their original order; older turns are dropped first. On a CPU-only machine every extra token costs prompt-reading
 * time, and an overflowing prompt is silently truncated by Ollama, which produces unusable replies.
 */
export function fitHistoryToBudget(history: PromptConversationMessage[], availableChars: number): PromptConversationMessage[] {
  const kept: PromptConversationMessage[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]!;
    const cost = JSON.stringify({ role: item.role, content: item.content }).length + 1;
    if (used + cost > availableChars) break;
    used += cost;
    kept.unshift(item);
  }
  return kept;
}

function promptChars(messages: Array<{ content: string }>): number {
  return messages.reduce((total, message) => total + message.content.length, 0);
}

type GenerationOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: ConversationFailureReason; detail?: { seconds?: number; status?: number } };

export type ConversationFailureReason = 'timeout' | 'unreachable' | 'cooldown' | 'unusable_reply' | 'http_error' | 'rate_limited' | 'not_configured';

async function generateWithConfiguredModel(text: string, memory: ConversationMemory[], history: PromptConversationMessage[]): Promise<GenerationOutcome> {
  // Adaptive routing (US-059): local first; personal memory or history => local only;
  // a cloud provider is used only when the owner authorized it for this task type.
  const containsPrivateData = memory.length > 0 || history.length > 0;
  let last: GenerationOutcome = { ok: false, reason: 'not_configured' };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const decision = providerRouter.route({ taskType: 'conversation', containsPrivateData, formats: ['ollama'] });
    const provider = decision.provider;
    if (!provider) {
      if (last.ok === false && last.reason !== 'not_configured') return last;
      const seconds = providerRouter.retryInSeconds('local');
      return seconds > 0 ? { ok: false, reason: 'cooldown', detail: { seconds } } : { ok: false, reason: 'not_configured' };
    }
    const memories = provider.local ? memory.slice(0, 5) : [];
    const fixedChars = promptChars(buildConversationPrompt({ request: text, memories, history: [] }));
    const fittedHistory = provider.local ? fitHistoryToBudget(history, Math.min(CONVERSATION_HISTORY_CHAR_BUDGET, CONVERSATION_PROMPT_CHAR_BUDGET - fixedChars)) : [];
    const messages = buildConversationPrompt({
      request: text,
      // Personal context never leaves the device, even if routing is misconfigured.
      memories,
      history: fittedHistory,
    });
    const controller = new AbortController();
    const timeoutMs = provider.timeoutMs ?? 120_000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const content = await chatCompletion(provider, messages, {
        temperature: 0.35, json: true,
        // Small local models often omit required fields; Ollama's structured output makes the reply follow the schema,
        // and parseConversationModelResponse still validates it locally.
        ...(provider.format === 'ollama' ? { contextTokens: CONVERSATION_CONTEXT_TOKENS, maxTokens: CONVERSATION_REPLY_TOKENS, jsonSchema: CONVERSATION_RESPONSE_SCHEMA as unknown as Record<string, unknown> } : {}),
      }, controller.signal);
      providerRouter.reportSuccess(provider.id);
      let decoded: unknown;
      try {
        decoded = JSON.parse(content);
      } catch {
        return { ok: false, reason: 'unusable_reply' };
      }
      const structured = parseConversationModelResponse(decoded);
      if (!structured) return { ok: false, reason: 'unusable_reply' };
      return {
        ok: true,
        text: structured.followUpQuestion ? structured.answer + '\n\n' + structured.followUpQuestion : structured.answer,
      };
    } catch (error) {
      if (!(error instanceof ProviderCallError) || error.kind === 'invalid_response') return { ok: false, reason: 'unusable_reply' };
      providerRouter.reportFailure(provider.id, error.kind);
      if (error.kind === 'timeout') {
        // The model is running but slow; a second full-length attempt would only double the wait.
        return { ok: false, reason: 'timeout', detail: { seconds: Math.round(timeoutMs / 1000) } };
      }
      last = error.kind === 'network' ? { ok: false, reason: 'unreachable' }
        : error.kind === 'rate_limited' ? { ok: false, reason: 'rate_limited' }
        : { ok: false, reason: 'http_error', ...(error.status ? { detail: { status: error.status } } : {}) };
    } finally {
      clearTimeout(timeout);
    }
  }
  return last;
}

/** What the owner sees when no answer came back: the actual reason, never a guess. */
export function conversationFailureMessage(reason: ConversationFailureReason, detail: { seconds?: number; status?: number } = {}): string {
  switch (reason) {
    case 'timeout':
      return `The local model (Ollama) is running but did not answer within ${detail.seconds ?? 'the configured'} seconds, sir. On this machine long conversations are slow to process; try a shorter question or start a new conversation.`;
    case 'unreachable':
      return 'I could not reach Ollama, sir. Check that Ollama is running and that OLLAMA_URL points to it.';
    case 'cooldown':
      return `Ollama failed on recent requests, so I am pausing it for ${detail.seconds ?? 60} more seconds, sir. Ask again after that.`;
    case 'unusable_reply':
      return 'Ollama answered, sir, but the reply was not in the format JARVIS requires, so I discarded it. Please rephrase or ask again.';
    case 'http_error':
      return `Ollama returned an error${detail.status ? ` (HTTP ${detail.status})` : ''}, sir. Check that the model in OLLAMA_MODEL is installed (ollama pull).`;
    case 'rate_limited':
      return 'The AI provider is rate limiting requests, sir. Please wait a moment and ask again.';
    case 'not_configured':
    default:
      if (!ollamaEnabled()) {
        return 'JARVIS is running without a language model (degraded mode), sir. Device control, approvals, memory and reminders still work; to enable chat, set JARVIS_AI_PROVIDER=ollama with OLLAMA_URL / OLLAMA_MODEL (or configure an authorized cloud provider) and restart.';
      }
      return 'No AI provider is available for this request, sir. Configure OLLAMA_URL / OLLAMA_MODEL for the local model. Cloud providers are used only when configured and authorized by you, and never for requests that include personal memory.';
  }
}

/**
 * Returns a conversational answer when the request is not an action directive.
 * null means the existing policy-controlled planner should handle the request.
 */
export async function answerConversationalMessageResult(
  requestText: string,
  memory: ConversationMemory[] = [],
  history: PromptConversationMessage[] = [],
): Promise<ConversationalAnswerResult | null> {
  const text = requestText.trim();
  if (!text || text.length > MAX_REQUEST_LENGTH || isActionRequest(text)) return null;

  const deterministic = identityAnswer(text, memory);
  if (deterministic) return { answer: deterministic, persistInHistory: true };

  const minimizedMemory = memory
    .filter((item) => item && typeof item.content === 'string' && item.content.trim())
    .slice(0, 5)
    .map((item) => ({ content: item.content.slice(0, 500), category: item.category }));
  const boundedHistory = history.slice(-20).filter((item) =>
    (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string' && item.content.trim(),
  ).map((item) => ({ role: item.role, content: item.content.slice(0, 4000) }));
  const generated = await generateWithConfiguredModel(text, minimizedMemory, boundedHistory);
  if (generated.ok) return { answer: generated.text, persistInHistory: true };

  return { answer: conversationFailureMessage(generated.reason, generated.detail), persistInHistory: false, failure: generated.reason };
}

/** Backwards-compatible string API for callers that only need the displayed answer. */
export async function answerConversationalMessage(
  requestText: string,
  memory: ConversationMemory[] = [],
  history: PromptConversationMessage[] = [],
): Promise<string | null> {
  const result = await answerConversationalMessageResult(requestText, memory, history);
  return result?.answer ?? null;
}
