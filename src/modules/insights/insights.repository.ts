import type { Db } from '../../db/pool.js';
import type { VerifiedInsights } from './insights.schema.js';

export type InsightsStatus = 'pending' | 'processing' | 'completed' | 'skipped' | 'failed';

export interface InsightsRow {
  callSessionId: string;
  status: InsightsStatus;
  modelId: string | null;
  promptVersion: string | null;
  headline: string | null;
  summary: string | null;
  sentiment: string | null;
  overallScore: number | null;
  insights: VerifiedInsights | null;
  validationFlags: string[];
  skipReason: string | null;
  attempts: number;
  errorMessage: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; latencyMs: number | null };
  analyzedAt: Date | null;
  updatedAt: Date;
}

type Raw = Record<string, unknown>;
const toRow = (r: Raw): InsightsRow => ({
  callSessionId: r.call_session_id as string,
  status: r.status as InsightsStatus,
  modelId: (r.model_id ?? null) as string | null,
  promptVersion: (r.prompt_version ?? null) as string | null,
  headline: (r.headline ?? null) as string | null,
  summary: (r.summary ?? null) as string | null,
  sentiment: (r.sentiment ?? null) as string | null,
  overallScore: r.overall_score == null ? null : Number(r.overall_score),
  insights: (r.insights ?? null) as VerifiedInsights | null,
  validationFlags: (r.validation_flags ?? []) as string[],
  skipReason: (r.skip_reason ?? null) as string | null,
  attempts: r.attempts as number,
  errorMessage: (r.error_message ?? null) as string | null,
  usage: { inputTokens: (r.input_tokens ?? null) as number | null, outputTokens: (r.output_tokens ?? null) as number | null, latencyMs: (r.latency_ms ?? null) as number | null },
  analyzedAt: (r.analyzed_at ?? null) as Date | null,
  updatedAt: r.updated_at as Date,
});

export class InsightsRepository {
  async get(db: Db, callSessionId: string): Promise<InsightsRow | null> {
    const { rows } = await db.query(`SELECT * FROM call_insights WHERE call_session_id = $1`, [callSessionId]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  /** Marks the call as queued for analysis (idempotent; a completed result stays visible until it is replaced). */
  async markPending(db: Db, callSessionId: string): Promise<void> {
    await db.query(
      `INSERT INTO call_insights (call_session_id, status) VALUES ($1, 'pending')
       ON CONFLICT (call_session_id) DO UPDATE SET status = CASE WHEN call_insights.status = 'completed' THEN call_insights.status ELSE 'pending' END,
                                                   updated_at = now()`,
      [callSessionId],
    );
  }

  async markProcessing(db: Db, callSessionId: string, p: { modelId: string; promptVersion: string }): Promise<void> {
    await db.query(
      `INSERT INTO call_insights (call_session_id, status, model_id, prompt_version, attempts) VALUES ($1, 'processing', $2, $3, 1)
       ON CONFLICT (call_session_id) DO UPDATE SET status = 'processing', model_id = $2, prompt_version = $3,
              attempts = call_insights.attempts + 1, error_message = NULL, updated_at = now()`,
      [callSessionId, p.modelId, p.promptVersion],
    );
  }

  async complete(
    db: Db,
    callSessionId: string,
    p: { modelId: string; promptVersion: string; insights: VerifiedInsights; flags: string[]; overallScore: number | null; usage: InsightsRow['usage'] },
  ): Promise<void> {
    await db.query(
      `UPDATE call_insights SET status = 'completed', model_id = $2, prompt_version = $3, headline = $4, summary = $5, sentiment = $6,
              overall_score = $7, insights = $8, validation_flags = $9, skip_reason = NULL, error_message = NULL,
              input_tokens = $10, output_tokens = $11, latency_ms = $12, analyzed_at = now(), updated_at = now()
        WHERE call_session_id = $1`,
      [
        callSessionId, p.modelId, p.promptVersion, p.insights.headline, p.insights.summary, p.insights.customer.sentiment,
        p.overallScore, JSON.stringify(p.insights), JSON.stringify(p.flags), p.usage.inputTokens, p.usage.outputTokens, p.usage.latencyMs,
      ],
    );
  }

  async skip(db: Db, callSessionId: string, reason: string): Promise<void> {
    await db.query(
      `INSERT INTO call_insights (call_session_id, status, skip_reason, analyzed_at) VALUES ($1, 'skipped', $2, now())
       ON CONFLICT (call_session_id) DO UPDATE SET status = 'skipped', skip_reason = $2, headline = NULL, summary = NULL, sentiment = NULL,
              overall_score = NULL, insights = NULL, error_message = NULL, analyzed_at = now(), updated_at = now()`,
      [callSessionId, reason],
    );
  }

  async fail(db: Db, callSessionId: string, error: string): Promise<void> {
    await db.query(
      `UPDATE call_insights SET status = 'failed', error_message = $2, updated_at = now() WHERE call_session_id = $1`,
      [callSessionId, error.slice(0, 1000)],
    );
  }
}
