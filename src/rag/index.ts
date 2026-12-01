/**
 * JARVIS advanced RAG: public interface for pipeline integration.
 *
 *   const rag = createRagService({ ownerControlToken, dataDir });   // local SQLite + loopback Ollama
 *   const chunks = await rag.retrieve('how do refunds work?', { k: 5, sources: ['handbook'], filters: { projects: ['atlas'] } });
 *   const prompt = formatContext(chunks);              // numbered [n] excerpts + citation rules
 *   const analysis = analyzeDocuments(chunks);         // groups, agreements, conflicts for the LLM
 */
import { join } from 'node:path';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import { RagControl } from './control.js';
import { getLlmOrchestrator } from '../ai/llmOrchestrator.js';
import { OllamaEmbeddingService, OrchestratorEmbeddings, type EmbeddingProvider } from './embeddings.js';
import { RagService } from './service.js';
import { createVectorStore } from './stores/factory.js';

export * from './types.js';
export { RagService, type IngestInput, type IngestResult, type SyncSummary, type EpisodeSource, type ConversationSource } from './service.js';
export { HybridRetriever, compressText, citationFor } from './retriever.js';
export { analyzeDocuments, formatContext, describeCitation, type MultiDocumentAnalysis, type Conflict, type Agreement } from './reasoning.js';
export { OllamaEmbeddingService, OrchestratorEmbeddings, NoEmbeddings, type EmbedOrchestrator, type EmbeddingProvider, type EmbeddingStatus } from './embeddings.js';
export { RagControl, type ConnectorConfig, type DocumentRecord, type CollectionRecord } from './control.js';
export { createVectorStore, adapterStatuses, STORE_KINDS } from './stores/factory.js';
export { LocalSqliteStore } from './stores/local.js';
export { QdrantStore } from './stores/qdrant.js';
export { ChromaStore } from './stores/chroma.js';
export { WeaviateStore } from './stores/weaviate.js';
export { MilvusStore } from './stores/milvus.js';
export { PineconeStore, pineconePaidFlag } from './stores/pinecone.js';
export { ContentCipher } from './cipher.js';
export { chunkText } from './chunker.js';
export { countTokens, chunkByTokens, modelFamily, OllamaTokenizer, type TokenChunk } from './tokenizer.js';
export {
  UnifiedIndexer, episodesSource, memorySource, studioChatsSource, browserSource, legacyDocumentsSource, repositorySource, orgRegistrySource,
  type IndexSource, type IndexItem, type IndexProgress, type SourceProgress,
} from './unifiedIndex.js';
export { parseFile, extractDocx } from './parsers.js';
export { migrateDocumentRagStore, stitchChunks } from './migrate.js';
export { assertReadOnlySql, SqlDriverNotApprovedError, createSqlConnector } from './connectors/sql.js';
export { HttpApiConnector, pathAllowed } from './connectors/httpApi.js';

export interface CreateRagOptions {
  ownerControlToken: string;
  /** Directory for rag.sqlite and rag-control.enc (ignored for paths given explicitly below). */
  dataDir: string;
  /** Explicit store / control file paths (e.g. "<state>.rag.sqlite"), overriding dataDir. */
  storePath?: string | undefined;
  controlPath?: string | undefined;
  registry?: KnowledgeSourceRegistry | undefined;
  embeddings?: EmbeddingProvider | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/** Build a RagService with the store chosen by JARVIS_RAG_STORE (default: local SQLite). */
export function createRagService(options: CreateRagOptions): RagService {
  const env = options.env ?? process.env;
  const store = createVectorStore({ ownerControlToken: options.ownerControlToken, localPath: options.storePath ?? join(options.dataDir, 'rag.sqlite'), env });
  const control = new RagControl(options.controlPath ?? join(options.dataDir, 'rag-control.enc'), options.ownerControlToken, options.registry);
  // JARVIS_RAG_EMBEDDINGS=orchestrator routes through the multi-LLM layer (pinned to local Ollama).
  const embeddings = options.embeddings
    ?? (env.JARVIS_RAG_EMBEDDINGS === 'orchestrator' ? new OrchestratorEmbeddings(getLlmOrchestrator()) : new OllamaEmbeddingService());
  return new RagService({ store, control, embeddings });
}
