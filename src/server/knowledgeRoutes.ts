/**
 * JARVIS Studio, Knowledge view API (/api/knowledge/*). Owner session (DEVICE_MANAGE) required.
 *
 * Reads (search, entity, neighbours, path, dependents, owners, terms) are free. Anything that adds
 * knowledge is either an import from a trusted local source (step-up) or a PENDING proposal. Approving or
 * revoking a proposal needs a fresh authenticator code when TOTP is enabled; rejecting does not.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ENTITY_TYPES, type EntityType, type GraphEdge, type GraphNode, type KnowledgeGraph } from '../knowledge/graph.js';
import { importDocuments, importEpisodes, importOrganization, loadRegistryDir, type ApprovedDocumentInfo } from '../knowledge/importer.js';
import { LearningError, type KnowledgeLearning, type ProposalStatus } from '../knowledge/learning.js';
import type { StoredEpisode } from '../learning/episodeStore.js';
import type { StudioStore } from '../studio/studioStore.js';
import { ownerRequest, STEP_UP_REQUIRED, stepUpSatisfied, type OwnerRouteDeps } from './ownerRouteSupport.js';

export interface KnowledgeRouteDeps extends OwnerRouteDeps {
  graph: KnowledgeGraph;
  learning: KnowledgeLearning;
  studioStore?: StudioStore;
  /** Directory holding governance/registry/*.json. Undefined disables the organization import. */
  registryDir?: string;
  listApprovedEpisodes?(): StoredEpisode[];
  listApprovedDocuments?(deviceId: string): ApprovedDocumentInfo[];
}

/** The approved-source registry (/api/knowledge/sources/*) has its own handler in server.ts; claiming it here answered 404. */
export function isKnowledgeApiPath(pathname: string): boolean {
  if (pathname.startsWith('/api/knowledge/sources/')) return false;
  return pathname === '/api/knowledge' || pathname.startsWith('/api/knowledge/');
}

const brief = (n: GraphNode) => ({ id: n.id, type: n.type, name: n.name });
const edgeOut = (graph: KnowledgeGraph, e: GraphEdge) => ({ id: e.id, type: e.type, from: e.from, to: e.to, fromName: graph.get(e.from)?.name, toName: graph.get(e.to)?.name });
const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'revoked'];

export class KnowledgeRoutes {
  constructor(private readonly deps: KnowledgeRouteDeps) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { jarvis, json, graph, learning } = this.deps;
    const request = await ownerRequest(this.deps, req, res, url, 'Knowledge');
    if (!request) return;
    const { device, method, input } = request;
    const path = url.pathname;
    const q = (name: string) => url.searchParams.get(name) ?? '';

    // ---------- reads ----------
    if (method === 'GET') {
      if (path === '/api/knowledge/stats') return json(res, 200, { ...graph.stats(), proposals: learning.counts(), registryConfigured: Boolean(this.deps.registryDir) });
      if (path === '/api/knowledge/search') {
        const type = q('type');
        const types = type && (ENTITY_TYPES as readonly string[]).includes(type) ? [type as EntityType] : undefined;
        return json(res, 200, { results: graph.search(q('q'), { ...(types ? { types } : {}), limit: 25 }).map((r) => ({ ...brief(r.node), score: Math.round(r.score) })) });
      }
      if (path === '/api/knowledge/terms') return json(res, 200, { terms: graph.terms(q('q')).map((n) => ({ ...brief(n), aliases: n.aliases ?? [], definition: n.props['definition'] ?? '' })) });
      if (path === '/api/knowledge/proposals') {
        const status = q('status');
        if (status && !PROPOSAL_STATUSES.includes(status)) return json(res, 400, { error: 'Unknown status' });
        return json(res, 200, { proposals: learning.list(status ? status as ProposalStatus : undefined) });
      }
      const id = graph.resolve(q('id') || q('q'));
      if (path === '/api/knowledge/entity') {
        const node = id ? graph.get(id) : undefined;
        if (!node) return json(res, 404, { error: 'Entity not found' });
        const edges = graph.edgesOf(node.id);
        return json(res, 200, {
          entity: { ...node, provenance: node.provenance },
          relations: edges.map((e) => ({ ...edgeOut(graph, e), direction: e.from === node.id ? 'out' : 'in', provenance: e.provenance.map((p) => p.kind) })),
          owners: graph.owners(node.id).map((o) => ({ ...brief(o.node), relation: o.relation, ...(o.via ? { via: o.via } : {}) })),
          dependents: graph.dependents(node.id).slice(0, 30).map((d) => ({ ...brief(d.node), depth: d.depth, via: d.via })),
        });
      }
      if (path === '/api/knowledge/neighbours') {
        if (!id) return json(res, 404, { error: 'Entity not found' });
        const depth = Math.max(1, Math.min(3, Number(q('depth')) || 1));
        const sub = graph.neighbours(id, depth, 60);
        return json(res, 200, { center: id, nodes: sub.nodes.map(brief), edges: sub.edges.map((e) => edgeOut(graph, e)) });
      }
      if (path === '/api/knowledge/path') {
        const from = graph.resolve(q('from'));
        const to = graph.resolve(q('to'));
        if (!from || !to) return json(res, 404, { error: 'Entity not found' });
        const found = graph.path(from, to, 6);
        return json(res, 200, found ? { found: true, nodes: found.nodes.map(brief), edges: found.edges.map((e) => edgeOut(graph, e)) } : { found: false, nodes: [], edges: [] });
      }
      if (path === '/api/knowledge/dependents') {
        if (!id) return json(res, 404, { error: 'Entity not found' });
        return json(res, 200, { dependents: graph.dependents(id).map((d) => ({ ...brief(d.node), depth: d.depth, via: d.via })) });
      }
      if (path === '/api/knowledge/owners') {
        if (!id) return json(res, 404, { error: 'Entity not found' });
        return json(res, 200, { owners: graph.owners(id).map((o) => ({ ...brief(o.node), relation: o.relation, ...(o.via ? { via: o.via } : {}) })) });
      }
      return json(res, 404, { error: 'Unknown knowledge route' });
    }

