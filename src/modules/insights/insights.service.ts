import { audit } from '../../db/audit.js';
import type { Pool } from '../../db/pool.js';
import { NonRetryableError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../../shared/metrics.js';
import type { TranscriptRepository } from '../transcript/transcript.repository.js';
import { overallScore, validateEvidence } from './evidence-validator.js';
import type { InsightsAnalyzer } from './insights-analyzer.js';
import type { InsightsPromptInput } from './insights.prompts.js';
import type { InsightsRepository } from './insights.repository.js';
import { callInsightsSchema } from './insights.schema.js';

export type AnalyzeOutcome =
  | { status: 'completed'; flags: string[]; overallScore: number | null }
  | { status: 'already_completed' }
  | { status: 'skipped'; reason: string }
  | { status: 'not_finalized' };

/** Calls shorter than this (customer words) carry nothing worth analysing. */
const MIN_CUSTOMER_WORDS = 3;

/**
 * Post-call intelligence: turns a finished call into a validated, evidence-checked summary for operators.
 * Read-only with respect to the business: it never changes lead, queue or routing state, so it can be retried,
 * re-run with a newer prompt, or switched off without affecting how calls are placed.
 */
export class InsightsService {
  constructor(
    private readonly d: {
      pool: Pool;
      repo: InsightsRepository;
      transcripts: TranscriptRepository;
      analyzer: InsightsAnalyzer;
      logger: Logger;
      metrics?: Metrics;
    },
  ) {}

  get modelId() {
    return this.d.analyzer.modelId;
  }

  async markPending(callSessionId: string): Promise<void> {
    await this.d.repo.markPending(this.d.pool, callSessionId);
  }

  /**
   * One analysis attempt. Throws RetryableError for transient model failures (the workflow retries) and
   * NonRetryableError for output that will never validate. `force` re-analyses a completed call.
   */
  async analyze(callSessionId: string, opts: { force?: boolean } = {}): Promise<AnalyzeOutcome> {
    const ctx = await this.loadContext(callSessionId);
    if (!ctx) throw new NonRetryableError(`call ${callSessionId} not found`);
    if (!ctx.finalized) return { status: 'not_finalized' };

    const existing = await this.d.repo.get(this.d.pool, callSessionId);
    if (existing?.status === 'completed' && !opts.force) return { status: 'already_completed' };

    const customerWords = ctx.input.transcript.filter((l) => l.speaker === 'CUSTOMER').reduce((n, l) => n + l.text.split(/\s+/).filter(Boolean).length, 0);
    if (customerWords < MIN_CUSTOMER_WORDS) {
      const reason = ctx.input.transcript.length === 0 ? 'no_transcript' : 'no_customer_speech';
      await this.d.repo.skip(this.d.pool, callSessionId, reason);
      return { status: 'skipped', reason };
    }

    const { analyzer } = this.d;
    await this.d.repo.markProcessing(this.d.pool, callSessionId, { modelId: analyzer.modelId, promptVersion: analyzer.promptVersion });
    const started = Date.now();
    const result = await analyzer.analyze(ctx.input);

    const parsed = callInsightsSchema.safeParse(result.raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new NonRetryableError(`model output failed schema validation: ${issues}`);
    }
    const { insights, flags } = validateEvidence(parsed.data, ctx.input.transcript.map((l) => l.text));
    const score = overallScore(insights);
    await this.d.repo.complete(this.d.pool, callSessionId, {
      modelId: analyzer.modelId, promptVersion: analyzer.promptVersion, insights, flags, overallScore: score, usage: result.usage,
    });
    await audit(this.d.pool, {
      callSessionId, leadId: ctx.leadId, type: 'insights.completed',
      payload: { modelId: analyzer.modelId, promptVersion: analyzer.promptVersion, flags, overallScore: score, outcome: insights.outcome.result },
    });
    this.d.metrics?.count('InsightsCompleted');
    this.d.metrics?.timing('InsightsLatency', Date.now() - started);
    this.d.logger.info({ callSessionId, flags: flags.length, overallScore: score }, 'call insights completed');
    return { status: 'completed', flags, overallScore: score };
  }

  /** Retries exhausted (or a permanent error): keep the reason for the operator, who can re-run it from the UI. */
  async markFailed(callSessionId: string, reason: string): Promise<void> {
    await this.d.repo.fail(this.d.pool, callSessionId, reason);
    await audit(this.d.pool, { callSessionId, type: 'insights.failed', payload: { reason: reason.slice(0, 500) } });
    this.d.metrics?.count('InsightsFailed');
    this.d.logger.warn({ callSessionId, reason }, 'call insights failed');
  }

  private async loadContext(callSessionId: string): Promise<{ finalized: boolean; leadId: string; input: InsightsPromptInput } | null> {
    const { rows } = await this.d.pool.query(
      `SELECT s.lead_id, s.finalized_at, s.started_at, s.duration_seconds, s.termination_reason, s.collected_information,
              q.last_outcome, b.name AS campaign_name, b.instructions, l.first_name, l.rejection_reason
         FROM call_sessions s
         JOIN call_queue_items q ON q.id = s.queue_item_id
         JOIN call_batches b ON b.id = q.batch_id
         JOIN leads l ON l.id = s.lead_id
        WHERE s.id = $1`,
      [callSessionId],
    );
    const r = rows[0];
    if (!r) return null;
    const [lines, routing] = await Promise.all([
      this.d.transcripts.list(this.d.pool, callSessionId),
      this.d.pool.query(
        `SELECT d.intent, d.action, d.status, b.display_name AS buyer FROM call_routing_decisions d
           LEFT JOIN buyers b ON b.id = d.buyer_id WHERE d.call_session_id = $1 ORDER BY d.created_at`,
        [callSessionId],
      ),
    ]);
    return {
      finalized: r.finalized_at != null,
      leadId: r.lead_id,
      input: {
        campaign: { name: r.campaign_name, instructions: r.instructions ?? null },
        lead: { firstName: r.first_name ?? null, rejectionReason: r.rejection_reason ?? null },
        call: {
          startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
          durationSeconds: r.duration_seconds ?? null,
          outcome: r.last_outcome ?? null,
          terminationReason: r.termination_reason ?? null,
        },
        collectedInformation: (r.collected_information ?? {}) as Record<string, unknown>,
        routing: routing.rows.map((x) => ({ intent: x.intent, action: x.action, status: x.status, buyer: x.buyer ?? null })),
        transcript: lines.map((l, i) => ({ n: i + 1, speaker: l.speaker === 'USER' ? 'CUSTOMER' as const : 'AGENT' as const, text: l.text })),
      },
    };
  }
}
