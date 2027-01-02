/**
 * Memory layers (E3:D4.26): one approval-aware API over five layers.
 *
 *   short_term      conversation window + deterministic summary; expiring, not "learned", no approval
 *   long_term       approved facts (mirrored into the encrypted PersonalMemoryStore so chat retrieval sees them)
 *   preference      approved owner preferences (mirrored the same way)
 *   project         per repo/project knowledge, built from owner-APPROVED episodes
 *   organizational  approved org documents and terms
 *
 * remember() only ever creates PENDING items for the durable layers; nothing is recallable until the owner
 * approves it (approve()). rememberApproved() is for callers that already hold an owner approval
 * (an approved episode, an approved org document). forget() cascades to the mirrored memory and its
 * derived copies (embedding index, version history, working memory).
 */
import { createHash, randomBytes } from 'node:crypto';
import { redactText } from '../../learning/redaction.js';
import { episodeToText, type StoredEpisode } from '../../learning/episodeStore.js';
import type { MemoryManager } from '../memoryManager.js';
import { PersonalMemoryStore, type MemoryCategory, type PersonalMemory } from '../personalMemoryStore.js';
import { scrubDeletedText } from '../../storage/deletedText.js';
import type { MemoryItemRecord, MemoryLayerName, StorageRepository } from '../../storage/repository.js';

export const MEMORY_LAYERS: readonly MemoryLayerName[] = ['short_term', 'long_term', 'preference', 'project', 'organizational'];
export const DURABLE_LAYERS: readonly MemoryLayerName[] = ['long_term', 'preference', 'project', 'organizational'];
const MAX_ITEM_CHARS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RememberInput {
  content: string;
  project?: string | undefined;
  source?: string | undefined;
  /** short_term only: lifetime override. */
  ttlMs?: number | undefined;
  /** short_term only: conversation the item belongs to. */
  conversationId?: string | undefined;
}

export interface RecallOptions {
  layers?: readonly MemoryLayerName[] | undefined;
  project?: string | undefined;
  limit?: number | undefined;
}

export interface RecallHit {
  id: string;
  layer: MemoryLayerName;
  content: string;
  score: number;
  project?: string | undefined;
  source?: string | undefined;
}

export interface LayerCounts {
  short_term: number;
  long_term: number;
  preference: number;
  project: number;
  organizational: number;
  pending: number;
}

export interface MemoryLayersOptions {
  now?: () => number;
  /** Maximum short-term items kept per conversation. */
  shortTermWindow?: number;
  shortTermTtlMs?: number;
}

export class MemoryLayerError extends Error {}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2);
}

export class MemoryLayers {
  private readonly now: () => number;
  private readonly window: number;
  private readonly shortTtl: number;

  constructor(readonly repo: StorageRepository, readonly manager?: MemoryManager, options: MemoryLayersOptions = {}) {
    this.now = options.now ?? Date.now;
    this.window = options.shortTermWindow ?? 50;
    this.shortTtl = options.shortTermTtlMs ?? DAY_MS;
  }

  // ---- write path ----

  private clean(layer: MemoryLayerName, input: RememberInput): string {
    if (!MEMORY_LAYERS.includes(layer)) throw new MemoryLayerError(`Unknown memory layer "${String(layer)}".`);
    if (!input || typeof input.content !== 'string') throw new MemoryLayerError('content is required.');
    const content = redactText(input.content).trim();
    if (!content || content.length > MAX_ITEM_CHARS) throw new MemoryLayerError(`Memory content must contain 1-${MAX_ITEM_CHARS} characters.`);
    // Same content rules as long-term memory: no credentials, no instruction-like text.
    if (this.manager) this.manager.longTerm.assertStorable(layer === 'preference' ? 'preference' : layer === 'project' ? 'project' : 'general', content);
    return content;
  }

  /**
   * Short-term: stored immediately (expiring window). Durable layers: stored as PENDING; the owner must
   * approve before the item can be recalled. Never learns without approval.
   */
  remember(layer: MemoryLayerName, input: RememberInput): MemoryItemRecord {
    const content = this.clean(layer, input);
    const now = this.now();
    const item: MemoryItemRecord = {
      id: randomBytes(12).toString('hex'), layer, content,
      project: input.project?.slice(0, 120) || undefined,
      source: input.source?.slice(0, 120) || 'layer-api',
      status: layer === 'short_term' ? 'approved' : 'pending',
      createdAt: now, updatedAt: now,
      ...(layer === 'short_term' ? { expiresAt: now + Math.min(Math.max(input.ttlMs ?? this.shortTtl, 1000), 30 * DAY_MS), decidedAt: now } : {}),
      ...(layer === 'short_term' && input.conversationId ? { meta: { conversationId: input.conversationId.slice(0, 80) } } : {}),
    };
    this.repo.memoryItems.put(item);
    if (layer === 'short_term') this.enforceWindow(item);
    return item;
  }

