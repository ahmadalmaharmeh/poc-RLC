import type { Pool } from '../../db/pool.js';
import type { Lead } from '../../domain/types.js';
import { renderTemplate } from '../nova/prompt-builder.js';

export const KNOWLEDGE_TOPICS = ['income_requirement', 'accepted_documents', 'reapply_process', 'processing_time', 'data_privacy', 'appeal_process'] as const;

export interface Article {
  id: string;
  topic: string;
  title: string;
  keywords: string[];
  answer: string;
}

/** Light plural folding so "documents" matches "document" and "salaries" matches "salary". */
const stem = (t: string) => (t.length > 4 && t.endsWith('ies') ? `${t.slice(0, -3)}y` : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
const tokens = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2).map(stem);

/**
 * Pure ranking. The model supplies a topic from a closed list (preferred) and the customer's question (fallback).
 * Exact topic wins; otherwise keyword overlap with a minimum score — below that we say "not found" rather than guess.
 */
export function rankArticles(articles: Article[], topic: string | undefined, question: string): Article | null {
  if (topic) {
    const exact = articles.find((a) => a.topic === topic);
    if (exact) return exact;
  }
  const q = new Set(tokens(question));
  let best: { a: Article; score: number } | null = null;
  for (const a of articles) {
    const score = a.keywords.reduce((s, k) => s + (tokens(k).some((t) => q.has(t)) ? 1 : 0), 0);
    if (score > 0 && (!best || score > best.score)) best = { a, score };
  }
  return best && best.score >= 1 ? best.a : null;
}

export class KnowledgeService {
  constructor(private readonly pool: Pool) {}

  /**
   * Approved articles a campaign may answer from, one per topic:
   * - scope `selected`: only its pinned article versions;
   * - scope `all` (or no campaign): the shared library plus the campaign's own articles, which win over the library.
   */
  async articlesFor(campaignId: string | null): Promise<Article[]> {
    const { rows } = await this.pool.query<Article>(
      `SELECT DISTINCT ON (k.topic) k.id, k.topic, k.title, k.keywords, k.answer
         FROM knowledge_articles k
        WHERE k.approved
          AND CASE WHEN (SELECT knowledge_scope FROM call_batches WHERE id = $1::uuid) = 'selected'
                   THEN k.id IN (SELECT article_id FROM campaign_knowledge_articles WHERE campaign_id = $1::uuid)
                   ELSE k.campaign_id IS NULL OR k.campaign_id = $1::uuid END
        ORDER BY k.topic, (k.campaign_id IS NOT NULL) DESC, k.version DESC`,
      [campaignId],
    );
    return rows;
  }

  /** Returns the approved answer personalised with the lead's own system data, or null when nothing approved matches. */
  async answer(p: { topic?: string; question: string; lead: Lead; campaignId?: string | null }): Promise<{ article: Article; text: string } | null> {
    const rows = await this.articlesFor(p.campaignId ?? null);
    const article = rankArticles(rows, p.topic, p.question);
    if (!article) return null;
    const vars: Record<string, string> = {
      first_name: p.lead.firstName,
      rejection_reason: p.lead.rejectionReason,
      ...Object.fromEntries(Object.entries(p.lead.rejectionCriteria).map(([k, v]) => [k, String(v)])),
    };
    return { article, text: renderTemplate(article.answer, vars) };
  }
}
