/**
 * Self-learning loop (E3:D4.26).
 *
 * Records learning EVENTS (a successful interaction with positive feedback, an accepted correction, a used
 * term, a verified fact) and turns the strong ones into PENDING memory candidates. It never approves anything:
 * every candidate waits in the existing consent queue (MemoryManager) for the owner. Learning can be disabled,
 * in which case nothing is recorded. Quality is measured by the existing LearningQualityEvaluator.
 */
import { randomBytes } from 'node:crypto';
import { redactText } from '../../learning/redaction.js';
import type { LearningQualitySummary } from '../learningQualityEvaluator.js';
import type { MemoryManager } from '../memoryManager.js';
import type { LearningEventRecord, StorageRepository } from '../../storage/repository.js';

export type LearningEventKind = LearningEventRecord['kind'];
export const LEARNING_EVENT_KINDS: readonly LearningEventKind[] = ['positive_interaction', 'accepted_correction', 'used_term', 'verified_fact'];

export interface LearningEventInput {
  kind: LearningEventKind;
  text: string;
  project?: string | undefined;
  ref?: string | undefined;
  /** positive_interaction only: the owner's feedback. Anything but 'good' is not learned from. */
  rating?: 'good' | 'bad' | undefined;
}

export interface ProposeResult {
  considered: number;
  proposed: number;
  duplicates: number;
  skipped: number;
  candidateIds: string[];
}

export interface LearningLoopMetrics {
  events: Record<LearningEventKind, number>;
  waiting: number;
  candidatesProposed: number;
  quality: LearningQualitySummary;
}

/** A term must be used this many times before it is proposed as a preferred term. */
export const TERM_USE_THRESHOLD = 3;
const MAX_EVENT_CHARS = 1000;

export class SelfLearningLoop {
  constructor(private readonly repo: StorageRepository, private readonly manager: MemoryManager, private readonly now: () => number = Date.now) {}

  /** Returns null when the owner has switched learning off. */
  recordEvent(input: LearningEventInput): LearningEventRecord | null {
    if (!LEARNING_EVENT_KINDS.includes(input?.kind)) throw new Error('Unknown learning event kind.');
    if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('Learning event text is required.');
    if (!this.manager.isLearningEnabled()) return null;
    if (input.kind === 'positive_interaction' && input.rating !== 'good') return null; // only positive feedback teaches
    const event: LearningEventRecord = {
      id: randomBytes(12).toString('hex'), kind: input.kind, text: redactText(input.text).trim().slice(0, MAX_EVENT_CHARS),
      project: input.project?.slice(0, 120) || undefined, ref: input.ref?.slice(0, 80) || undefined, processed: 0, createdAt: this.now(),
    };
    this.repo.learningEvents.put(event);
    this.metric('learning.event', 1, { kind: event.kind });
    return event;
  }

  /** Turn waiting events into pending candidates. Never approves. */
  async propose(deviceId: string): Promise<ProposeResult> {
    const result: ProposeResult = { considered: 0, proposed: 0, duplicates: 0, skipped: 0, candidateIds: [] };
    if (!this.manager.isLearningEnabled()) return result;
    const waiting = this.repo.learningEvents.list({ where: { processed: 0 } });
    const termGroups = new Map<string, LearningEventRecord[]>();
    const done = (events: LearningEventRecord[], candidateId?: string) => {
      for (const event of events) this.repo.learningEvents.put({ ...event, processed: 1, ...(candidateId ? { candidateId } : {}) });
    };
    for (const event of waiting) {
      if (event.kind === 'used_term') {
        const key = event.text.toLowerCase();
        termGroups.set(key, [...(termGroups.get(key) ?? []), event]);
        continue;
      }
      result.considered += 1;
      const outcome = await this.tryPropose(deviceId, event, 'general', this.describe(event));
      this.tally(result, outcome);
      done([event], outcome.id);
    }
    for (const events of termGroups.values()) {
      if (events.length < TERM_USE_THRESHOLD) continue; // keep waiting until the term is used often enough
      result.considered += 1;
      const outcome = await this.tryPropose(deviceId, events[0]!, 'preference', `The owner often uses the term "${events[0]!.text}".`);
      this.tally(result, outcome);
      done(events, outcome.id);
    }
    this.metric('learning.proposed', result.proposed);
    return result;
  }

  private describe(event: LearningEventRecord): string {
    switch (event.kind) {
      case 'accepted_correction': return `Correction the owner accepted: ${event.text}`;
      case 'verified_fact': return `Verified fact: ${event.text}`;
      default: return `Worked well for the owner: ${event.text}`;
    }
  }

  private async tryPropose(deviceId: string, event: LearningEventRecord, category: 'general' | 'preference', content: string): Promise<{ id?: string; status: 'proposed' | 'duplicate' | 'skipped' }> {
    try {
      const candidate = await this.manager.proposeChecked(deviceId, category, content.slice(0, 3900), { kind: event.kind === 'verified_fact' ? 'task' : event.kind === 'positive_interaction' ? 'conversation' : 'feedback', ref: `loop:${event.kind}` });
      return { id: candidate.id, status: 'proposed' };
    } catch (error) {
      // Duplicates and content-rule rejections (credentials, instruction-like text) are not learned.
      return { status: error instanceof Error && /already|similar/i.test(error.message) ? 'duplicate' : 'skipped' };
    }
  }

  private tally(result: ProposeResult, outcome: { id?: string; status: 'proposed' | 'duplicate' | 'skipped' }): void {
    if (outcome.status === 'proposed') { result.proposed += 1; if (outcome.id) result.candidateIds.push(outcome.id); }
    else if (outcome.status === 'duplicate') result.duplicates += 1;
    else result.skipped += 1;
  }

  private metric(name: string, value: number, tags?: Record<string, string>): void {
    try { this.repo.metrics.put({ id: randomBytes(8).toString('hex'), name, value, ...(tags ? { tags } : {}), createdAt: this.now() }); } catch { /* telemetry must not break learning */ }
  }

  metrics(): LearningLoopMetrics {
    const events = Object.fromEntries(LEARNING_EVENT_KINDS.map((kind) => [kind, this.repo.learningEvents.count({ kind })])) as Record<LearningEventKind, number>;
    const proposed = this.repo.metrics.list({ where: { name: 'learning.proposed' } }).reduce((sum, metric) => sum + metric.value, 0);
    return {
      events,
      waiting: this.repo.learningEvents.count({ processed: 0 }),
      candidatesProposed: proposed,
      quality: this.manager.quality.summary(),
    };
  }
}
