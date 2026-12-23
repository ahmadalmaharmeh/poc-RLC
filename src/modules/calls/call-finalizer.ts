import { audit } from '../../db/audit.js';
import { withTx, type Pool } from '../../db/pool.js';
import { isTerminalCallStatus } from '../../domain/types.js';
import type { JobPublisher } from '../../infra/queue/jobs.js';
import type { Logger } from '../../shared/logger.js';
import type { AnalysisRepository } from '../analysis/analysis.repository.js';
import type { OutcomeProcessor } from '../outcome/outcome.processor.js';
import type { TranscriptRepository } from '../transcript/transcript.repository.js';
import type { CallSessionRepository } from './call-session.repository.js';

/**
 * Closes the loop on a call exactly once. Called from three places that race by design:
 *   - Twilio status callback (call ended), - media stream close, - the sweeper.
 * A call is finalized only when it is terminal AND its stream is closed (or the grace period elapsed),
 * so transcript lines still being flushed are never lost. Row lock + finalized_at make it idempotent.
 */
export class CallFinalizer {
  constructor(
    private readonly pool: Pool,
    private readonly sessions: CallSessionRepository,
    private readonly transcripts: TranscriptRepository,
    private readonly analyses: AnalysisRepository,
    private readonly outcomes: OutcomeProcessor,
    private readonly publisher: JobPublisher,
    private readonly logger: Logger,
    private readonly graceSeconds: number,
    private readonly postCallEnabled = true,
    /** Notified after commit (e.g. signals the Temporal workflow waiting on this call). Must not throw. */
    private readonly onFinalized: (e: { callSessionId: string; queueItemId: string }) => Promise<void> = async () => undefined,
  ) {}

  async tryFinalize(callSessionId: string, now = new Date()): Promise<'finalized' | 'not_ready' | 'already_done'> {
    const published = await withTx(this.pool, async (tx) => {
      const s = await this.sessions.getById(tx, callSessionId, true);
      if (!s) return 'already_done' as const;
      if (s.finalizedAt) return 'already_done' as const;
      if (!isTerminalCallStatus(s.status)) return 'not_ready' as const;

      const graceElapsed = s.endedAt !== null && now.getTime() - s.endedAt.getTime() >= this.graceSeconds * 1000;
      const streamDone = s.streamClosedAt !== null || s.twilioStreamSid === null;
      if (!streamDone && !graceElapsed) return 'not_ready' as const;

      const lines = await this.transcripts.count(tx, s.id);
      await tx.query(
        `UPDATE call_sessions SET finalized_at = now(),
                transcript_status = CASE WHEN transcript_status = 'open' AND $2 > 0 THEN 'incomplete' ELSE transcript_status END,
                updated_at = now() WHERE id = $1`,
        [s.id, lines],
      );

      if (s.status === 'completed' && lines > 0 && !this.postCallEnabled) {
        // Real-time-only mode: the transcript is the end product; no analysis, no qualification.
        await tx.query(
          `UPDATE call_queue_items
              SET status = 'completed', locked_by = NULL, locked_until = NULL, updated_at = now(),
                  last_outcome = COALESCE((SELECT CASE action WHEN 'transfer' THEN 'transferred' WHEN 'callback' THEN 'callback_requested' END
                                             FROM call_routing_decisions WHERE call_session_id = $2 AND action IN ('transfer', 'callback')
                                            ORDER BY created_at DESC LIMIT 1), 'call_completed')
            WHERE id = $1`,
          [s.queueItemId, s.id],
        );
        await audit(tx, { leadId: s.leadId, callSessionId: s.id, type: 'call.finalized', payload: { transcript_lines: lines, transcript_status: s.transcriptStatus, post_call: false } });
        return { analysis: false as const, queueItemId: s.queueItemId };
      }

      if (s.status === 'completed' && lines > 0) {
        await this.analyses.createPending(tx, s.id);
        await tx.query(`UPDATE call_queue_items SET status = 'awaiting_analysis', updated_at = now() WHERE id = $1`, [s.queueItemId]);
        await audit(tx, { leadId: s.leadId, callSessionId: s.id, type: 'call.finalized', payload: { transcript_lines: lines, transcript_status: s.transcriptStatus } });
        return { analysis: true as const, queueItemId: s.queueItemId };
      }

      const reason = s.status === 'completed' ? 'no_conversation' : s.status;
      await this.outcomes.handleUnconnected(tx, { queueItemId: s.queueItemId, leadId: s.leadId, callSessionId: s.id, reason, now });
      await audit(tx, { leadId: s.leadId, callSessionId: s.id, type: 'call.finalized', payload: { status: s.status, analysis: false } });
      return { analysis: false as const, queueItemId: s.queueItemId };
    });

    if (published === 'not_ready' || published === 'already_done') return published;
    if (published.analysis) await this.publishAnalysis(callSessionId, 1);
    this.logger.info({ callSessionId, analysis: published.analysis }, 'call finalized');
    await this.onFinalized({ callSessionId, queueItemId: published.queueItemId }).catch((err) => this.logger.warn({ err, callSessionId }, 'onFinalized hook failed'));
    return 'finalized';
  }

  /** Publish after commit; a failure here is repaired by the outbox sweeper (enqueued_at stays NULL). */
  async publishAnalysis(callSessionId: string, analysisVersion: number): Promise<void> {
    try {
      await this.publisher.publish('analysis', { type: 'analysis', callSessionId, analysisVersion });
      await this.analyses.markEnqueued(this.pool, callSessionId, analysisVersion);
    } catch (err) {
      this.logger.error({ err, callSessionId }, 'analysis publish failed; outbox sweeper will retry');
    }
  }
}
