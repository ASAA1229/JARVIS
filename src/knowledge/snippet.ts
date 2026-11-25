/**
 * Chat integration: a small, bounded, labelled graph snippet relevant to the question.
 * Only entities the question actually mentions (by name or alias) are used, so unrelated chats get nothing.
 * The graph only contains owner-approved or registry-derived knowledge.
 */
import { KnowledgeGraph, norm, type GraphNode } from './graph.js';

export interface SnippetItem { label: string; content: string }

const MAX_ENTITIES = 2;
const MAX_RELATIONS = 6;
const MAX_CHARS = 900;

/** Entities the text mentions by name or alias (longest match first, bounded). */
export function mentionedEntities(graph: KnowledgeGraph, question: string, limit = MAX_ENTITIES, types?: string[]): GraphNode[] {
  const padded = ` ${norm(question)} `;
  const hits: Array<{ node: GraphNode; length: number }> = [];
  for (const node of graph.allNodes()) {
    if (types && !types.includes(node.type)) continue;
    const names = [node.name, ...(node.aliases ?? [])].map(norm).filter((n) => n.length >= 3);
    const match = names.filter((n) => padded.includes(` ${n} `)).sort((a, b) => b.length - a.length)[0];
    if (match) hits.push({ node, length: match.length });
  }
  return hits.sort((a, b) => b.length - a.length).slice(0, limit).map((h) => h.node);
}

function describe(graph: KnowledgeGraph, node: GraphNode): string {
  const parts: string[] = [`${node.name} [${node.type}]`];
  const text = node.props['definition'] ?? node.props['text'];
  if (typeof text === 'string' && text) parts.push(text.slice(0, 300));
  const responsibilities = node.props['responsibilities'];
  if (Array.isArray(responsibilities) && responsibilities.length) parts.push(`responsibilities: ${responsibilities.slice(0, 6).join(', ')}`);
  const relations = graph.edgesOf(node.id).slice(0, MAX_RELATIONS).map((e) => {
    const out = e.from === node.id;
    const other = graph.get(out ? e.to : e.from);
    return other ? `${out ? '' : 'is target of '}${e.type}${out ? ' ->' : ' <-'} ${other.name}` : '';
  }).filter(Boolean);
  if (relations.length) parts.push(`relations: ${relations.join('; ')}`);
  return parts.join(' | ');
}

function relatedKnowledge(graph: KnowledgeGraph, question: string): GraphNode[] {
  const terms = new Set(norm(question).split(' ').filter((t) => t.length > 2));
  if (terms.size < 3) return [];
  const scored: Array<{ node: GraphNode; score: number }> = [];
  for (const node of graph.allNodes()) {
    const kind = node.props['kind'];
    const asked = node.props['question'];
    if (node.type !== 'Document' || typeof asked !== 'string' || !asked || (kind !== 'correction' && kind !== 'approved-answer' && kind !== 'research-result')) continue;
    const theirs = new Set(norm(asked).split(' ').filter((t) => t.length > 2));
    if (theirs.size < 3) continue;
    let shared = 0;
    for (const t of terms) if (theirs.has(t)) shared += 1;
    const score = shared / Math.min(terms.size, theirs.size);
    if (score >= 0.7) scored.push({ node, score: score + (kind === 'correction' ? 0.1 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 2).map((s) => s.node);
}

export function graphSnippet(graph: KnowledgeGraph, question: string): SnippetItem[] {
  if (typeof question !== 'string' || !question.trim()) return [];
  const nodes = [...mentionedEntities(graph, question), ...relatedKnowledge(graph, question)].filter((n, i, all) => all.findIndex((m) => m.id === n.id) === i);
  if (!nodes.length) return [];
  let budget = MAX_CHARS;
  const items: SnippetItem[] = [];
  for (const node of nodes) {
    const content = describe(graph, node).slice(0, budget);
    if (!content) break;
    items.push({ label: `graph:${node.type}/${node.name}`.slice(0, 120), content });
    budget -= content.length;
    if (budget <= 0) break;
  }
  return items;
}