  /** For sources that are ALREADY owner-approved (approved episode, approved org document/term). */
  rememberApproved(layer: Exclude<MemoryLayerName, 'short_term'>, input: RememberInput & { id?: string }, approval: { by: string; ref?: string }): MemoryItemRecord {
    if (!approval?.by) throw new MemoryLayerError('An owner approval reference is required.');
    const existing = input.id ? this.repo.memoryItems.get(input.id) : undefined;
    if (existing) return existing;
    const content = this.clean(layer, input);
    const now = this.now();
    const item: MemoryItemRecord = {
      id: input.id ?? randomBytes(12).toString('hex'), layer, content,
      project: input.project?.slice(0, 120) || undefined, source: input.source?.slice(0, 120) || 'approved-source',
      status: 'approved', createdAt: now, updatedAt: now, decidedAt: now,
      meta: { approvedBy: approval.by, ...(approval.ref ? { approvalRef: approval.ref } : {}) },
    };
    this.repo.memoryItems.put(item);
    return this.mirror(item);
  }

  /** Owner approval of a pending item. Long-term and preference items are mirrored into the personal memory store. */
  approve(id: string, by: string): MemoryItemRecord {
    const item = this.mustGet(id);
    if (item.status !== 'pending') throw new MemoryLayerError(`Memory item is already ${item.status}.`);
    const now = this.now();
    const approved: MemoryItemRecord = { ...item, status: 'approved', decidedAt: now, updatedAt: now, meta: { ...item.meta, approvedBy: by } };
    this.repo.memoryItems.put(approved);
    try {
      return this.mirror(approved);
    } catch (error) {
      this.repo.memoryItems.put(item); // mirroring failed (for example a storable-content rule): stay pending
      throw error;
    }
  }

  /** Reject: the text is not kept. */
  reject(id: string): { item: MemoryItemRecord; undo: { content: string } } {
    const item = this.mustGet(id);
    if (item.status !== 'pending') throw new MemoryLayerError(`Memory item is already ${item.status}.`);
    const now = this.now();
    this.repo.memoryItems.put({ ...item, status: 'rejected', content: '[rejected]', decidedAt: now, updatedAt: now });
    return { item: this.mustGet(id), undo: { content: item.content } };
  }

  /** Undo an approval or a rejection: back to pending, derived copies removed (cascade). */
  revertDecision(id: string, snapshot?: { content?: string }): MemoryItemRecord {
    const item = this.mustGet(id);
    if (item.status === 'pending') throw new MemoryLayerError('Memory item is already pending.');
    if (item.status === 'forgotten') throw new MemoryLayerError('A forgotten memory item cannot be restored.');
    this.removeMirror(item);
    let content = item.content;
    if (item.status === 'rejected') {
      if (!snapshot?.content) throw new MemoryLayerError('The rejected text is no longer available to restore.');
      content = snapshot.content;
    }
    const { personalMemoryId: _a, mirrorOwned: _b, approvedBy: _c, ...meta } = (item.meta ?? {}) as Record<string, unknown>;
    const reverted: MemoryItemRecord = { ...item, content, status: 'pending', decidedAt: undefined, updatedAt: this.now(), meta: Object.keys(meta).length ? meta : undefined };
    this.repo.memoryItems.put(reverted);
    return reverted;
  }

  private mirror(item: MemoryItemRecord): MemoryItemRecord {
    if (!this.manager || (item.layer !== 'long_term' && item.layer !== 'preference')) return item;
    const category: MemoryCategory = item.layer === 'preference' ? 'preference' : 'general';
    const store = this.manager.longTerm;
    const duplicate = store.findExactDuplicate(category, item.content);
    const memory = duplicate ?? store.save(category, item.content, undefined, { kind: 'layer', ref: item.id, approvedAt: this.now() });
    const linked: MemoryItemRecord = { ...item, meta: { ...item.meta, personalMemoryId: memory.id, mirrorOwned: !duplicate } };
    this.repo.memoryItems.put(linked);
    return linked;
  }

  private removeMirror(item: MemoryItemRecord): { removed: boolean } {
    const memoryId = item.meta?.['personalMemoryId'];
    if (!this.manager || typeof memoryId !== 'string' || item.meta?.['mirrorOwned'] === false) return { removed: false };
    const existing = this.manager.longTerm.get(memoryId);
    const content = existing?.content ?? item.content;
    const removed = this.manager.longTerm.delete(memoryId);
    this.manager.scrubDeleted(memoryId, content);
    return { removed };
  }

