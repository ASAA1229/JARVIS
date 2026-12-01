/**
 * Chooses the vector store from the environment. Default is the zero-setup local SQLite store.
 * Remote adapters are disabled unless their URL variable is set; Pinecone additionally needs the
 * explicit paid flag. Only values' presence is read here; no secret is logged or returned.
 *
 *   JARVIS_RAG_STORE        local (default) | qdrant | chroma | weaviate | milvus | pinecone
 *   JARVIS_RAG_QDRANT_URL / JARVIS_RAG_QDRANT_API_KEY / JARVIS_RAG_QDRANT_COLLECTION
 *   JARVIS_RAG_CHROMA_URL / JARVIS_RAG_CHROMA_TOKEN
 *   JARVIS_RAG_WEAVIATE_URL / JARVIS_RAG_WEAVIATE_API_KEY
 *   JARVIS_RAG_MILVUS_URL / JARVIS_RAG_MILVUS_TOKEN
 *   JARVIS_RAG_PINECONE_PAID=1 / JARVIS_RAG_PINECONE_HOST / JARVIS_RAG_PINECONE_API_KEY
 *   JARVIS_RAG_QUANTIZE=int8   (local store only)
 */
import { ContentCipher } from '../cipher.js';
import { RagError, type VectorStore } from '../types.js';
import { ChromaStore } from './chroma.js';
import { LocalSqliteStore } from './local.js';
import { MilvusStore } from './milvus.js';
import { PineconeStore, pineconePaidFlag } from './pinecone.js';
import { QdrantStore } from './qdrant.js';
import { WeaviateStore } from './weaviate.js';

export const STORE_KINDS = ['local', 'qdrant', 'chroma', 'weaviate', 'milvus', 'pinecone'] as const;
export type StoreKind = typeof STORE_KINDS[number];

export interface AdapterStatus { kind: StoreKind; enabled: boolean; selected: boolean; note: string }

export function adapterStatuses(env: NodeJS.ProcessEnv = process.env): AdapterStatus[] {
  const selected = (env.JARVIS_RAG_STORE ?? 'local').toLowerCase();
  const row = (kind: StoreKind, enabled: boolean, note: string): AdapterStatus => ({ kind, enabled, selected: selected === kind, note });
  return [
    row('local', true, 'built-in SQLite, default'),
    row('qdrant', Boolean(env.JARVIS_RAG_QDRANT_URL), env.JARVIS_RAG_QDRANT_URL ? 'configured' : 'disabled (set JARVIS_RAG_QDRANT_URL)'),
    row('chroma', Boolean(env.JARVIS_RAG_CHROMA_URL), env.JARVIS_RAG_CHROMA_URL ? 'configured' : 'disabled (set JARVIS_RAG_CHROMA_URL)'),
    row('weaviate', Boolean(env.JARVIS_RAG_WEAVIATE_URL), env.JARVIS_RAG_WEAVIATE_URL ? 'configured' : 'disabled (set JARVIS_RAG_WEAVIATE_URL)'),
    row('milvus', Boolean(env.JARVIS_RAG_MILVUS_URL), env.JARVIS_RAG_MILVUS_URL ? 'configured' : 'disabled (set JARVIS_RAG_MILVUS_URL)'),
    row('pinecone', pineconePaidFlag(env) && Boolean(env.JARVIS_RAG_PINECONE_HOST), pineconePaidFlag(env) ? 'paid flag set' : 'disabled: paid cloud provider (needs JARVIS_RAG_PINECONE_PAID=1)'),
  ];
}

export interface CreateStoreOptions {
  ownerControlToken: string;
  /** Path of the local SQLite file (or ':memory:'). */
  localPath: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export function createVectorStore(options: CreateStoreOptions): VectorStore {
  const env = options.env ?? process.env;
  const cipher = new ContentCipher(options.ownerControlToken);
  const kind = (env.JARVIS_RAG_STORE ?? 'local').toLowerCase() as StoreKind;
  const fetchImpl = options.fetchImpl ? { fetchImpl: options.fetchImpl } : {};
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new RagError(`${kind} store selected but ${name} is not set.`, 'invalid_config');
    return value;
  };
  switch (kind) {
    case 'local':
      return new LocalSqliteStore({ path: options.localPath, cipher, quantize: env.JARVIS_RAG_QUANTIZE === 'int8' ? 'int8' : 'none' });
    case 'qdrant':
      return new QdrantStore({ url: need('JARVIS_RAG_QDRANT_URL'), apiKey: env.JARVIS_RAG_QDRANT_API_KEY, collection: env.JARVIS_RAG_QDRANT_COLLECTION, cipher, ...fetchImpl });
    case 'chroma':
      return new ChromaStore({ url: need('JARVIS_RAG_CHROMA_URL'), token: env.JARVIS_RAG_CHROMA_TOKEN, cipher, ...fetchImpl });
    case 'weaviate':
      return new WeaviateStore({ url: need('JARVIS_RAG_WEAVIATE_URL'), apiKey: env.JARVIS_RAG_WEAVIATE_API_KEY, cipher, ...fetchImpl });
    case 'milvus':
      return new MilvusStore({ url: need('JARVIS_RAG_MILVUS_URL'), token: env.JARVIS_RAG_MILVUS_TOKEN, cipher, ...fetchImpl });
    case 'pinecone':
      return new PineconeStore({ host: need('JARVIS_RAG_PINECONE_HOST'), apiKey: need('JARVIS_RAG_PINECONE_API_KEY'), paidProviderEnabled: pineconePaidFlag(env), cipher, ...fetchImpl });
    default:
      throw new RagError(`Unknown JARVIS_RAG_STORE "${kind}". Use one of: ${STORE_KINDS.join(', ')}.`, 'invalid_config');
  }
}
