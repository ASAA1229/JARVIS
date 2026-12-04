/**
 * Builds the knowledge graph from the organization registry (governance/registry/*.json), approved
 * episodes and approved documents. Imports are idempotent and replace-by-provenance: each registry import
 * stamps its items with a fresh ref, then drops the previous registry provenance, so items that vanished
 * from the registry disappear while items other sources also assert stay.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StoredEpisode } from '../learning/episodeStore.js';
import { KnowledgeGraph, nodeId, slug, type Provenance } from './graph.js';

export interface OrganizationRegistry {
  organization?: { name?: string; roles?: Array<{ id: string; title?: string; holder?: string | null }> };
  projects?: { projects?: Array<Record<string, unknown>> };
  dependencies?: { dependencies?: Array<Record<string, unknown>> };
  contracts?: { contracts?: Array<Record<string, unknown>> };
  identity?: { clients?: Array<Record<string, unknown>> };
  dataDomains?: { domains?: Array<Record<string, unknown>> };
}

const REGISTRY_FILES: Array<[keyof OrganizationRegistry, string]> = [
  ['organization', 'organization.json'], ['projects', 'projects.json'], ['dependencies', 'dependencies.json'],
  ['contracts', 'contracts.json'], ['identity', 'identity.json'], ['dataDomains', 'data-domains.json'],
];

/** Read governance/registry/*.json from a directory. Missing files are skipped, malformed ones throw. */
export function loadRegistryDir(dir: string): OrganizationRegistry {
  const registry: Record<string, unknown> = {};
  for (const [key, file] of REGISTRY_FILES) {
    const path = join(dir, file);
    if (existsSync(path)) registry[key] = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  }
  if (!Object.keys(registry).length) throw new Error('No organization registry files were found in the configured directory.');
  return registry as OrganizationRegistry;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

export interface ImportSummary { nodesBefore: number; nodesAfter: number; edgesBefore: number; edgesAfter: number; removedStale: { nodes: number; edges: number }; ref: string }

export function importOrganization(graph: KnowledgeGraph, registry: OrganizationRegistry, now = Date.now()): ImportSummary {
  const before = graph.stats();
  const ref = `registry:${now}`;
  const prov: Provenance = { kind: 'organization-registry', ref, at: now };

  const role = (id: string, title?: string, holder?: string | null) => graph.addNode({
    type: 'Role', key: id, name: title ?? id, props: { ...(holder ? { holder } : {}) }, provenance: prov,
  });
  const project = (id: string, name?: string) => graph.addNode({ type: 'Project', key: id, name: name ?? id, provenance: prov });
  const edge = (from: string, to: string, type: Parameters<KnowledgeGraph['addEdge']>[0]['type'], props?: Record<string, string>) =>
    graph.addEdge({ from, to, type, ...(props ? { props } : {}), provenance: prov });

  for (const r of registry.organization?.roles ?? []) if (str(r.id)) role(r.id, r.title, r.holder);

  for (const p of registry.projects?.projects ?? []) {
    const id = str(p['id']);
    if (!id) continue;
    const pid = project(id, str(p['name'])).id;
    graph.addNode({ type: 'Project', key: id, name: str(p['name']) ?? id, aliases: [id], props: {
      kind: str(p['kind']) ?? null, classification: str(p['classification']) ?? null, responsibilities: strList(p['responsibilities']),
    }, provenance: prov });
    const repo = obj(p['repository']);
    const slugName = str(repo['slug']);
    if (slugName) {
      const rid = graph.addNode({ type: 'Repository', key: slugName, name: slugName, aliases: [str(repo['localDir']) ?? slugName.split('/').pop() ?? slugName], props: { localDir: str(repo['localDir']) ?? null }, provenance: prov }).id;
      edge(pid, rid, 'HAS_REPOSITORY');
    }
    for (const resp of strList(p['responsibilities'])) {
      const bid = graph.addNode({ type: 'BusinessProcess', key: resp, name: resp.replace(/-/g, ' '), aliases: [resp], provenance: prov }).id;
      edge(pid, bid, 'OWNS');
    }
    const raci = obj(p['raci']);
    const link = (roleId: string | undefined, type: 'ACCOUNTABLE_FOR' | 'RESPONSIBLE_FOR' | 'CONSULTED_ON' | 'INFORMED_ON') => {
      if (!roleId) return;
      edge(role(roleId).id, pid, type);
    };
    link(str(raci['accountable']), 'ACCOUNTABLE_FOR');
    link(str(raci['responsible']), 'RESPONSIBLE_FOR');
    for (const c of strList(raci['consulted'])) link(c, 'CONSULTED_ON');
    for (const i of strList(raci['informed'])) link(i, 'INFORMED_ON');
  }

  const api = (id: string, props?: Record<string, string | null>) => graph.addNode({ type: 'API', key: id, name: id, props: props ?? {}, provenance: prov }).id;

  for (const c of registry.contracts?.contracts ?? []) {
    const id = str(c['id']);
    if (!id) continue;
    const canonical = obj(c['canonical']);
    const aid = api(id, { canonicalPath: str(canonical['path']) ?? null, kind: 'contract' });
    const provider = str(c['provider']);
    if (provider) edge(project(provider).id, aid, 'PROVIDES');
    if (Array.isArray(c['copies'])) for (const copy of c['copies']) { const cp = str(obj(copy)['project']); if (cp) edge(project(cp).id, aid, 'CONSUMES'); }
  }

  for (const d of registry.dependencies?.dependencies ?? []) {
    const provider = str(d['provider']);
    const consumers = strList(d['consumers']);
    const depId = str(d['id']);
    if (provider) for (const consumer of consumers) edge(project(consumer).id, project(provider).id, 'DEPENDS_ON', { dependencyId: depId ?? '', contract: str(d['contract'])?.slice(0, 300) ?? '' });
    for (const cid of strList(d['contractIds'])) {
      const aid = api(cid, { kind: 'contract' });
      if (provider) edge(project(provider).id, aid, 'PROVIDES');
      for (const consumer of consumers) edge(project(consumer).id, aid, 'CONSUMES');
      const owner = str(d['owner']);
      if (owner) edge(role(owner).id, aid, 'OWNS');
    }
  }

  for (const client of registry.identity?.clients ?? []) {
    const clientId = str(client['clientId']);
    const owner = str(client['project']);
    if (!clientId) continue;
    const aid = api(`identity-client:${clientId}`, { kind: str(client['kind']) ?? null, clientId });
    if (owner) edge(project(owner).id, aid, 'USES_CLIENT');
  }

  for (const d of registry.dataDomains?.domains ?? []) {
    const id = str(d['id']);
    if (!id) continue;
    const did = graph.addNode({ type: 'DataDomain', key: id, name: str(d['title']) ?? id, aliases: [id], props: {
      personalData: typeof d['personalData'] === 'boolean' ? d['personalData'] : null, classification: str(d['classification']) ?? null,
      synchronization: str(d['synchronization'])?.slice(0, 300) ?? null,
    }, provenance: prov }).id;
    const sor = str(d['systemOfRecord']);
    if (sor) edge(project(sor).id, did, 'SYSTEM_OF_RECORD_FOR');
    for (const c of strList(d['consumers'])) edge(project(c).id, did, 'USES_DATA');
    for (const p of strList(d['producers'])) edge(project(p).id, did, 'PRODUCES');
    const owner = str(d['owner']);
    if (owner) edge(role(owner).id, did, 'OWNS');
  }

  // Drop registry items that earlier imports created and this one no longer asserts.
  const removed = graph.removeProvenance((p) => p.kind === 'organization-registry' && p.ref !== ref);
  graph.save();
  const after = graph.stats();
  return { nodesBefore: before.nodes, nodesAfter: after.nodes, edgesBefore: before.edges, edgesAfter: after.edges, removedStale: { nodes: removed.nodesRemoved, edges: removed.edgesRemoved }, ref };
}

/** Approved episodes: episode -> repository/project (by workspace), files touched, commands run. */
export function importEpisodes(graph: KnowledgeGraph, episodes: StoredEpisode[], now = Date.now()): { imported: number } {
  let imported = 0;
  for (const stored of episodes) {
    if (stored.status !== 'approved') continue;
    const e = stored.episode;
    const prov: Provenance = { kind: 'episode', ref: stored.id, at: now };
    const commands = [...new Set(e.steps.map((s) => s.command).filter((c): c is string => Boolean(c)))].slice(0, 10).map((c) => c.slice(0, 200));
    const nid = graph.addNode({
      type: 'Episode', key: stored.id, name: (e.prompt ?? `Episode ${stored.id.slice(0, 8)}`).slice(0, 120),
      props: { source: e.source, startedAt: e.startedAt, outcome: e.outcome?.status ?? 'unknown', commands, workspace: e.workspace ?? null }, provenance: prov,
    }).id;
    const target = e.workspace ? matchWorkspace(graph, e.workspace) : undefined;
    if (target) graph.addEdge({ from: nid, to: target, type: 'TOUCHES', props: { kind: 'workspace' }, provenance: prov });
    const files = [...new Set(e.steps.map((s) => s.path).filter((p): p is string => Boolean(p)))].slice(0, 30);
    for (const file of files) {
      const fid = graph.addNode({ type: 'Document', key: `file:${(e.workspace ?? '')}/${file}`, name: file.split(/[\\/]/).pop() ?? file, props: { kind: 'file', path: file }, provenance: prov }).id;
      graph.addEdge({ from: nid, to: fid, type: 'TOUCHES', props: { kind: 'file' }, provenance: prov });
    }
    imported += 1;
  }
  graph.save();
  return { imported };
}

function matchWorkspace(graph: KnowledgeGraph, workspace: string): string | undefined {
  const leaf = slug(workspace.split(/[\\/]/).filter(Boolean).pop() ?? workspace);
  // A repository is preferred over the project that owns it.
  for (const type of ['Repository', 'Project']) {
    for (const node of graph.allNodes()) {
      if (node.type !== type) continue;
      const names = [node.name, ...(node.aliases ?? [])].map((n) => slug(n.split('/').pop() ?? n));
      if (names.includes(leaf)) return node.id;
    }
  }
  return undefined;
}

export interface ApprovedDocumentInfo { id: string; title: string; sourceName: string; collection?: string }

/** Approved documents (the server passes only documents in owner-approved collections). */
export function importDocuments(graph: KnowledgeGraph, documents: ApprovedDocumentInfo[], now = Date.now()): { imported: number } {
  let imported = 0;
  for (const doc of documents) {
    if (doc.collection === 'browsing' || doc.collection === 'dev-episodes' || doc.collection === 'knowledge') continue;
    const prov: Provenance = { kind: 'document', ref: doc.id, at: now };
    const did = graph.addNode({ type: 'Document', key: `doc:${doc.id}`, name: doc.title.slice(0, 160), aliases: [doc.sourceName], props: { kind: 'document', sourceName: doc.sourceName, collection: doc.collection ?? null }, provenance: prov }).id;
    if (doc.collection && graph.has(nodeId('Project', doc.collection))) graph.addEdge({ from: did, to: nodeId('Project', doc.collection), type: 'RELATED_TO', props: { via: 'collection' }, provenance: prov });
    imported += 1;
  }
  graph.save();
  return { imported };
}