  /** Delete the item and every derived copy. Items with a source keep a content-free tombstone so a sync cannot resurrect them. */
  forget(id: string): { removed: boolean; cascaded: { mirror: boolean } } {
    if (id.startsWith('pm:')) {
      const memoryId = id.slice(3);
      const existing = this.manager?.longTerm.get(memoryId);
      if (!this.manager || !existing) return { removed: false, cascaded: { mirror: false } };
      this.manager.longTerm.delete(memoryId);
      this.manager.scrubDeleted(memoryId, existing.content);
      this.forgetDeletedMemory(memoryId, existing.content);
      return { removed: true, cascaded: { mirror: true } };
    }
    const item = this.repo.memoryItems.get(id);
    if (!item || item.status === 'forgotten') return { removed: false, cascaded: { mirror: false } };
    const mirror = this.removeMirror(item).removed;
    this.removeItem(item);
    scrubDeletedText(this.repo, { itemIds: [id], text: item.status === 'rejected' ? undefined : item.content });
    return { removed: true, cascaded: { mirror } };
  }

  /** A personal memory was deleted: remove the layer items it came from or was copied to, and its text in approval history. */
  forgetDeletedMemory(memoryId: string, content: string): void {
    const linked = this.repo.memoryItems.list().filter((item) => item.meta?.['personalMemoryId'] === memoryId);
    for (const item of linked) this.removeItem(item);
    scrubDeletedText(this.repo, { itemIds: linked.map((item) => item.id), text: content });
  }

  private removeItem(item: MemoryItemRecord): void {
    if (item.source && item.source !== 'layer-api') this.tombstone(item);
    else this.repo.memoryItems.delete(item.id);
  }

  private tombstone(item: MemoryItemRecord): void {
    this.repo.memoryItems.put({ id: item.id, layer: item.layer, content: '[forgotten]', project: item.project, source: item.source, status: 'forgotten', createdAt: item.createdAt, updatedAt: this.now() });
  }

  /** Remove every item that came from a source (for example `episode:<id>` when an approval is undone). */
  forgetBySource(source: string): number {
    let removed = 0;
    for (const item of this.repo.memoryItems.list({ where: { source } })) {
      this.removeMirror(item);
      this.repo.memoryItems.delete(item.id);
      removed += 1;
    }
    return removed;
  }

  // ---- short-term ----

  private enforceWindow(latest: MemoryItemRecord): void {
    const conversationId = latest.meta?.['conversationId'];
    if (typeof conversationId !== 'string') return;
    const items = this.repo.memoryItems.list({ where: { layer: 'short_term' } }).filter((item) => item.meta?.['conversationId'] === conversationId);
    for (const stale of items.slice(0, Math.max(0, items.length - this.window))) this.repo.memoryItems.delete(stale.id);
  }

  purgeExpired(): number {
    const now = this.now();
    let purged = 0;
    for (const item of this.repo.memoryItems.list({ where: { layer: 'short_term' } })) {
      if (item.expiresAt !== undefined && item.expiresAt <= now) { this.repo.memoryItems.delete(item.id); purged += 1; }
    }
    return purged;
  }

