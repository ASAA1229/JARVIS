/** Model selection and streaming with fallback and timeouts. */
import type { AIChatOptions, AIMessage } from '../ai/aiProvider.js';
import { getLlmOrchestrator, type LlmOrchestrator } from '../ai/llmOrchestrator.js';
import { INTENT_TO_TASK } from './intent.js';
import type { ModelHandle, ModelRequest } from './types.js';

export class ModelTimeoutError extends Error {
  constructor(readonly phase: 'first_token' | 'total') { super(`model_timeout_${phase}`); this.name = 'ModelTimeoutError'; }
}

export interface StreamOutcome { model: string; local: boolean; fellBack: boolean; attempts: Array<{ model: string; ok: boolean; error?: string }> }

/**
 * Streams from the first candidate that produces a token. A candidate that throws or exceeds the first-token
 * timeout before emitting anything is abandoned for the next one; after the first token an error is surfaced
 * (no mixed output from two models). Aborting `signal` stops everything.
 */
export async function* streamWithFallback(
  candidates: ModelHandle[], messages: AIMessage[], options: AIChatOptions, signal: AbortSignal,
  timeouts: { firstTokenMs: number; totalMs: number },
): AsyncGenerator<string, StreamOutcome> {
  const attempts: StreamOutcome['attempts'] = [];
  if (!candidates.length) throw new Error('no_model_available');
  const startedAt = Date.now();
  let lastError: unknown;
  for (const candidate of candidates) {
    if (signal.aborted) break;
    const local = new AbortController();
    const onAbort = () => local.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut: ModelTimeoutError | undefined;
    const arm = (ms: number, phase: 'first_token' | 'total') => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timedOut = new ModelTimeoutError(phase); local.abort(); }, Math.max(1, ms));
    };
    arm(timeouts.firstTokenMs, 'first_token');
    let emitted = false;
    try {
      for await (const piece of candidate.stream(messages, options, local.signal)) {
        if (timedOut) break;
        if (!emitted) { emitted = true; arm(timeouts.totalMs - (Date.now() - startedAt), 'total'); }
        yield piece;
      }
      if (timedOut) throw timedOut;
      candidate.report?.(true);
      attempts.push({ model: candidate.model, ok: true });
      return { model: candidate.model, local: candidate.local, fellBack: attempts.length > 1, attempts };
    } catch (error) {
      if (signal.aborted) throw error;
      const failure = timedOut ?? error;
      candidate.report?.(false);
      attempts.push({ model: candidate.model, ok: false, error: failure instanceof Error ? failure.message : 'error' });
      lastError = failure;
      if (emitted) throw failure;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
  throw lastError ?? new Error('no_model_available');
}

/**
 * Candidate handles from the multi-model orchestrator plan (local first; private data never plans a cloud model).
 * One handle per planned model so streamWithFallback can fall back across them.
 */
export async function orchestratorCandidates(request: ModelRequest, orchestrator: LlmOrchestrator = getLlmOrchestrator()): Promise<ModelHandle[]> {
  const task = INTENT_TO_TASK[request.intent];
  const plan = await orchestrator.plan({ task, messages: [], containsPrivateData: request.containsPrivateData });
  return plan.candidates.map((candidate): ModelHandle => ({
    id: candidate.provider, model: candidate.model, local: candidate.local,
    async *stream(messages: AIMessage[], options: AIChatOptions, signal: AbortSignal) {
      for await (const event of orchestrator.stream({
        task, messages, containsPrivateData: request.containsPrivateData, options,
        only: { provider: candidate.provider, model: candidate.model },
      }, signal)) if (event.type === 'delta') yield event.text;
    },
  }));
}
