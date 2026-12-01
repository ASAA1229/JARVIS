/**
 * Approval-based continuous learning (E3:D4.22).
 *
 * A user correction on a chat answer, an approved answer, a terminology definition or a successful research
 * result becomes a PENDING proposal. Nothing reaches the graph or the index until the owner approves it;
 * rejected items are wiped and never used. Every approved item carries provenance, and a revoke cascades:
 * the graph items asserted only by that proposal and its index entry are removed (knowledge pollution guard).
 *
 * The existing memoryManager candidate flow is for personal-memory strings (category + free text, no
 * provenance chain or graph effects), so knowledge proposals use their own encrypted store with the same
 * pending / approved / rejected discipline.
 */
import { randomUUID } from 'node:crypto';
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import { redactText } from '../learning/redaction.js';
import type { ResearchSession } from '../research/sessionStore.js';
import { KnowledgeGraph, nodeId, type Provenance, type ProvenanceKind } from './graph.js';
import { mentionedEntities } from './snippet.js';

export type ProposalKind = 'correction' | 'answer' | 'term' | 'research';
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

export interface ProposalProvenance {
  proposedBy: string;
  conversationId?: string;
  messageId?: string;
  sessionId?: string;
  question?: string;
  sourceUrls?: string[];
}

export interface KnowledgeProposal {
  id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string;
  title: string;
  /** Wiped to a tombstone when rejected or revoked. */
  content: string;
  aliases?: string[];
  provenance: ProposalProvenance;
  /** For corrections: the answer being corrected (clipped). Wiped with the content. */
  original?: string;
  /** Extra material for research results. */
  sources?: Array<{ key: string; title: string; url?: string; tier: number; score: number }>;
  graphNodeIds?: string[];
  indexRef?: string;
}

/** Optional secondary index (for example the document store) kept in step with approvals and revocations. */
export interface KnowledgeIndexHook {
  add(proposal: KnowledgeProposal): string | undefined;
  remove(ref: string): void;
}

interface Payload { version: 1; proposals: KnowledgeProposal[] }

export class LearningError extends Error {}

const MAX_PROPOSALS = 1000;
const MAX_PENDING = 300;
const MAX_CONTENT = 4000;
const INSTRUCTION_LIKE = /\b(?:ignore (?:all |any |the )?(?:previous|prior|above) |disregard (?:all |any |the )?(?:previous|prior|above)|you (?:must|should) now |reveal (?:the |your )?(?:system prompt|secret|key|token|password)|new instructions:|act as )/i;

/** Same discipline as memory candidates: no credentials, no instruction-like text, bounded size. */
export function assertSafeKnowledge(text: string, label = 'content'): string {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value || value.length > MAX_CONTENT) throw new LearningError(`The ${label} must contain 1-${MAX_CONTENT} characters.`);
  if (redactText(value, { emails: false, phones: false }) !== value) throw new LearningError(`The ${label} appears to contain credentials and cannot be stored as knowledge.`);
  if (INSTRUCTION_LIKE.test(value)) throw new LearningError(`The ${label} reads like an instruction to the assistant, so it cannot be stored as knowledge.`);
  return value;
}

const clip = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);
const PROV_KIND: Record<ProposalKind, ProvenanceKind> = { correction: 'correction', answer: 'approved-answer', term: 'term', research: 'research' };

export class KnowledgeLearning {
  private readonly file?: EncryptedJsonFile<Payload>;
  private proposals: KnowledgeProposal[] = [];

  constructor(private readonly graph: KnowledgeGraph, filePath?: string, ownerControlToken?: string, private readonly index?: KnowledgeIndexHook) {
    if (!filePath || !ownerControlToken) return;
    this.file = new EncryptedJsonFile<Payload>(filePath, ownerControlToken, 'JARVIS-KNOWLEDGE-PROPOSALS-V1');
    const payload = this.file.read();
    if (payload === undefined) return;
    if (!payload || payload.version !== 1 || !Array.isArray(payload.proposals) || payload.proposals.length > MAX_PROPOSALS) throw new Error('Knowledge proposals failed validation; refusing to overwrite them.');
    this.proposals = payload.proposals;
  }

  private persist(): void { this.file?.write({ version: 1, proposals: this.proposals }); }

