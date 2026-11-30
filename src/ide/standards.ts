/**
 * Organization standards sources readable with an IDE key (E3:D4.20).
 *
 * A fixed allowlist of governance registry files, engineering/architecture/policy documents and
 * Configuration policy files. The IDE key can name one of these ids and nothing else: there is no
 * path parameter, so no other file can be requested. Missing sources are reported, never invented.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { redactText } from '../learning/redaction.js';

export type StandardsRoot = 'organization' | 'configuration';

export interface StandardsSource {
  id: string;
  root: StandardsRoot;
  file: string;
  title: string;
}

export const STANDARDS_SOURCES: readonly StandardsSource[] = [
  { id: 'org-registry', root: 'organization', file: 'governance/registry/organization.json', title: 'Organization registry' },
  { id: 'projects-registry', root: 'organization', file: 'governance/registry/projects.json', title: 'Projects registry' },
  { id: 'contracts-registry', root: 'organization', file: 'governance/registry/contracts.json', title: 'Contracts registry' },
  { id: 'dependencies-registry', root: 'organization', file: 'governance/registry/dependencies.json', title: 'Dependencies registry' },
  { id: 'data-domains-registry', root: 'organization', file: 'governance/registry/data-domains.json', title: 'Data domains registry' },
  { id: 'shared-tooling-registry', root: 'organization', file: 'governance/registry/shared-tooling.json', title: 'Shared tooling registry' },
  { id: 'change-control-registry', root: 'organization', file: 'governance/registry/change-control.json', title: 'Change control registry' },
  { id: 'engineering-standards', root: 'organization', file: 'docs/engineering/ENGINEERING_STANDARDS.md', title: 'Engineering standards' },
  { id: 'ecosystem-architecture', root: 'organization', file: 'docs/architecture/ECOSYSTEM_ARCHITECTURE.md', title: 'Ecosystem architecture' },
  { id: 'policy-index', root: 'organization', file: 'docs/policies/POLICY_INDEX.md', title: 'Policy index' },
  { id: 'security-privacy-policy', root: 'organization', file: 'docs/policies/SECURITY_PRIVACY_AND_DATA_POLICY.md', title: 'Security, privacy and data policy' },
  { id: 'branching-policy', root: 'organization', file: 'docs/policies/BRANCHING_AND_CHANGE_CONTROL.md', title: 'Branching and change control' },
  { id: 'data-locality-policy', root: 'configuration', file: 'policy/data-locality-policy.json', title: 'Data locality policy' },
  { id: 'audit-policy', root: 'configuration', file: 'policy/audit-policy.json', title: 'Audit policy' },
  { id: 'approved-dependencies', root: 'configuration', file: 'policy/approved-dependencies.json', title: 'Approved dependencies' },
];

export const MAX_STANDARD_BYTES = 64 * 1024;

export interface StandardsRoots { organization: string; configuration: string }

/** Roots come from JARVIS_ORG_ROOT / JARVIS_CONFIG_ROOT, defaulting to sibling folders of the JARVIS repo. */
export function standardsRoots(env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): StandardsRoots {
  const parent = dirname(resolve(cwd));
  return {
    organization: resolve(env['JARVIS_ORG_ROOT'] || join(parent, 'organization')),
    configuration: resolve(env['JARVIS_CONFIG_ROOT'] || join(parent, 'Configuration')),
  };
}

function locate(roots: StandardsRoots, source: StandardsSource): string | undefined {
  const root = roots[source.root];
  const file = resolve(root, ...source.file.split('/'));
  if (!existsSync(file)) return undefined;
  try {
    const realRoot = realpathSync(root);
    const realFile = realpathSync(file);
    if (!realFile.startsWith(realRoot + sep) || !statSync(realFile).isFile()) return undefined;
    return realFile;
  } catch {
    return undefined;
  }
}

export function listStandards(roots: StandardsRoots): Array<{ id: string; title: string; available: boolean }> {
  return STANDARDS_SOURCES.map((source) => ({ id: source.id, title: source.title, available: Boolean(locate(roots, source)) }));
}

export type StandardResult =
  | { found: true; id: string; title: string; content: string; truncated: boolean }
  | { found: false; id: string; reason: 'unknown-id' | 'missing' };

export function readStandard(roots: StandardsRoots, id: string): StandardResult {
  const source = STANDARDS_SOURCES.find((item) => item.id === id);
  if (!source) return { found: false, id, reason: 'unknown-id' };
  const file = locate(roots, source);
  if (!file) return { found: false, id, reason: 'missing' };
  const raw = readFileSync(file, 'utf8');
  const truncated = Buffer.byteLength(raw, 'utf8') > MAX_STANDARD_BYTES;
  const text = truncated ? raw.slice(0, MAX_STANDARD_BYTES) : raw;
  return { found: true, id, title: source.title, content: redactText(text), truncated };
}
