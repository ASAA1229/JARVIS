/**
 * Local typed property graph for the enterprise knowledge graph (E3:D4.22).
 *
 * Stored as one AES-256-GCM encrypted JSON file (owner token, like the other stores). EVERY node and
 * edge carries provenance (the knowledge pollution guard): where it came from and under which import or
 * proposal. Removing by provenance cascades: items whose last provenance is removed disappear, and edges
 * never dangle.
 */
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';

export const ENTITY_TYPES = [
  'User', 'Role', 'Team', 'Project', 'Repository', 'Document', 'API', 'DataDomain', 'Terminology', 'BusinessProcess', 'Episode', 'ResearchSource',
] as const;
export type EntityType = typeof ENTITY_TYPES[number];

export const EDGE_TYPES = [
  'ACCOUNTABLE_FOR', 'RESPONSIBLE_FOR', 'CONSULTED_ON', 'INFORMED_ON', 'OWNS', 'HAS_REPOSITORY', 'DEPENDS_ON', 'PROVIDES', 'CONSUMES',
  'SYSTEM_OF_RECORD_FOR', 'USES_DATA', 'PRODUCES', 'USES_CLIENT', 'DEFINES', 'CITES', 'TOUCHES', 'CORRECTS', 'RELATED_TO', 'HAS_ROLE',
] as const;
export type EdgeType = typeof EDGE_TYPES[number];

export type ProvenanceKind = 'organization-registry' | 'episode' | 'document' | 'research' | 'correction' | 'approved-answer' | 'term' | 'manual';

export interface Provenance {
  kind: ProvenanceKind;
  /** Stable reference: registry file, episode id, document id, session id, proposal id. */
  ref: string;
  at: number;
}

export type PropValue = string | number | boolean | string[] | null;

export interface GraphNode {
  id: string;
  type: EntityType;
  name: string;
  aliases?: string[];
  props: Record<string, PropValue>;
  provenance: Provenance[];
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  props: Record<string, PropValue>;
  provenance: Provenance[];
}

interface Payload { version: 1; nodes: GraphNode[]; edges: GraphEdge[] }

const MAX_NODES = 20_000;
const MAX_EDGES = 100_000;
const MAX_STRING = 2000;

export class GraphError extends Error {}

export const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'unnamed';
export const nodeId = (type: EntityType, key: string): string => `${type}:${slug(key)}`;
export const norm = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const sameProv = (a: Provenance, b: Provenance) => a.kind === b.kind && a.ref === b.ref;

function cleanProps(props: Record<string, PropValue> | undefined): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const [key, value] of Object.entries(props ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, MAX_STRING);
    else if (Array.isArray(value)) out[key] = value.filter((v) => typeof v === 'string').slice(0, 50).map((v) => v.slice(0, 300));
    else if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

export class KnowledgeGraph {
  private readonly file?: EncryptedJsonFile<Payload>;
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private out = new Map<string, Set<string>>();
  private inn = new Map<string, Set<string>>();

