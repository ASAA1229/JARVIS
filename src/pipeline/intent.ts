/** Rule-based intent detection (chat / code / research / json / action) with an optional local-model fallback. */
import type { Intent, IntentClassifier } from './types.js';
import { INTENTS } from './types.js';

const FENCE = /```/;
const CODE_WORDS = /\b(function|class|interface|refactor|compile|typescript|javascript|python|bug|stack ?trace|exception|unit test|regex|sql query|api endpoint|git (?:diff|commit|rebase)|npm|pull request|lint|debug|implement|variable)\b/i;
const CODE_SHAPES = /(=>|\bconst\s+\w+\s*=|\bdef\s+\w+\(|\bimport\s+.+\s+from\b|\w+\(\)\s*\{|#include\b)/;
const JSON_WORDS = /\b(json|schema|yaml|convert (?:this )?to (?:json|yaml)|parse (?:this )?(?:json|payload)|payload)\b/i;
const ACTION_WORDS = /^(?:please\s+)?(?:open|launch|start|close|run|install|uninstall|delete|remove|send|call|text|message|email|book|schedule|buy|pay|download|shut ?down|restart|turn (?:on|off)|set (?:an? )?(?:alarm|reminder|timer))\b/i;
const RESEARCH_WORDS = /\b(research|compare|comparison|summari[sz]e|summary|what is|what are|who is|why does|how does|explain|latest|pros and cons|difference between|sources?|cite|according to|find (?:out|information))\b/i;

/** Deterministic classification. Returns the intent and whether the rules were confident. */
export function detectIntentByRules(text: string): { intent: Intent; confident: boolean } {
  const trimmed = text.trim();
  if (FENCE.test(trimmed) || CODE_SHAPES.test(trimmed)) return { intent: 'code', confident: true };
  if (ACTION_WORDS.test(trimmed)) return { intent: 'action', confident: true };
  if (/^[[{][\s\S]*[\]}]$/.test(trimmed) || JSON_WORDS.test(trimmed)) return { intent: 'json', confident: true };
  if (CODE_WORDS.test(trimmed)) return { intent: 'code', confident: true };
  if (RESEARCH_WORDS.test(trimmed)) return { intent: 'research', confident: trimmed.length > 24 };
  return { intent: 'chat', confident: trimmed.split(/\s+/).length <= 12 };
}

export async function detectIntent(text: string, classifier?: IntentClassifier, signal?: AbortSignal): Promise<Intent> {
  const ruled = detectIntentByRules(text);
  if (ruled.confident || !classifier) return ruled.intent;
  try {
    const guess = await classifier(text, signal);
    // Only a known label is accepted; anything else keeps the rule result.
    if (guess && INTENTS.includes(guess)) return guess;
  } catch { /* the local model is optional */ }
  return ruled.intent;
}

/** Whether the question is about the owner's own material and must be answered only from retrieved evidence. */
export function needsGrounding(intent: Intent, text: string): boolean {
  if (intent === 'research') return true;
  return /\b(my|our|mine)\b.*\b(code|project|commit|repo|file|notes?|memory|decision|plan|work|episode|test)s?\b/i.test(text)
    || /\b(remember|did i|have i|last time|earlier)\b/i.test(text);
}

export const INTENT_TO_TASK = { chat: 'chat', action: 'chat', code: 'code', research: 'reasoning', json: 'extract' } as const satisfies Record<Intent, string>;
