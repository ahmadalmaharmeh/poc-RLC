import { audit } from '../../db/audit.js';
import { withTx, type Pool } from '../../db/pool.js';
import { analysisJobSchema } from '../../infra/queue/jobs.js';
import { errorMessage, isTransientError, NonRetryableError, RetryableError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../../shared/metrics.js';
import type { CallSessionRepository } from '../calls/call-session.repository.js';
import type { LeadRepository } from '../leads/lead.repository.js';
import type { OutcomeProcessor } from '../outcome/outcome.processor.js';
import type { QualificationEngine } from '../qualification/qualification-engine.js';
import type { QueueRepository } from '../scheduler/queue.repository.js';
import type { TranscriptRepository } from '../transcript/transcript.repository.js';
import type { AnalysisRepository } from './analysis.repository.js';
import type { CallAnalyzer } from './analyzer.js';
import { callAnalysisSchema } from './schema.js';
import { validateSemantics } from './semantic-validator.js';

const STALE_LEASE_SECONDS = 300;

export interface AnalysisServiceDeps {
  pool: Pool;
  sessions: CallSessionRepository;
  leads: LeadRepository;
  queue: QueueRepository;
  transcripts: TranscriptRepository;
  analyses: AnalysisRepository;
  analyzer: CallAnalyzer;
  engine: QualificationEngine;
  outcomes: OutcomeProcessor;
  logger: Logger;
  metrics: Metrics;
  maxAttempts: number;
  now?: () => Date;
}

/**
 * Consumer of analysis jobs. Contract with the queue:
 *   resolves -> message is acked (success, duplicate, or terminal failure already recorded)
 *   throws   -> message is redelivered with backoff (transient failure)
 */
export class AnalysisService {
  constructor(private readonly d: AnalysisServiceDeps) {}

  async handleMessage(body: string): Promise<void> {
    const job = analysisJobSchema.parse(JSON.parse(body)); // poison messages throw -> DLQ after maxReceiveCount
    await this.process(job.callSessionId, job.analysisVersion);
  }

  async process(callSessionId: string, version: number): Promise<void> {
    const d = this.d;
    const log = d.logger.child({ callSessionId, version });

    const lease = await d.analyses.acquire(d.pool, callSessionId, version, STALE_LEASE_SECONDS);
    if (!lease) {
      const status = await d.analyses.getStatus(d.pool, callSessionId, version);
      if (status === 'processing') throw new RetryableError('analysis in flight on another worker'); // don't drop: it may crash
      log.info({ status }, 'duplicate/finished analysis job ignored');
      return;
    }

    const session = await d.sessions.getById(d.pool, callSessionId);
    try {
      if (!session) throw new NonRetryableError('call session not found');
      const [lead, transcript] = await Promise.all([d.leads.getById(d.pool, session.leadId), d.transcripts.list(d.pool, callSessionId)]);
      if (!lead) throw new NonRetryableError('lead not found');
      if (transcript.length === 0) throw new NonRetryableError('transcript is empty');

      const started = Date.now();
      const raw = await d.analyzer.analyze({
        callSessionId,
        leadId: lead.id,
        originalRejectionReason: lead.rejectionReason,
        rejectionCriteria: lead.rejectionCriteria,
        previouslyReported: lead.reportedData,
        toolRecordedInformation: session.collectedInformation,
        transcript,
      });
      d.metrics.timing('AnalysisLatency', Date.now() - started);

      const parsed = callAnalysisSchema.safeParse(raw);
      if (!parsed.success) throw new RetryableError(`model output failed schema validation: ${parsed.error.message}`);

      const flags = validateSemantics(parsed.data, transcript, session.collectedInformation);
      const decision = d.engine.evaluate({ lead, analysis: parsed.data, flags, now: (d.now ?? (() => new Date()))() });

      // One transaction: raw analysis + final decision + lead/queue/follow-up changes commit together or not at all.
      await withTx(d.pool, async (tx) => {
        await d.analyses.complete(tx, lease.id, {
          modelId: d.analyzer.modelId,
          promptVersion: d.analyzer.promptVersion,
          analysisJson: parsed.data,
          flags,
        });
        await d.outcomes.applyDecision(tx, { callSessionId, queueItemId: session.queueItemId, lead, decision, analysis: parsed.data, flags });
      });
      d.metrics.count('AnalysisCompleted', 1, { outcome: decision.status });
      log.info({ outcome: decision.status, flags }, 'analysis completed');
    } catch (err) {
      const exhausted = lease.attempts >= d.maxAttempts;
      if (err instanceof NonRetryableError || exhausted || (!isTransientError(err) && !(err instanceof RetryableError))) {
        await this.failTerminally(lease.id, session, err);
        d.metrics.count('AnalysisFailed');
        return; // ack: failure is recorded and visible (status=failed, queue item=manual_review)
      }
      await d.analyses.markRetrying(d.pool, lease.id, errorMessage(err));
      log.warn({ err, attempt: lease.attempts }, 'analysis failed transiently');
      throw err; // let the queue redeliver with backoff
    }
  }

  private async failTerminally(
    analysisId: string,
    session: { id: string; leadId: string; queueItemId: string } | null,
    err: unknown,
  ): Promise<void> {
    const message = errorMessage(err);
    this.d.logger.error({ err, analysisId }, 'analysis failed terminally');
    await withTx(this.d.pool, async (tx) => {
      await this.d.analyses.markFailed(tx, analysisId, message);
      if (session) {
        await this.d.outcomes.sendToManualReview(tx, { queueItemId: session.queueItemId, leadId: session.leadId, callSessionId: session.id, reason: message });
      } else {
        await audit(tx, { type: 'analysis.failed', payload: { analysisId, reason: message } });
      }
    });
  }

  /** Outbox sweeper: republish jobs that never reached SQS (or whose message was lost). */
  async republishStale(publish: (callSessionId: string, version: number) => Promise<void>, olderThanSeconds = 300): Promise<number> {
    const stale = await this.d.analyses.findUnpublished(this.d.pool, olderThanSeconds);
    for (const s of stale) await publish(s.callSessionId, s.version);
    return stale.length;
  }
}