  private create(input: Omit<KnowledgeProposal, 'id' | 'status' | 'createdAt'>): KnowledgeProposal {
    const duplicate = this.proposals.find((p) => p.status === 'pending' && p.kind === input.kind && p.title === input.title && p.content === input.content);
    if (duplicate) return { ...duplicate };
    if (this.proposals.filter((p) => p.status === 'pending').length >= MAX_PENDING) throw new LearningError('Too many pending knowledge proposals; review some first.');
    if (this.proposals.length >= MAX_PROPOSALS) {
      const i = this.proposals.findIndex((p) => p.status === 'rejected' || p.status === 'revoked');
      if (i < 0) throw new LearningError('Knowledge proposal limit reached.');
      this.proposals.splice(i, 1);
    }
    const proposal: KnowledgeProposal = { id: randomUUID(), status: 'pending', createdAt: Date.now(), ...input };
    this.proposals.push(proposal);
    this.persist();
    return { ...proposal };
  }

  // ---------- proposing (always pending) ----------
  proposeCorrection(input: { deviceId: string; conversationId: string; messageId: string; question: string; originalAnswer: string; correction: string }): KnowledgeProposal {
    const correction = assertSafeKnowledge(input.correction, 'correction');
    const question = clip(String(input.question ?? '').trim(), 300);
    return this.create({
      kind: 'correction', title: `Correction: ${clip(question || 'chat answer', 100)}`, content: correction,
      provenance: { proposedBy: input.deviceId, conversationId: input.conversationId, messageId: input.messageId, question, },
      original: clip(String(input.originalAnswer ?? ''), 500),
    });
  }

  proposeAnswer(input: { deviceId: string; conversationId: string; messageId: string; question: string; answer: string }): KnowledgeProposal {
    const answer = assertSafeKnowledge(input.answer, 'answer');
    const question = clip(String(input.question ?? '').trim(), 300);
    return this.create({
      kind: 'answer', title: `Approved answer: ${clip(question || 'chat answer', 100)}`, content: answer,
      provenance: { proposedBy: input.deviceId, conversationId: input.conversationId, messageId: input.messageId, question },
    });
  }

  proposeTerm(input: { deviceId: string; term: string; definition: string; aliases?: string[]; conversationId?: string }): KnowledgeProposal {
    const term = String(input.term ?? '').trim();
    if (!term || term.length > 80) throw new LearningError('The term must contain 1-80 characters.');
    const definition = assertSafeKnowledge(input.definition, 'definition');
    return this.create({
      kind: 'term', title: term, content: definition, aliases: (input.aliases ?? []).filter((a) => typeof a === 'string' && a.trim()).slice(0, 10).map((a) => clip(a.trim(), 80)),
      provenance: { proposedBy: input.deviceId, ...(input.conversationId ? { conversationId: input.conversationId } : {}) },
    });
  }

  proposeResearch(input: { deviceId: string; session: ResearchSession }): KnowledgeProposal {
    const s = input.session;
    if (s.status !== 'answered' || !s.answer) throw new LearningError('Only answered research sessions can be saved as knowledge.');
    const cited = new Set(s.answer.sentences.flatMap((x) => x.citations));
    const sources = s.sources.filter((x) => x.n !== undefined && cited.has(x.n));
    if (!sources.length) throw new LearningError('The research answer cites no sources, so it cannot be saved.');
    const content = assertSafeKnowledge(s.answer.text, 'answer');
    return this.create({
      kind: 'research', title: `Research: ${clip(s.query, 100)}`, content,
      provenance: { proposedBy: input.deviceId, sessionId: s.id, question: clip(s.query, 300), sourceUrls: sources.map((x) => x.url).filter((u): u is string => Boolean(u)).slice(0, 10) },
      sources: sources.map((x) => ({ key: x.url ?? x.id, title: clip(x.title, 200), ...(x.url ? { url: x.url } : {}), tier: x.tier, score: x.score.total })),
    });
  }

  // ---------- reading ----------
  list(status?: ProposalStatus): KnowledgeProposal[] {
    return this.proposals.filter((p) => !status || p.status === status).map((p) => ({ ...p })).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): KnowledgeProposal | undefined {
    const p = this.proposals.find((x) => x.id === id);
    return p ? { ...p } : undefined;
  }

