/** Knowledge validation: only approved, un-revoked, bounded evidence reaches the model (no-invention rule). */
import type { ContextItem, PipelineLimits } from './types.js';

export function isUsable(item: ContextItem): boolean {
  if (item.revoked) return false;
  if (item.status !== undefined && item.status !== 'approved') return false;
  return typeof item.content === 'string' && item.content.trim().length > 0;
}

export interface ValidatedContext { items: ContextItem[]; dropped: number }

export function validateContext(items: ContextItem[], limits: Pick<PipelineLimits, 'maxContextItems' | 'maxItemChars'>): ValidatedContext {
  const seen = new Set<string>();
  const kept: ContextItem[] = [];
  let dropped = 0;
  for (const item of items) {
    if (!isUsable(item)) { dropped += 1; continue; }
    const key = `${item.label}\u0000${item.content.slice(0, 120)}`;
    if (seen.has(key)) { dropped += 1; continue; }
    seen.add(key);
    if (kept.length >= limits.maxContextItems) { dropped += 1; continue; }
    kept.push({ ...item, content: item.content.slice(0, limits.maxItemChars) });
  }
  return { items: kept, dropped };
}

export const NO_INVENTION_RULE = 'No approved reference context matched this question. Do not invent facts, files, commits, tests, policies or history about the owner or their projects: say plainly that you have no record of it.';
export const CITATION_RULE = 'When you use a reference item, mention its label (for example episode:... or [1]) so the owner can check it.';
