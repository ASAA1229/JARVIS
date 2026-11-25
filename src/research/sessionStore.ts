/**
 * Encrypted research session history (AES-256-GCM via EncryptedJsonFile, keyed from the owner token).
 * Holds sessions (query, plan, sources with scores, answer) and owner verification marks per source.
 */
import { randomUUID } from 'node:crypto';
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import type { Conflict, SerializableClaim } from './claims.js';
import type { ClassifiedTier, ReliabilityScore, Sensitivity, ValidationStatus } from './types.js';

export interface SessionSource {
  id: string;
  providerId: string;
  origin: string;
  title: string;
  url?: string;
  tier: ClassifiedTier;
  tierLabel: string;
  classificationReason: string;
  score: ReliabilityScore;
  date?: string;
  outdated: boolean;
  outdatedReason?: string;
  validation: ValidationStatus;
  excerpt: string;
  claims: SerializableClaim[];
  /** 1-based citation number when this source was given to the model as evidence. */
  n?: number;
}

export interface AnswerSentence {
  text: string;
  citations: number[];
  confidence: number;
  level: 'high' | 'medium' | 'low';
  flags: string[];
}

export interface ResearchSession {
  id: string;
  createdAt: number;
  query: string;
  sensitivity: Sensitivity;
  plan: Array<{ id: string; question: string }>;
  providersUsed: string[];
  providersSkipped: Array<{ id: string; reason: string }>;
  notes: string[];
  sources: SessionSource[];
  conflicts: Array<Conflict & { id: string }>;
  status: 'answered' | 'insufficient' | 'failed';
  insufficientReason?: string;
  answer?: { text: string; sentences: AnswerSentence[]; model: string };
  /** Knowledge proposal created from this session (pending until the owner approves). */
  proposalId?: string;
}

interface Payload { version: 1; sessions: ResearchSession[]; verifications: Record<string, { status: ValidationStatus; at: number }> }

const MAX_SESSIONS = 200;

export function verificationKey(source: { url?: string; id: string }): string {
  return (source.url ? source.url.replace(/[#].*$/, '') : source.id).toLowerCase();
}

export class ResearchSessionStore {
  private readonly file?: EncryptedJsonFile<Payload>;
  private payload: Payload = { version: 1, sessions: [], verifications: {} };

  /** Without a path/token the store is memory-only (tests and unconfigured installs). */
  constructor(filePath?: string, ownerControlToken?: string) {
    if (!filePath || !ownerControlToken) return;
    this.file = new EncryptedJsonFile<Payload>(filePath, ownerControlToken, 'JARVIS-RESEARCH-SESSIONS-V1');
    const loaded = this.file.read();
    if (loaded !== undefined) {
      if (!loaded || loaded.version !== 1 || !Array.isArray(loaded.sessions) || !loaded.verifications || typeof loaded.verifications !== 'object') {
        throw new Error('Research session store failed validation; refusing to overwrite it.');
      }
      this.payload = loaded;
    }
  }

  newId(): string { return randomUUID(); }

  save(session: ResearchSession): void {
    const index = this.payload.sessions.findIndex((s) => s.id === session.id);
    if (index >= 0) this.payload.sessions[index] = session;
    else {
      this.payload.sessions.push(session);
      if (this.payload.sessions.length > MAX_SESSIONS) this.payload.sessions.splice(0, this.payload.sessions.length - MAX_SESSIONS);
    }
    this.persist();
  }

  get(id: string): ResearchSession | undefined {
    return this.payload.sessions.find((s) => s.id === id);
  }

  list(): Array<Pick<ResearchSession, 'id' | 'createdAt' | 'query' | 'status' | 'proposalId'> & { sourceCount: number }> {
    return [...this.payload.sessions].sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ id: s.id, createdAt: s.createdAt, query: s.query, status: s.status, ...(s.proposalId ? { proposalId: s.proposalId } : {}), sourceCount: s.sources.length }));
  }

  delete(id: string): boolean {
    const before = this.payload.sessions.length;
    this.payload.sessions = this.payload.sessions.filter((s) => s.id !== id);
    if (this.payload.sessions.length === before) return false;
    this.persist();
    return true;
  }

  validationFor(source: { url?: string; id: string }): ValidationStatus {
    return this.payload.verifications[verificationKey(source)]?.status ?? 'unverified';
  }

  setValidation(source: { url?: string; id: string }, status: ValidationStatus): void {
    const key = verificationKey(source);
    if (status === 'unverified') delete this.payload.verifications[key];
    else this.payload.verifications[key] = { status, at: Date.now() };
    this.persist();
  }

  verifications(): Array<{ key: string; status: ValidationStatus; at: number }> {
    return Object.entries(this.payload.verifications).map(([key, v]) => ({ key, ...v }));
  }

  private persist(): void {
    this.file?.write(this.payload);
  }
}