  /** With a path and owner token the graph is encrypted at rest; without, it is memory-only. */
  constructor(filePath?: string, ownerControlToken?: string) {
    if (!filePath || !ownerControlToken) return;
    this.file = new EncryptedJsonFile<Payload>(filePath, ownerControlToken, 'JARVIS-KNOWLEDGE-GRAPH-V1');
    const payload = this.file.read();
    if (payload === undefined) return;
    if (!payload || payload.version !== 1 || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges) || payload.nodes.length > MAX_NODES || payload.edges.length > MAX_EDGES ||
        !payload.nodes.every((n) => n && typeof n.id === 'string' && (ENTITY_TYPES as readonly string[]).includes(n.type) && Array.isArray(n.provenance) && n.provenance.length > 0) ||
        !payload.edges.every((e) => e && typeof e.id === 'string' && typeof e.from === 'string' && typeof e.to === 'string' && Array.isArray(e.provenance) && e.provenance.length > 0)) {
      throw new Error('Knowledge graph failed validation; refusing to overwrite it.');
    }
    for (const n of payload.nodes) this.nodes.set(n.id, n);
    for (const e of payload.edges) if (this.nodes.has(e.from) && this.nodes.has(e.to)) this.link(e);
  }

  private link(edge: GraphEdge): void {
    this.edges.set(edge.id, edge);
    if (!this.out.has(edge.from)) this.out.set(edge.from, new Set());
    if (!this.inn.has(edge.to)) this.inn.set(edge.to, new Set());
    this.out.get(edge.from)!.add(edge.id);
    this.inn.get(edge.to)!.add(edge.id);
  }

  private unlink(edge: GraphEdge): void {
    this.edges.delete(edge.id);
    this.out.get(edge.from)?.delete(edge.id);
    this.inn.get(edge.to)?.delete(edge.id);
  }

  private persist(): void {
    this.file?.write({ version: 1, nodes: [...this.nodes.values()], edges: [...this.edges.values()] });
  }

  /** Persist after a batch of mutations. */
  save(): void { this.persist(); }

  // ---------- mutation (all require provenance) ----------
  addNode(input: { type: EntityType; key: string; name: string; aliases?: string[]; props?: Record<string, PropValue>; provenance: Provenance }): GraphNode {
    if (!input.provenance?.kind || !input.provenance.ref) throw new GraphError('Every node needs provenance.');
    const id = nodeId(input.type, input.key);
    const existing = this.nodes.get(id);
    if (existing) {
      if (!existing.provenance.some((p) => sameProv(p, input.provenance))) existing.provenance.push(input.provenance);
      Object.assign(existing.props, cleanProps(input.props));
      if (input.aliases?.length) existing.aliases = [...new Set([...(existing.aliases ?? []), ...input.aliases.map((a) => a.slice(0, 120))])].slice(0, 20);
      return existing;
    }
    if (this.nodes.size >= MAX_NODES) throw new GraphError('Knowledge graph node limit reached.');
    const node: GraphNode = {
      id, type: input.type, name: input.name.slice(0, 200),
      ...(input.aliases?.length ? { aliases: [...new Set(input.aliases.map((a) => a.slice(0, 120)))].slice(0, 20) } : {}),
      props: cleanProps(input.props), provenance: [input.provenance],
    };
    this.nodes.set(id, node);
    return node;
  }

  addEdge(input: { from: string; to: string; type: EdgeType; props?: Record<string, PropValue>; provenance: Provenance }): GraphEdge | null {
    if (!input.provenance?.kind || !input.provenance.ref) throw new GraphError('Every edge needs provenance.');
    if (!this.nodes.has(input.from) || !this.nodes.has(input.to) || input.from === input.to) return null;
    const id = `${input.from}|${input.type}|${input.to}`;
    const existing = this.edges.get(id);
    if (existing) {
      if (!existing.provenance.some((p) => sameProv(p, input.provenance))) existing.provenance.push(input.provenance);
      Object.assign(existing.props, cleanProps(input.props));
      return existing;
    }
    if (this.edges.size >= MAX_EDGES) throw new GraphError('Knowledge graph edge limit reached.');
    const edge: GraphEdge = { id, from: input.from, to: input.to, type: input.type, props: cleanProps(input.props), provenance: [input.provenance] };
    this.link(edge);
    return edge;
  }

  /**
   * Cascade removal: drop every provenance entry matching the predicate; nodes and edges left without
   * provenance are deleted, and edges touching deleted nodes go with them.
   */
  removeProvenance(match: (p: Provenance) => boolean): { nodesRemoved: number; edgesRemoved: number; nodeIds: string[] } {
    let edgesRemoved = 0;
    const nodeIds: string[] = [];
    for (const edge of [...this.edges.values()]) {
      edge.provenance = edge.provenance.filter((p) => !match(p));
      if (!edge.provenance.length) { this.unlink(edge); edgesRemoved += 1; }
    }
    for (const node of [...this.nodes.values()]) {
      node.provenance = node.provenance.filter((p) => !match(p));
      if (!node.provenance.length) { this.nodes.delete(node.id); nodeIds.push(node.id); }
    }
    for (const edge of [...this.edges.values()]) {
      if (!this.nodes.has(edge.from) || !this.nodes.has(edge.to)) { this.unlink(edge); edgesRemoved += 1; }
    }
    for (const id of nodeIds) { this.out.delete(id); this.inn.delete(id); }
    this.persist();
    return { nodesRemoved: nodeIds.length, edgesRemoved, nodeIds };
  }

  // ---------- reads ----------
  get(id: string): GraphNode | undefined { return this.nodes.get(id); }
  has(id: string): boolean { return this.nodes.has(id); }
  stats(): { nodes: number; edges: number; byType: Record<string, number> } {
    const byType: Record<string, number> = {};
    for (const n of this.nodes.values()) byType[n.type] = (byType[n.type] ?? 0) + 1;
    return { nodes: this.nodes.size, edges: this.edges.size, byType };
  }
  allNodes(): GraphNode[] { return [...this.nodes.values()]; }
  allEdges(): GraphEdge[] { return [...this.edges.values()]; }
  edgesOf(id: string, direction: 'out' | 'in' | 'both' = 'both'): GraphEdge[] {
    const ids = new Set<string>();
    if (direction !== 'in') for (const e of this.out.get(id) ?? []) ids.add(e);
    if (direction !== 'out') for (const e of this.inn.get(id) ?? []) ids.add(e);
    return [...ids].map((e) => this.edges.get(e)!).filter(Boolean);
  }

  /** Name/alias/property text search, scored. */
  search(query: string, options: { types?: EntityType[]; limit?: number } = {}): Array<{ node: GraphNode; score: number }> {
    const q = norm(query);
    if (!q) return [];
    const terms = [...new Set(q.split(' ').filter((t) => t.length > 1))];
    const results: Array<{ node: GraphNode; score: number }> = [];
    for (const node of this.nodes.values()) {
      if (options.types && !options.types.includes(node.type)) continue;
      const name = norm(node.name);
      const aliases = (node.aliases ?? []).map(norm);
      let score = 0;
      if (name === q || aliases.includes(q)) score = 100;
      else if (name.includes(q) || aliases.some((a) => a.includes(q))) score = 70;
      else {
        const hay = [name, ...aliases, ...Object.values(node.props).map((v) => norm(Array.isArray(v) ? v.join(' ') : String(v ?? '')))].join(' ');
        const hits = terms.filter((t) => hay.includes(t)).length;
        const nameHits = terms.filter((t) => name.includes(t)).length;
        if (hits) score = (hits / terms.length) * 40 + nameHits * 5;
      }
      if (score > 0) results.push({ node, score });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 20);
  }

  /** Resolve an id, exact name or best search hit to a node id. */
  resolve(ref: string): string | undefined {
    if (this.nodes.has(ref)) return ref;
    return this.search(ref, { limit: 1 })[0]?.node.id;
  }

  neighbours(id: string, depth = 1, limit = 60): { nodes: GraphNode[]; edges: GraphEdge[] } {
    const start = this.nodes.get(id);
    if (!start) return { nodes: [], edges: [] };
    const seen = new Set([id]);
    const edgeIds = new Set<string>();
    let frontier = [id];
    for (let d = 0; d < Math.min(depth, 3) && frontier.length; d += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const edge of this.edgesOf(current)) {
          const other = edge.from === current ? edge.to : edge.from;
          if (!seen.has(other)) {
            if (seen.size >= limit) continue;
            seen.add(other); next.push(other);
          }
          if (seen.has(other)) edgeIds.add(edge.id);
        }
      }
      frontier = next;
    }
    return { nodes: [...seen].map((s) => this.nodes.get(s)!), edges: [...edgeIds].map((e) => this.edges.get(e)!) };
  }

  /** Shortest undirected path (BFS), up to maxDepth hops. */
  path(fromId: string, toId: string, maxDepth = 6): { nodes: GraphNode[]; edges: GraphEdge[] } | null {
    if (!this.nodes.has(fromId) || !this.nodes.has(toId)) return null;
    if (fromId === toId) return { nodes: [this.nodes.get(fromId)!], edges: [] };
    const prev = new Map<string, { node: string; edge: GraphEdge }>();
    const seen = new Set([fromId]);
    let frontier = [fromId];
    for (let d = 0; d < maxDepth && frontier.length; d += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const edge of this.edgesOf(current)) {
          const other = edge.from === current ? edge.to : edge.from;
          if (seen.has(other)) continue;
          seen.add(other);
          prev.set(other, { node: current, edge });
          if (other === toId) {
            const nodes = [this.nodes.get(toId)!];
            const edges: GraphEdge[] = [];
            let cursor = toId;
            while (cursor !== fromId) { const p = prev.get(cursor)!; edges.unshift(p.edge); nodes.unshift(this.nodes.get(p.node)!); cursor = p.node; }
            return { nodes, edges };
          }
          next.push(other);
        }
      }
      frontier = next;
    }
    return null;
  }

  /** What depends on X: inbound DEPENDS_ON / CONSUMES / USES_DATA, transitively through projects. */
  dependents(id: string, maxDepth = 3): Array<{ node: GraphNode; depth: number; via: string }> {
    if (!this.nodes.has(id)) return [];
    const types = new Set<EdgeType>(['DEPENDS_ON', 'CONSUMES', 'USES_DATA']);
    const found = new Map<string, { depth: number; via: string }>();
    let frontier = [id];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const edge of this.edgesOf(current, 'in')) {
          if (!types.has(edge.type) || edge.from === id || found.has(edge.from)) continue;
          found.set(edge.from, { depth, via: `${edge.type} ${this.nodes.get(current)!.name}` });
          next.push(edge.from);
        }
      }
      frontier = next;
    }
    return [...found.entries()].map(([nid, v]) => ({ node: this.nodes.get(nid)!, ...v })).sort((a, b) => a.depth - b.depth || a.node.name.localeCompare(b.node.name));
  }

  /** Who owns X: accountable/responsible roles, the providing project, the system of record, the owning project. */
  owners(id: string): Array<{ node: GraphNode; relation: string; via?: string }> {
    const node = this.nodes.get(id);
    if (!node) return [];
    const direct: EdgeType[] = ['OWNS', 'ACCOUNTABLE_FOR', 'RESPONSIBLE_FOR', 'PROVIDES', 'SYSTEM_OF_RECORD_FOR', 'HAS_REPOSITORY'];
    const result: Array<{ node: GraphNode; relation: string; via?: string }> = [];
    const seen = new Set<string>();
    for (const edge of this.edgesOf(id, 'in')) {
      if (!direct.includes(edge.type)) continue;
      const owner = this.nodes.get(edge.from)!;
      result.push({ node: owner, relation: edge.type });
      seen.add(`${owner.id}|${edge.type}`);
      // An owning project is itself accountable to roles.
      if (owner.type === 'Project') {
        for (const upper of this.edgesOf(owner.id, 'in')) {
          if (upper.type !== 'ACCOUNTABLE_FOR' && upper.type !== 'RESPONSIBLE_FOR') continue;
          const key = `${upper.from}|${upper.type}|${owner.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          result.push({ node: this.nodes.get(upper.from)!, relation: upper.type, via: owner.name });
        }
      }
    }
    return result;
  }

  terms(query: string, limit = 10): GraphNode[] {
    return this.search(query, { types: ['Terminology'], limit }).map((r) => r.node);
  }
}
