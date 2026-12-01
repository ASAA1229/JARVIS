/**
 * Organization sources for the org slash commands (E3:D4.20): the governance registry, engineering/architecture/policy
 * documents and Configuration policy files. A fixed allowlist of files (the same ids the JARVIS server exposes), read
 * from workspace folders or the folders named in settings. Missing sources are reported, never invented.
 */
import { promises as fs } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { redactText } from '../redact';
import type { OrgTopic } from './commands/registry';

export interface OrgFile { id: string; root: 'organization' | 'configuration'; file: string; title: string }

export const ORG_FILES: readonly OrgFile[] = [
  { id: 'org-registry', root: 'organization', file: 'governance/registry/organization.json', title: 'Organization registry' },
  { id: 'projects-registry', root: 'organization', file: 'governance/registry/projects.json', title: 'Projects registry' },
  { id: 'contracts-registry', root: 'organization', file: 'governance/registry/contracts.json', title: 'Contracts registry' },
  { id: 'dependencies-registry', root: 'organization', file: 'governance/registry/dependencies.json', title: 'Dependencies registry' },
  { id: 'data-domains-registry', root: 'organization', file: 'governance/registry/data-domains.json', title: 'Data domains registry' },
  { id: 'engineering-standards', root: 'organization', file: 'docs/engineering/ENGINEERING_STANDARDS.md', title: 'Engineering standards' },
  { id: 'ecosystem-architecture', root: 'organization', file: 'docs/architecture/ECOSYSTEM_ARCHITECTURE.md', title: 'Ecosystem architecture' },
  { id: 'policy-index', root: 'organization', file: 'docs/policies/POLICY_INDEX.md', title: 'Policy index' },
  { id: 'security-privacy-policy', root: 'organization', file: 'docs/policies/SECURITY_PRIVACY_AND_DATA_POLICY.md', title: 'Security, privacy and data policy' },
  { id: 'data-locality-policy', root: 'configuration', file: 'policy/data-locality-policy.json', title: 'Data locality policy' },
  { id: 'audit-policy', root: 'configuration', file: 'policy/audit-policy.json', title: 'Audit policy' },
];

export const TOPIC_SOURCES: Record<OrgTopic, readonly string[]> = {
  'org-standards': ['org-registry', 'engineering-standards', 'policy-index'],
  architecture: ['ecosystem-architecture', 'projects-registry', 'contracts-registry'],
  'coding-guidelines': ['engineering-standards'],
  'security-policy': ['security-privacy-policy', 'data-locality-policy', 'audit-policy'],
  'project-context': ['projects-registry', 'dependencies-registry', 'contracts-registry', 'data-domains-registry'],
};

export interface OrgRoots { organization: string[]; configuration: string[] }
export interface OrgSourceText { id: string; title: string; path: string; content: string; truncated: boolean }
export interface OrgSourceMissing { id: string; title: string; expected: string }
export const MAX_ORG_CHARS = 14_000;

const exists = async (path: string) => fs.stat(path).then((s) => s.isFile() || s.isDirectory(), () => false);

/**
 * Finds organization/Configuration roots inside the workspace folders (the folder itself or a direct child named
 * organization / Configuration), plus any explicitly configured folders.
 */
export async function findOrgRoots(workspaceFolders: readonly string[], configured: { organization?: string; configuration?: string } = {}): Promise<OrgRoots> {
  const roots: OrgRoots = { organization: [], configuration: [] };
  const add = (list: string[], path: string) => { const full = resolve(path); if (!list.includes(full)) list.push(full); };
  for (const folder of workspaceFolders) {
    // The folder itself, a child folder, or a sibling (PROJECTS/<project> next to PROJECTS/organization).
    for (const candidate of [folder, join(folder, 'organization'), join(folder, '..', 'organization')]) if (await exists(join(candidate, 'governance', 'registry'))) add(roots.organization, candidate);
    for (const candidate of [folder, join(folder, 'Configuration'), join(folder, '..', 'Configuration')]) if (await exists(join(candidate, 'policy'))) add(roots.configuration, candidate);
  }
  if (configured.organization?.trim() && await exists(configured.organization)) add(roots.organization, configured.organization);
  if (configured.configuration?.trim() && await exists(configured.configuration)) add(roots.configuration, configured.configuration);
  return roots;
}

export async function readOrgSources(topic: OrgTopic, roots: OrgRoots): Promise<{ found: OrgSourceText[]; missing: OrgSourceMissing[] }> {
  const found: OrgSourceText[] = [];
  const missing: OrgSourceMissing[] = [];
  for (const id of TOPIC_SOURCES[topic]) {
    const entry = ORG_FILES.find((item) => item.id === id)!;
    let hit: OrgSourceText | undefined;
    for (const root of roots[entry.root]) {
      const file = resolve(root, ...entry.file.split('/'));
      if (!file.startsWith(resolve(root) + sep)) continue;
      try {
        const raw = await fs.readFile(file, 'utf8');
        const truncated = raw.length > MAX_ORG_CHARS;
        hit = { id, title: entry.title, path: `${entry.root === 'organization' ? 'organization' : 'Configuration'}/${entry.file}`, content: redactText(truncated ? raw.slice(0, MAX_ORG_CHARS) : raw), truncated };
        break;
      } catch { /* try the next root */ }
    }
    if (hit) found.push(hit); else missing.push({ id, title: entry.title, expected: `${entry.root === 'organization' ? 'organization' : 'Configuration'}/${entry.file}` });
  }
  return { found, missing };
}

/** The org prompt body: sources are labelled data; missing ones are listed so the model can say what is absent. */
export function formatOrgContext(found: readonly OrgSourceText[], missing: readonly OrgSourceMissing[]): string {
  const parts = found.map((item) => `### Source: ${item.title} (${item.path})${item.truncated ? ' [truncated]' : ''}\n${item.content}`);
  if (missing.length) parts.push(`### Sources not available\n${missing.map((item) => `- ${item.title} (expected ${item.expected})`).join('\n')}`);
  return parts.join('\n\n');
}
