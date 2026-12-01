/**
 * Builds the research engine, knowledge graph, learning store and their route handlers from the stores the
 * server already owns. Kept out of server.ts so the server only needs a few registration lines.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JarvisCoreService } from '../core/service.js';
import type { EpisodeStore } from '../learning/episodeStore.js';
import { BROWSING_COLLECTION } from '../browser/browserStore.js';
import { KnowledgeGraph } from '../knowledge/graph.js';
import { KnowledgeLearning, type KnowledgeIndexHook } from '../knowledge/learning.js';
import { graphSnippet } from '../knowledge/snippet.js';
import type { DocumentRagStore } from '../memory/documentRagStore.js';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import { loadResearchConfig } from '../research/config.js';
import { ResearchEngine } from '../research/engine.js';
import { buildResearchProviders } from '../research/index.js';
import type { OrgDocumentHit, WebSearchBackend } from '../research/providers.js';
import { ResearchSessionStore } from '../research/sessionStore.js';
import type { ResearchConfig } from '../research/types.js';
import type { StudioStore } from '../studio/studioStore.js';
import { KnowledgeRoutes } from './knowledgeRoutes.js';
import type { OwnerRouteDeps } from './ownerRouteSupport.js';
import { localGenerator, persistingSetConfig, ResearchRoutes } from './researchRoutes.js';
import { saveResearchConfig } from '../research/config.js';

export interface ResearchKnowledgeOptions extends OwnerRouteDeps {
  ownerControlToken?: string;
  statePath?: string;
  documentRag?: DocumentRagStore;
  knowledgeSources?: KnowledgeSourceRegistry;
  episodeStore?: EpisodeStore;
  studioStore?: StudioStore;
  /** Test seam / owner-chosen search backend; web search stays disabled unless the owner enables it. */
  searchBackend?: WebSearchBackend;
}

export interface ResearchKnowledge {
  research?: ResearchRoutes;
  knowledge?: KnowledgeRoutes;
  /** Bounded, labelled graph snippet for the chat reference context. */
  graphContext(question: string): Array<{ label: string; content: string }>;
}

export function createResearchKnowledge(options: ResearchKnowledgeOptions): ResearchKnowledge {
  const { ownerControlToken, statePath, documentRag, jarvis } = options;
  if (!ownerControlToken) return { graphContext: () => [] };

  const configPath = process.env.JARVIS_RESEARCH_CONFIG || (statePath ? `${statePath}.research-config.json` : './data/research-config.json');
  const holder: { current: ResearchConfig } = { current: loadResearchConfig(configPath) };
  const getConfig = () => holder.current;
  const setConfig = persistingSetConfig(configPath, holder);
  // Materialise the defaults once so the owner has a file to edit.
  if (!existsSync(configPath)) { try { saveResearchConfig(configPath, holder.current); } catch { /* read-only location: defaults still apply in memory */ } }

  const graph = new KnowledgeGraph(statePath ? `${statePath}.knowledge-graph` : './data/knowledge-graph.enc', ownerControlToken);

  const index: KnowledgeIndexHook | undefined = documentRag ? {
    add(proposal) {
      try {
        const result = documentRag.ingest({
          ownerDeviceId: proposal.provenance.proposedBy, sourceName: `knowledge-${proposal.id}.txt`, title: proposal.title.slice(0, 80), collection: 'knowledge',
          content: `${proposal.title}\n${proposal.content}`,
        });
        return `${proposal.provenance.proposedBy}|${result.documentId}`;
      } catch {
        return undefined; // for example the "knowledge" collection is not an approved knowledge source
      }
    },
    remove(ref) {
      const [deviceId, documentId] = ref.split('|');
      if (deviceId && documentId) documentRag.delete(deviceId, documentId);
    },
  } : undefined;
  const learning = new KnowledgeLearning(graph, statePath ? `${statePath}.knowledge-proposals` : './data/knowledge-proposals.enc', ownerControlToken, index);

  const lookup = (deviceId: string) => new Map((documentRag?.list(deviceId) ?? []).map((d) => [d.id, d]));
  const toHits = async (deviceId: string, query: string, limit: number, collection?: string): Promise<OrgDocumentHit[]> => {
    if (!documentRag) return [];
    const hits = await documentRag.search(deviceId, query, limit, undefined, collection);
    const docs = lookup(deviceId);
    return hits.map((h) => {
      const doc = docs.get(h.source.documentId);
      return { content: h.content, title: h.source.title, sourceName: h.source.sourceName, documentId: h.source.documentId, ...(doc?.collection ? { collection: doc.collection } : {}), ...(doc ? { updatedAt: doc.createdAt } : {}) };
    });
  };

  const store = new ResearchSessionStore(statePath ? `${statePath}.research` : './data/research.enc', ownerControlToken);
  const providers = buildResearchProviders(getConfig, {
    organization: {
      searchDocuments: (deviceId, query, limit) => toHits(deviceId, query, limit),
      searchEpisodes: (query, limit) => options.episodeStore?.search(query, limit) ?? [],
      searchMemory: async (deviceId, query, limit) => (await jarvis.memoryManager?.retrieveContextRanked({ deviceId, query, includeLongTerm: true, maxItems: limit, maxChars: 1500 }) ?? [])
        .map((item) => ({ label: item.label, content: item.content })),
    },
    browsing: { searchBrowsing: (deviceId, query, limit) => toHits(deviceId, query, limit, BROWSING_COLLECTION) },
    ...(options.searchBackend ? { searchBackend: options.searchBackend } : {}),
  });
  // The local model is resolved per request so a model that starts later is picked up.
  const engine = new ResearchEngine({ config: getConfig, providers, store, generator: () => localGenerator() });
  const research = new ResearchRoutes({ jarvis, readJsonBody: options.readJsonBody, authorize: options.authorize, json: options.json, engine, store, learning, getConfig, setConfig });

  const registryDir = process.env.JARVIS_ORG_REGISTRY_DIR || (existsSync(resolve(process.cwd(), '..', 'organization', 'governance', 'registry')) ? resolve(process.cwd(), '..', 'organization', 'governance', 'registry') : undefined);
  const knowledge = new KnowledgeRoutes({
    jarvis, readJsonBody: options.readJsonBody, authorize: options.authorize, json: options.json, graph, learning,
    ...(options.studioStore ? { studioStore: options.studioStore } : {}), ...(registryDir ? { registryDir } : {}),
    listApprovedEpisodes: () => options.episodeStore?.list('approved') ?? [],
    listApprovedDocuments: (deviceId) => (documentRag?.list(deviceId) ?? []).filter((d) => !options.knowledgeSources || options.knowledgeSources.isApproved(d.collection))
      .map((d) => ({ id: d.id, title: d.title, sourceName: d.sourceName, ...(d.collection ? { collection: d.collection } : {}) })),
  });

  return { research, knowledge, graphContext: (question) => graphSnippet(graph, question) };
}
