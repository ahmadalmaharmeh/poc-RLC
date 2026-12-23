import type { Pool } from '../../../db/pool.js';
import { audit } from '../../../db/audit.js';
import type { Logger } from '../../../shared/logger.js';
import type { CallFinalizer } from '../../calls/call-finalizer.js';
import type { CallSessionRepository } from '../../calls/call-session.repository.js';
import type { LeadRepository } from '../../leads/lead.repository.js';
import type { CallDispatcher } from '../../scheduler/call-dispatcher.js';
import { isWithinCallingWindow, nextWindowOpening, parsePolicy } from '../../scheduler/campaign-policy.js';
import type { QueueRepository } from '../../scheduler/queue.repository.js';
import type { CallStatusService } from '../../telephony/call-status.service.js';
import type { LeadCallActivities, Placement, Plan, QueueOutcome } from './shared.js';

export interface ActivityDeps {
  pool: Pool;
  queue: QueueRepository;
  leads: LeadRepository;
  sessions: CallSessionRepository;
  dispatcher: CallDispatcher;
  statusService: CallStatusService;
  finalizer: CallFinalizer;
  logger: Logger;
  graceSeconds: number;
  now?: () => Date;
}

/** Ringing (30 s) + finalize grace + slack, on top of the campaign's max call length. */
const AWAIT_SLACK_SECONDS = 180;
const DONE = new Set(['completed', 'exhausted', 'cancelled', 'manual_review', 'awaiting_analysis']);

/**
 * The workflow's only way to touch the world. Each activity is idempotent so Temporal can retry it safely:
 * reads are pure, `dial` is guarded by the queue-item claim, closing/resolving re-check state before writing.
 */
export function createActivities(d: ActivityDeps): LeadCallActivities {
  const now = d.now ?? (() => new Date());

  return {
    async planAttempt({ queueItemId, manual }): Promise<Plan> {
      const item = await d.queue.getById(d.pool, queueItemId);
      if (!item) return { action: 'stop', status: 'skipped', reason: 'queue_item_missing' };
      const { rows } = await d.pool.query<{ status: string; policy_json: unknown; next_attempt_at_utc: Date }>(
        `SELECT b.status, b.policy_json, q.next_attempt_at_utc FROM call_queue_items q JOIN call_batches b ON b.id = q.batch_id WHERE q.id = $1`,
        [queueItemId],
      );
      const batch = rows[0]!;
      const policy = parsePolicy(batch.policy_json);
      const awaitTimeoutSeconds = policy.maxCallSeconds + d.graceSeconds + AWAIT_SLACK_SECONDS;

      if (item.status === 'calling' || item.status === 'claimed') {
        const sessionId = await d.queue.latestSessionId(d.pool, queueItemId);
        if (item.status === 'calling' && sessionId) return { action: 'await', callSessionId: sessionId, awaitTimeoutSeconds };
        return { action: 'wait', until: new Date(now().getTime() + 30_000).toISOString(), reason: 'campaign_concurrency_limit' };
      }
      if (DONE.has(item.status)) return { action: 'stop', status: item.status, reason: 'already_settled' };

      const lead = await d.leads.getById(d.pool, item.leadId);
      if (!lead || lead.doNotCall) {
        const reason = lead ? 'do_not_call' : 'lead_missing';
        await d.queue.setState(d.pool, item.id, 'cancelled', { lastOutcome: reason });
        return { action: 'stop', status: 'cancelled', reason };
      }
      if (batch.status !== 'active') {
        if (manual || batch.status !== 'paused') return { action: 'stop', status: 'not_placed', reason: `campaign_${batch.status}` };
        return { action: 'wait', until: new Date(now().getTime() + 5 * 60_000).toISOString(), reason: 'campaign_paused' };
      }
      const t = now();
      if (!manual && batch.next_attempt_at_utc.getTime() > t.getTime()) {
        return { action: 'wait', until: batch.next_attempt_at_utc.toISOString(), reason: 'not_due_yet' };
      }
      if (!isWithinCallingWindow(t, lead.timezone, policy.callingWindow)) {
        return { action: 'wait', until: nextWindowOpening(t, lead.timezone, policy.callingWindow).toISOString(), reason: 'outside_calling_window' };
      }
      return { action: 'dial', awaitTimeoutSeconds };
    },

    async dial({ queueItemId, owner }): Promise<Placement> {
      const claimed = await d.queue.claimById(d.pool, queueItemId, owner, 120);
      if (!claimed) {
        // Activity retry after a crash: the first try already dialled. Report that call instead of placing another.
        const item = await d.queue.getById(d.pool, queueItemId);
        const sessionId = await d.queue.latestSessionId(d.pool, queueItemId);
        if (item?.status === 'calling' && sessionId) return { status: 'placed', callSessionId: sessionId };
        return { status: 'skipped', reason: `queue_item_${item?.status ?? 'missing'}` };
      }
      const r = await d.dispatcher.dispatch(claimed);
      switch (r.status) {
        case 'placed':
          return { status: 'placed', callSessionId: r.callSessionId };
        case 'failed':
          return { status: 'failed', callSessionId: r.callSessionId, reason: r.reason };
        case 'deferred':
          return { status: 'deferred', reason: r.reason };
        case 'cancelled':
          return { status: 'cancelled', reason: r.reason };
      }
    },

    async resolveStuckCall({ callSessionId }): Promise<void> {
      const s = await d.sessions.getById(d.pool, callSessionId);
      if (!s || s.finalizedAt) return;
      if (!['completed', 'no_answer', 'busy', 'failed', 'cancelled'].includes(s.status)) {
        d.logger.warn({ callSessionId, status: s.status }, 'no terminal callback before the workflow deadline: failing the call');
        await d.statusService.apply({ callSessionId, callSid: s.twilioCallSid ?? '', status: 'failed', eventKey: null, reason: 'no_terminal_callback' });
      }
      // Force past the stream grace period: the workflow deadline already includes it.
      await d.finalizer.tryFinalize(callSessionId, new Date(now().getTime() + (d.graceSeconds + 1) * 1000));
    },

    async readOutcome({ queueItemId }): Promise<QueueOutcome> {
      const { rows } = await d.pool.query<{ status: string; attempts: number; last_outcome: string | null; next_attempt_at_utc: Date }>(
        `SELECT status, attempts, last_outcome, next_attempt_at_utc FROM call_queue_items WHERE id = $1`,
        [queueItemId],
      );
      const r = rows[0];
      if (!r) return { status: 'skipped', attempts: 0, lastOutcome: 'queue_item_missing', nextAttemptAt: now().toISOString() };
      return { status: r.status, attempts: r.attempts, lastOutcome: r.last_outcome, nextAttemptAt: r.next_attempt_at_utc.toISOString() };
    },

    async closeItem({ queueItemId, reason }): Promise<void> {
      const item = await d.queue.getById(d.pool, queueItemId);
      if (!item || item.status !== 'pending') return; // never touch an item that is being dialled or already settled
      await d.queue.setState(d.pool, queueItemId, 'cancelled', reason ? { lastOutcome: reason } : {});
      await audit(d.pool, { leadId: item.leadId, callSessionId: null, type: 'workflow.closed', payload: { queue_item_id: queueItemId, reason } });
    },
  };
}