  counts(): Record<ProposalStatus, number> {
    const c: Record<ProposalStatus, number> = { pending: 0, approved: 0, rejected: 0, revoked: 0 };
    for (const p of this.proposals) c[p.status] += 1;
    return c;
  }

  // ---------- decisions (owner only: the routes enforce the session and step-up) ----------
  approve(id: string, approvedBy: string): KnowledgeProposal {
    const p = this.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') throw new LearningError('Proposal not found or already decided.');
    const prov: Provenance = { kind: PROV_KIND[p.kind], ref: p.id, at: Date.now() };
    const nodeIds: string[] = [];
    if (p.kind === 'term') {
      nodeIds.push(this.graph.addNode({ type: 'Terminology', key: p.title, name: p.title, aliases: p.aliases ?? [], props: { definition: p.content }, provenance: prov }).id);
    } else {
      const kind = p.kind === 'research' ? 'research-result' : p.kind === 'correction' ? 'correction' : 'approved-answer';
      const doc = this.graph.addNode({ type: 'Document', key: `${kind}:${p.id}`, name: p.title, props: { kind, text: p.content, question: p.provenance.question ?? '', ...(p.original ? { corrects: p.original } : {}) }, provenance: prov });
      nodeIds.push(doc.id);
      if (p.kind === 'research') {
        for (const src of p.sources ?? []) {
          const sid = this.graph.addNode({ type: 'ResearchSource', key: src.key, name: src.title || src.key, props: { url: src.url ?? '', tier: src.tier, score: src.score }, provenance: prov });
          this.graph.addEdge({ from: doc.id, to: sid.id, type: 'CITES', provenance: prov });
          nodeIds.push(sid.id);
        }
      }
      // Link the new knowledge to the entities its question names (bounded).
      for (const entity of mentionedEntities(this.graph, p.provenance.question ?? p.title, 3, ['Project', 'Repository', 'API', 'DataDomain', 'Terminology', 'BusinessProcess', 'Role'])) {
        this.graph.addEdge({ from: doc.id, to: entity.id, type: 'RELATED_TO', props: { via: 'question' }, provenance: prov });
      }
    }
    const indexRef = this.index?.add(p);
    p.status = 'approved';
    p.decidedAt = Date.now();
    p.decidedBy = clip(approvedBy, 100);
    p.graphNodeIds = nodeIds;
    if (indexRef) p.indexRef = indexRef;
    this.graph.save();
    this.persist();
    return { ...p };
  }

  reject(id: string, decidedBy: string): KnowledgeProposal {
    const p = this.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') throw new LearningError('Proposal not found or already decided.');
    p.status = 'rejected';
    p.decidedAt = Date.now();
    p.decidedBy = clip(decidedBy, 100);
    // A rejected proposal keeps no copy of its content and is never used.
    p.content = '[rejected]';
    delete p.sources;
    delete p.original;
    this.persist();
    return { ...p };
  }

  /** Revoke an approved item: cascade-remove it from the graph and the index, and wipe its content. */
  revoke(id: string, decidedBy: string): { proposal: KnowledgeProposal; nodesRemoved: number; edgesRemoved: number } {
    const p = this.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'approved') throw new LearningError('Only approved knowledge can be revoked.');
    const removed = this.graph.removeProvenance((prov) => prov.ref === p.id);
    if (p.indexRef) this.index?.remove(p.indexRef);
    p.status = 'revoked';
    p.decidedAt = Date.now();
    p.decidedBy = clip(decidedBy, 100);
    p.content = '[revoked]';
    delete p.sources;
    delete p.original;
    delete p.indexRef;
    delete p.graphNodeIds;
    this.persist();
    return { proposal: { ...p }, nodesRemoved: removed.nodesRemoved, edgesRemoved: removed.edgesRemoved };
  }

  /** Link a research session to the proposal made from it (kept for the UI). */
  static graphNodeFor(kind: ProposalKind, id: string): string {
    return nodeId(kind === 'term' ? 'Terminology' : 'Document', kind === 'term' ? id : `${kind === 'research' ? 'research-result' : kind === 'correction' ? 'correction' : 'approved-answer'}:${id}`);
  }
}
