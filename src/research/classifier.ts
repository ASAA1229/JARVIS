/** Source classification into the owner's eight priority tiers (domain rules + organization sources). */
import { TIER_LABELS, type Classification, type ClassifiedTier, type DomainRule, type RawSource, type ResearchConfig } from './types.js';

export function hostMatches(pattern: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const p = pattern.toLowerCase();
  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return h === suffix || h.endsWith('.' + suffix);
  }
  return h === p;
}

function specificity(rule: DomainRule): number {
  const wildcard = rule.host.startsWith('*.');
  return (rule.pathPrefix ? 1000 + rule.pathPrefix.length : 0) + (rule.pathContains ? 800 : 0) + (wildcard ? 0 : 500) + rule.host.length;
}

export function parseUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

const result = (tier: ClassifiedTier, reason: string, label?: string): Classification => ({ tier, label: label ?? TIER_LABELS[tier], reason });

/** Classify by URL alone (no organization context). */
export function classifyUrl(rawUrl: string | undefined, config: ResearchConfig): Classification {
  const url = parseUrl(rawUrl);
  if (!url) return result(9, 'no usable http(s) URL');
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const hostPath = host + path;
  for (const prefix of config.orgRepoPrefixes) {
    if (hostPath.toLowerCase().startsWith(prefix.toLowerCase())) return result(4, `organization repository (${prefix})`);
  }
  const matches = config.domainRules.filter((r) => hostMatches(r.host, host) &&
    (!r.pathPrefix || path.startsWith(r.pathPrefix)) && (!r.pathContains || path.includes(r.pathContains)));
  if (!matches.length) return result(9, `no domain rule for ${host}`);
  const best = [...matches].sort((a, b) => specificity(b) - specificity(a))[0]!;
  return result(best.tier, `domain rule ${best.host}${best.pathPrefix ?? ''}`);
}

/**
 * Classify a gathered source. Organization-held material (approved documents, episodes, memory) is tier 4
 * regardless of any URL it mentions. Everything else is judged on its URL only.
 */
export function classifySource(source: Pick<RawSource, 'origin' | 'url'>, config: ResearchConfig): Classification {
  if (source.origin === 'org-document' || source.origin === 'org-episode' || source.origin === 'org-memory') {
    return result(4, 'approved organization knowledge');
  }
  return classifyUrl(source.url, config);
}

/** Fetch allowlist check for an absolute URL (https only; IP literals and localhost are never allowed). */
export function isFetchAllowed(rawUrl: string, allowlist: string[]): boolean {
  const url = parseUrl(rawUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return false;
  return allowlist.some((pattern) => hostMatches(pattern, host));
}
