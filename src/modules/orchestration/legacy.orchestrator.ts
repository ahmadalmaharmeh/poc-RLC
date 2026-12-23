import type { Pool } from '../../db/pool.js';
import type { CallDispatcher } from '../scheduler/call-dispatcher.js';
import type { QueueRepository } from '../scheduler/queue.repository.js';
import type { CallNowOutcome, CallOrchestrator } from './orchestrator.js';

/** DB-polling scheduler (worker leases due items with FOR UPDATE SKIP LOCKED). Kept for comparison / fallback. */
export class LegacyOrchestrator implements CallOrchestrator {
  readonly kind = 'legacy' as const;

  constructor(
    private readonly pool: Pool,
    private readonly queue: QueueRepository,
    private readonly dispatcher: CallDispatcher,
  ) {}

  async callNow(p: { campaignId: string; leadId: string }): Promise<CallNowOutcome> {
    const item = await this.queue.claimForManualDial(this.pool, p.campaignId, p.leadId, 'ops-api', 120);
    if (!item) return { status: 'busy', reason: 'call_in_progress', queueItemId: null, workflowId: null };
    const r = await this.dispatcher.dispatch(item);
    if (r.status === 'placed') return { status: 'placed', callSessionId: r.callSessionId, twilioCallSid: r.callSid, queueItemId: item.id, workflowId: null };
    if (r.status === 'deferred') await this.queue.setState(this.pool, item.id, 'cancelled', { lastOutcome: `manual_dial_${r.reason}` });
    return { status: 'not_placed', reason: r.reason, queueItemId: item.id };
  }

  async schedule(queueItemIds: string[]) {
    return { started: queueItemIds.length, alreadyRunning: 0 }; // the worker polls pending items by itself
  }

  async stop(queueItemId: string, reason: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE call_queue_items SET status = 'cancelled', last_outcome = $2, updated_at = now() WHERE id = $1 AND status = 'pending'`,
      [queueItemId, reason],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async describe() {
    return null;
  }
  async callFinalized() {}
  async close() {}
}
