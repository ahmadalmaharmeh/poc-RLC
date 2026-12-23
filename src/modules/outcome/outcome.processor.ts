import type { PoolClient } from 'pg';
import { audit } from '../../db/audit.js';
import type { Lead } from '../../domain/types.js';
import type { CallAnalysis } from '../analysis/schema.js';
import type { ValidationFlag } from '../analysis/semantic-validator.js';
import type { LeadRepository } from '../leads/lead.repository.js';
import type { QualificationDecision } from '../qualification/types.js';
import { nextAttemptAt, parsePolicy } from '../scheduler/campaign-policy.js';
import type { QueueRepository } from '../scheduler/queue.repository.js';

const LEAD_STATUS_BY_OUTCOME: Partial<Record<QualificationDecision['status'], string>> = {
  potentially_qualified: 'pending_review',
  requires_verification: 'awaiting_documents',
};

/** Applies business outcomes to lead + queue state. Always called inside the caller's transaction. */
export class OutcomeProcessor {
  constructor(
    private readonly leads: LeadRepository,
    private readonly queue: QueueRepository,
  ) {}

  /**
   * Persist the backend's final decision. Idempotent: the unique(call_session_id) insert is the gate,
   * so a duplicate delivery changes nothing and schedules no duplicate follow-up.
   */
  async applyDecision(
    tx: PoolClient,
    p: {
      callSessionId: string;
      queueItemId: string;
      lead: Lead;
      decision: QualificationDecision;
      analysis: CallAnalysis;
      flags: ValidationFlag[];
    },
  ): Promise<boolean> {
    const { decision, lead, analysis } = p;
    const inserted = await tx.query(
      `INSERT INTO lead_qualification_results
         (call_session_id, lead_id, qualification_status, rejection_reason_resolved, verification_required, next_action, decision_metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (call_session_id) DO NOTHING`,
      [
        p.callSessionId,
        lead.id,
        decision.status,
        decision.rejectionReasonResolved,
        decision.verificationRequired,
        decision.nextAction,
        JSON.stringify({
          rule_id: decision.ruleId,
          reasons: decision.reasons,
          validation_flags: p.flags,
          model_recommendation: { call_outcome: analysis.call_outcome, next_action: analysis.recommended_next_action },
        }),
      ],
    );
    if ((inserted.rowCount ?? 0) === 0) return false;

    if (decision.followUpAt) {
      await tx.query(
        `INSERT INTO follow_up_jobs (lead_id, call_session_id, kind, due_at) VALUES ($1, $2, $3, $4) ON CONFLICT (call_session_id) DO NOTHING`,
        [lead.id, p.callSessionId, decision.nextAction, decision.followUpAt],
      );
    }
    const leadStatus = LEAD_STATUS_BY_OUTCOME[decision.status];
    if (leadStatus) await this.leads.setStatus(tx, lead.id, leadStatus);
    if (decision.status === 'not_interested') await this.leads.setStatus(tx, lead.id, 'closed_not_interested', true);

    await this.queue.setState(tx, p.queueItemId, 'completed', { lastOutcome: decision.status });
    await audit(tx, {
      leadId: lead.id,
      callSessionId: p.callSessionId,
      type: 'qualification.decided',
      payload: { status: decision.status, next_action: decision.nextAction, rule: decision.ruleId },
    });
    return true;
  }

  /** The call produced no usable conversation (no answer, busy, failed, empty transcript): retry per campaign policy. */
  async handleUnconnected(tx: PoolClient, p: { queueItemId: string; leadId: string; callSessionId: string; reason: string; now: Date }): Promise<void> {
    const item = await this.queue.getById(tx, p.queueItemId, true);
    if (!item) return;
    const { rows } = await tx.query<{ policy_json: unknown }>(
      `SELECT b.policy_json FROM call_batches b WHERE b.id = $1`,
      [item.batchId],
    );
    const policy = parsePolicy(rows[0]?.policy_json);
    const retryAt = nextAttemptAt(policy, item.attempts, p.now);
    if (retryAt) await this.queue.setState(tx, item.id, 'pending', { nextAttemptAt: retryAt, lastOutcome: p.reason });
    else await this.queue.setState(tx, item.id, 'exhausted', { lastOutcome: p.reason });
    await audit(tx, {
      leadId: p.leadId,
      callSessionId: p.callSessionId,
      type: retryAt ? 'call.retry_scheduled' : 'call.attempts_exhausted',
      payload: { reason: p.reason, retry_at: retryAt?.toISOString() ?? null, attempts: item.attempts },
    });
  }

  async sendToManualReview(tx: PoolClient, p: { queueItemId: string; leadId: string; callSessionId: string; reason: string }): Promise<void> {
    await this.queue.setState(tx, p.queueItemId, 'manual_review', { lastOutcome: 'analysis_failed' });
    await audit(tx, { leadId: p.leadId, callSessionId: p.callSessionId, type: 'analysis.failed_manual_review', payload: { reason: p.reason } });
  }
}
