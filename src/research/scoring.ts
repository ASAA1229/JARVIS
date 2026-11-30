/**
 * Source reliability score (0-100), always explained.
 *
 *   total = 100 * sum(weight_i * value_i) / sum(weight_i)
 *
 * Components (each 0..1):
 *  - authority:  tier of the source (official docs highest, social media lowest, unclassified below social)
 *  - accuracy:   agreement with other sources (corroborated claims vs conflicts); neutral 0.5 with a single source
 *  - freshness:  age against the window for the topic's sensitivity; undated sources get a cautious 0.4
 *  - relevance:  overlap between the question and the source text
 *  - author:     known-author reputation; an unknown author is neutral (0.5), never penalised
 *  - citations:  log-scaled citation count when provided; absent is neutral (0.5)
 *  - validation: owner-verified = 1, unverified = 0.5, owner-disputed = 0
 */
import type { ClassifiedTier, ReliabilityScore, ResearchConfig, ScoreComponent, ScoreWeights, ValidationStatus } from './types.js';

export const AUTHORITY_BY_TIER: Record<ClassifiedTier, number> = { 1: 1.0, 2: 0.92, 3: 0.85, 4: 0.78, 5: 0.7, 6: 0.55, 7: 0.35, 8: 0.15, 9: 0.1 };

export interface ScoreInputs {
  tier: ClassifiedTier;
  /** Corroborating source count and conflict count from claim comparison. */
  agreeing: number;
  conflicting: number;
  freshnessValue: number;
  freshnessNote: string;
  relevance: number;
  author?: string;
  citationCount?: number;
  validation: ValidationStatus;
}

export function accuracyValue(agreeing: number, conflicting: number): { value: number; note: string } {
  if (agreeing + conflicting === 0) return { value: 0.5, note: 'no other source covers the same claims; neutral' };
  const value = Math.max(0, Math.min(1, 0.5 + 0.5 * ((agreeing - conflicting) / (agreeing + conflicting))));
  return { value, note: `${agreeing} agreeing and ${conflicting} conflicting claim pair(s) with other sources` };
}

export function authorValue(author: string | undefined, config: ResearchConfig): { value: number; note: string } {
  if (!author) return { value: 0.5, note: 'no author given; neutral' };
  const known = config.knownAuthors.find((a) => a.name.toLowerCase() === author.toLowerCase());
  return known ? { value: known.reputation, note: `known author (reputation ${known.reputation})` } : { value: 0.5, note: 'author not in the known-author list; neutral' };
}

export function citationValue(count: number | undefined): { value: number; note: string } {
  if (count === undefined || !Number.isFinite(count) || count < 0) return { value: 0.5, note: 'citation count not provided; neutral' };
  return { value: Math.min(1, Math.log10(1 + count) / 3), note: `${Math.round(count)} citations (log scale, 1000+ = full marks)` };
}

export function validationValue(status: ValidationStatus): { value: number; note: string } {
  if (status === 'verified') return { value: 1, note: 'owner verified this source' };
  if (status === 'disputed') return { value: 0, note: 'owner disputed this source' };
  return { value: 0.5, note: 'not yet validated by the owner' };
}

export function scoreSource(inputs: ScoreInputs, config: ResearchConfig): ReliabilityScore {
  const weights: ScoreWeights = config.weights;
  const sum = Object.values(weights).reduce((a, b) => a + b, 0) || 1;
  const acc = accuracyValue(inputs.agreeing, inputs.conflicting);
  const auth = authorValue(inputs.author, config);
  const cite = citationValue(inputs.citationCount);
  const val = validationValue(inputs.validation);
  const parts: Record<keyof ScoreWeights, { value: number; note: string }> = {
    authority: { value: AUTHORITY_BY_TIER[inputs.tier], note: `tier ${inputs.tier}` },
    accuracy: acc,
    freshness: { value: inputs.freshnessValue, note: inputs.freshnessNote },
    relevance: { value: Math.max(0, Math.min(1, inputs.relevance)), note: `${Math.round(inputs.relevance * 100)}% of the question's terms appear` },
    author: auth,
    citations: cite,
    validation: val,
  };
  const components = {} as Record<keyof ScoreWeights, ScoreComponent>;
  let total = 0;
  for (const key of Object.keys(weights) as Array<keyof ScoreWeights>) {
    const weight = weights[key] / sum;
    const points = 100 * weight * parts[key].value;
    total += points;
    components[key] = { value: parts[key].value, weight, points: Math.round(points * 10) / 10, note: parts[key].note };
  }
  const rounded = Math.round(total + 1e-9);
  const ranked = (Object.keys(components) as Array<keyof ScoreWeights>).sort((a, b) => components[b].points - components[a].points);
  const explanation = `Score ${rounded}/100. ` + ranked.map((k) => `${k} ${components[k].points} (${components[k].note})`).join('; ') + '.';
  return { total: rounded, components, explanation };
}