    if (method !== 'POST') return json(res, 405, { error: 'Unsupported method' });

    // ---------- imports ----------
    if (path === '/api/knowledge/import/organization') {
      if (!this.deps.registryDir) return json(res, 503, { error: 'No organization registry directory is configured (set JARVIS_ORG_REGISTRY_DIR)' });
      if (!stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
      try {
        const summary = importOrganization(graph, loadRegistryDir(this.deps.registryDir));
        jarvis.audit.record('KNOWLEDGE_IMPORTED', { source: 'organization-registry', nodes: summary.nodesAfter, edges: summary.edgesAfter }, device.id);
        return json(res, 200, { summary });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : 'Import failed' });
      }
    }
    if (path === '/api/knowledge/import/episodes') {
      if (!stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
      const result = importEpisodes(graph, this.deps.listApprovedEpisodes?.() ?? []);
      jarvis.audit.record('KNOWLEDGE_IMPORTED', { source: 'episodes', imported: result.imported }, device.id);
      return json(res, 200, result);
    }
    if (path === '/api/knowledge/import/documents') {
      if (!stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
      const result = importDocuments(graph, this.deps.listApprovedDocuments?.(device.id) ?? []);
      jarvis.audit.record('KNOWLEDGE_IMPORTED', { source: 'documents', imported: result.imported }, device.id);
      return json(res, 200, result);
    }

    // ---------- proposing: always pending ----------
    try {
      if (path === '/api/knowledge/corrections' || path === '/api/knowledge/answers') {
        const conversationId = input['conversationId'];
        const messageId = input['messageId'];
        if (typeof conversationId !== 'string' || typeof messageId !== 'string') return json(res, 400, { error: 'conversationId and messageId are required' });
        const conversation = this.deps.studioStore?.get(conversationId);
        const index = conversation?.messages.findIndex((m) => m.id === messageId && m.role === 'assistant') ?? -1;
        if (!conversation || index < 0) return json(res, 404, { error: 'Assistant message not found' });
        const answer = conversation.messages[index]!.content;
        const question = [...conversation.messages.slice(0, index)].reverse().find((m) => m.role === 'user')?.content ?? '';
        const proposal = path.endsWith('corrections')
          ? learning.proposeCorrection({ deviceId: device.id, conversationId, messageId, question, originalAnswer: answer, correction: String(input['correction'] ?? '') })
          : learning.proposeAnswer({ deviceId: device.id, conversationId, messageId, question, answer });
        jarvis.audit.record('KNOWLEDGE_PROPOSED', { kind: proposal.kind, proposalId: proposal.id }, device.id);
        return json(res, 201, { proposal });
      }
      if (path === '/api/knowledge/terms') {
        const proposal = learning.proposeTerm({
          deviceId: device.id, term: String(input['term'] ?? ''), definition: String(input['definition'] ?? ''),
          ...(Array.isArray(input['aliases']) ? { aliases: input['aliases'].filter((a): a is string => typeof a === 'string') } : {}),
        });
        jarvis.audit.record('KNOWLEDGE_PROPOSED', { kind: 'term', proposalId: proposal.id }, device.id);
        return json(res, 201, { proposal });
      }

      // ---------- owner decisions ----------
      const decision = /^\/api\/knowledge\/proposals\/([0-9a-f-]{36})\/(approve|reject|revoke)$/.exec(path);
      if (decision) {
        const [, id, action] = decision as unknown as [string, string, 'approve' | 'reject' | 'revoke'];
        if (action !== 'reject' && !stepUpSatisfied(jarvis, device, input)) return json(res, 401, STEP_UP_REQUIRED);
        if (action === 'approve') {
          const proposal = learning.approve(id, device.id);
          jarvis.audit.record('KNOWLEDGE_APPROVED', { kind: proposal.kind, proposalId: id }, device.id);
          return json(res, 200, { proposal });
        }
        if (action === 'reject') {
          const proposal = learning.reject(id, device.id);
          jarvis.audit.record('KNOWLEDGE_REJECTED', { kind: proposal.kind, proposalId: id }, device.id);
          return json(res, 200, { proposal });
        }
        const result = learning.revoke(id, device.id);
        jarvis.audit.record('KNOWLEDGE_REVOKED', { kind: result.proposal.kind, proposalId: id, nodesRemoved: result.nodesRemoved, edgesRemoved: result.edgesRemoved }, device.id);
        return json(res, 200, result);
      }
    } catch (error) {
      if (error instanceof LearningError) return json(res, 400, { error: error.message });
      return json(res, 500, { error: 'Knowledge request failed' });
    }
    return json(res, 404, { error: 'Unknown knowledge route' });
  }
}