  /** Deterministic local summary of a conversation window (no model call). */
  summarizeShortTerm(conversationId: string, maxChars = 1200): string {
    this.purgeExpired();
    const items = this.repo.memoryItems.list({ where: { layer: 'short_term' } }).filter((item) => item.meta?.['conversationId'] === conversationId);
    const lines: string[] = [];
    let used = 0;
    for (const item of [...items].reverse()) {
      const line = `- ${item.content.replace(/\s+/g, ' ').slice(0, 240)}`;
      if (used + line.length > maxChars) break;
      lines.unshift(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  // ---- recall ----

  /** Ranked lexical + recency recall over APPROVED, unexpired items only. */
  recall(query: string, options: RecallOptions = {}): RecallHit[] {
    this.purgeExpired();
    const layers = new Set(options.layers?.length ? options.layers : MEMORY_LAYERS);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 8), 1), 50);
    if (!query || !query.trim()) return [];
    const now = this.now();
    const hits: RecallHit[] = [];
    const consider = (hit: Omit<RecallHit, 'score'>, updatedAt: number) => {
      if (options.project && hit.project && hit.project !== options.project) return;
      if (options.project && !hit.project && hit.layer === 'project') return;
      const lexical = PersonalMemoryStore.lexicalScore(query, hit.content);
      if (lexical <= 0) return;
      const recency = Math.pow(0.5, Math.max(0, now - updatedAt) / (30 * DAY_MS));
      hits.push({ ...hit, score: Number((lexical + 0.25 * recency).toFixed(4)) });
    };
    const mirrored = new Set<string>();
    for (const layer of layers) {
      for (const item of this.repo.memoryItems.list({ where: { layer, status: 'approved' } })) {
        if (item.expiresAt !== undefined && item.expiresAt <= now) continue;
        const pm = item.meta?.['personalMemoryId'];
        if (typeof pm === 'string') mirrored.add(pm);
        consider({ id: item.id, layer: item.layer, content: item.content, project: item.project, source: item.source }, item.updatedAt);
      }
    }
    // Approved facts that predate the layers (still in the encrypted JSON store) count as long-term / preference.
    if (this.manager && (layers.has('long_term') || layers.has('preference'))) {
      for (const record of this.legacyActive(mirrored)) {
        const layer: MemoryLayerName = record.category === 'preference' ? 'preference' : 'long_term';
        if (layers.has(layer)) consider({ id: `pm:${record.id}`, layer, content: record.content, source: 'legacy:personal-memory' }, record.updatedAt);
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  private legacyActive(alreadyMirrored: Set<string>): PersonalMemory[] {
    if (!this.manager) return [];
    for (const item of this.repo.memoryItems.list({ where: { source: 'legacy:personal-memory' } })) {
      const pm = item.meta?.['personalMemoryId'];
      if (typeof pm === 'string') alreadyMirrored.add(pm);
    }
    return this.manager.longTerm.active().filter((record) => !alreadyMirrored.has(record.id));
  }

  counts(): LayerCounts {
    this.purgeExpired();
    const counts: LayerCounts = { short_term: 0, long_term: 0, preference: 0, project: 0, organizational: 0, pending: 0 };
    const mirrored = new Set<string>();
    for (const layer of MEMORY_LAYERS) {
      for (const item of this.repo.memoryItems.list({ where: { layer, status: 'approved' } })) {
        counts[layer] += 1;
        const pm = item.meta?.['personalMemoryId'];
        if (typeof pm === 'string') mirrored.add(pm);
      }
    }
    for (const record of this.legacyActive(mirrored)) counts[record.category === 'preference' ? 'preference' : 'long_term'] += 1;
    counts.pending = this.repo.memoryItems.count({ status: 'pending' });
    return counts;
  }

  listPending(): MemoryItemRecord[] {
    return this.repo.memoryItems.list({ where: { status: 'pending' } });
  }

  get(id: string): MemoryItemRecord | undefined { return this.repo.memoryItems.get(id); }

  private mustGet(id: string): MemoryItemRecord {
    const item = this.repo.memoryItems.get(id);
    if (!item) throw new MemoryLayerError('Memory item not found.');
    return item;
  }

  // ---- approved-source ingestion ----

  /** Build project memory from owner-APPROVED episodes. Idempotent; forgotten items stay forgotten. */
  syncEpisodes(episodes: readonly StoredEpisode[]): number {
    let added = 0;
    for (const stored of episodes) {
      if (stored.status !== 'approved') continue;
      const id = `ep-${stored.id}`;
      if (this.repo.memoryItems.get(id)) continue;
      this.rememberApproved('project', {
        id, content: episodeToText(stored).slice(0, MAX_ITEM_CHARS), project: stored.episode.workspace, source: `episode:${stored.id}`,
      }, { by: 'owner', ref: `episode:${stored.id}` });
      added += 1;
    }
    return added;
  }

  /** Organizational knowledge from an owner-approved document. Long text is split into bounded chunks. */
  ingestOrgDocument(input: { title: string; content: string; project?: string; approvedBy: string; ref?: string }): MemoryItemRecord[] {
    const digest = createHash('sha256').update(input.title + '\n' + input.content).digest('hex').slice(0, 16);
    const chunks: string[] = [];
    const text = redactText(input.content).trim();
    for (let i = 0; i < text.length; i += 1800) chunks.push(text.slice(i, i + 1800));
    return chunks.slice(0, 50).map((chunk, index) => this.rememberApproved('organizational', {
      id: `org-${digest}-${index}`, content: `${input.title.slice(0, 120)}: ${chunk}`, project: input.project, source: `org-doc:${digest}`,
    }, { by: input.approvedBy, ...(input.ref ? { ref: input.ref } : {}) }));
  }

  /** Organizational knowledge from an owner-approved term. */
  ingestOrgTerm(input: { term: string; definition: string; approvedBy: string; ref?: string }): MemoryItemRecord {
    const digest = createHash('sha256').update(input.term.toLowerCase()).digest('hex').slice(0, 16);
    return this.rememberApproved('organizational', {
      id: `term-${digest}`, content: `${input.term.slice(0, 120)}: ${input.definition}`, source: `org-term:${digest}`,
    }, { by: input.approvedBy, ...(input.ref ? { ref: input.ref } : {}) });
  }
}
