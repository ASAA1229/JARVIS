/**
 * Trusted research engine types (E3:D4.22).
 *
 * Tiers follow the owner's priority order. Lower number = more authoritative.
 */
export type SourceTier = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
/** 9 = a domain no rule matched. It is never silently promoted. */
export type ClassifiedTier = SourceTier | 9;

export const TIER_LABELS: Record<ClassifiedTier, string> = {
  1: 'Official documentation',
  2: 'Government',
  3: 'Vendor documentation',
  4: 'Organization knowledge base',
  5: 'Academic papers',
  6: 'Reputable technical blogs',
  7: 'Community discussions',
  8: 'Social media',
  9: 'Unclassified',
};

export type SourceOrigin =
  | 'org-document' | 'org-episode' | 'org-memory' | 'browsing' | 'owner-url'
  | 'official-docs' | 'wikipedia' | 'wikidata' | 'data-gov' | 'web-search';

export interface RawSource {
  /** Stable id within a session (the provider supplies a deterministic one). */
  id: string;
  providerId: string;
  origin: SourceOrigin;
  title: string;
  /** Page / chunk text. Untrusted data. */
  text: string;
  url?: string;
  publishedAt?: string;
  updatedAt?: string;
  author?: string;
  citationCount?: number;
}

export interface DomainRule {
  /** Host pattern: exact host, or "*.suffix" (matches the suffix itself and any subdomain). */
  host: string;
  pathPrefix?: string;
  pathContains?: string;
  tier: SourceTier;
  label?: string;
}

export interface Classification {
  tier: ClassifiedTier;
  label: string;
  reason: string;
}

export interface ScoreWeights {
  authority: number;
  accuracy: number;
  freshness: number;
  relevance: number;
  author: number;
  citations: number;
  validation: number;
}

export interface ScoreComponent {
  /** 0..1 */
  value: number;
  /** Normalised weight (weights sum to 1). */
  weight: number;
  /** Points contributed to the 0-100 total. */
  points: number;
  note: string;
}

export interface ReliabilityScore {
  total: number;
  components: Record<keyof ScoreWeights, ScoreComponent>;
  explanation: string;
}

export type Sensitivity = 'high' | 'medium' | 'low';
export type ValidationStatus = 'verified' | 'disputed' | 'unverified';

export interface ResearchConfig {
  domainRules: DomainRule[];
  /** Hosts the fetcher may contact (exact or "*.suffix"). Official docs and keyless API hosts only by default. */
  fetchAllowlist: string[];
  /** GitHub org / repo prefixes treated as the organization's own repositories (tier 4). */
  orgRepoPrefixes: string[];
  knownAuthors: Array<{ name: string; reputation: number }>;
  weights: ScoreWeights;
  /** Days after which a source on a topic of that sensitivity is considered stale. */
  freshnessWindowDays: Record<Sensitivity, number>;
  /** Query keywords that raise or lower topic sensitivity. */
  sensitivityKeywords: { high: string[]; low: string[] };
  /** Provider enablement overrides. Providers disabled by default stay off unless set true here. */
  providers: Record<string, boolean>;
  fetch: { timeoutMs: number; maxBytes: number; userAgent: string };
}
