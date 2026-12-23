import { audit } from '../../db/audit.js';
import { withTx, type Pool } from '../../db/pool.js';
import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../../shared/metrics.js';
import type { CallSessionRepository } from '../calls/call-session.repository.js';
import type { LeadRepository } from '../leads/lead.repository.js';
import type { CallStatusService } from '../telephony/call-status.service.js';
import type { CallerIdResolver } from '../telephony/caller-id/caller-id.resolver.js';
import type { TelephonyProvider } from '../telephony/telephony.js';
import { isWithinCallingWindow, parsePolicy } from './campaign-policy.js';
import type { ClaimedItem, QueueRepository } from './queue.repository.js';
import { errorMessage } from '../../shared/errors.js';

/** What happened to a claimed queue item. Returned so an API caller (manual dial) can report it. */
export type DispatchResult =
  | { status: 'placed'; callSessionId: string; callSid: string }
  | { status: 'failed'; callSessionId: string; reason: string }
  | { status: 'deferred'; reason: 'outside_calling_window' | 'campaign_concurrency_limit'; retryAt: Date }
  | { status: 'cancelled'; reason: 'do_not_call' | 'lead_missing' };

export class CallDispatcher {
  constructor(
    private readonly cfg: Pick<AppConfig, 'PUBLIC_BASE_URL' | 'POST_CALL_ENABLED' | 'RECORDING_ENABLED'>,
    private readonly pool: Pool,
    private readonly queue: QueueRepository,
    private readonly leads: LeadRepository,
    private readonly sessions: CallSessionRepository,
    private readonly telephony: TelephonyProvider,
    private readonly statusService: CallStatusService,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
    private readonly callerIds: Pick<CallerIdResolver, 'resolve'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Item is already leased by this worker (status=claimed). Either dispatches a call or releases the lease. */
  async dispatch(item: ClaimedItem): Promise<DispatchResult> {
    const log = this.logger.child({ queueItemId: item.id, leadId: item.leadId });
    const now = this.now();
    const policy = parsePolicy(item.policyJson);
    const record = policy.recordCalls && (this.cfg.RECORDING_ENABLED || this.cfg.POST_CALL_ENABLED); // campaign opt-in + recording pipeline on
    const lead = await this.leads.getById(this.pool, item.leadId);

    if (!lead || lead.doNotCall) {
      const reason = lead ? 'do_not_call' : 'lead_missing';
      await this.queue.setState(this.pool, item.id, 'cancelled', { lastOutcome: reason });
      return { status: 'cancelled', reason };
    }
    if (!isWithinCallingWindow(now, lead.timezone, policy.callingWindow)) {
      const retryAt = new Date(now.getTime() + 15 * 60_000);
      await this.queue.release(this.pool, item.id, retryAt);
      return { status: 'deferred', reason: 'outside_calling_window', retryAt };
    }
    if ((await this.queue.activeCallsForBatch(this.pool, item.batchId)) >= policy.maxConcurrentCalls) {
      const retryAt = new Date(now.getTime() + 30_000);
      await this.queue.release(this.pool, item.id, retryAt);
      return { status: 'deferred', reason: 'campaign_concurrency_limit', retryAt };
    }

    const callerId = await this.callerIds.resolve(this.pool, item.batchId, lead);

    // Session row exists BEFORE the provider call so every callback can be correlated.
    const callSessionId = await withTx(this.pool, async (tx) => {
      const attempt = await this.queue.markCalling(tx, item.id);
      const id = await this.sessions.create(tx, { queueItemId: item.id, leadId: lead.id, attemptNumber: attempt, recordingEnabled: record, callerNumber: callerId.from });
      await audit(tx, { leadId: lead.id, callSessionId: id, type: 'call.dispatching', payload: { attempt, callerId: { from: callerId.from, source: callerId.source } } });
      return id;
    });

    const base = this.cfg.PUBLIC_BASE_URL.replace(/\/$/, '');
    const q = `?callSessionId=${callSessionId}`;
    try {
      const sid = await this.telephony.placeCall({
        to: lead.phoneE164,
        from: callerId.from,
        voiceUrl: `${base}/twilio/voice${q}`,
        statusCallbackUrl: `${base}/twilio/status${q}`,
        recordingCallbackUrl: `${base}/twilio/recording${q}`,
        record,
        timeoutSeconds: 30,
      });
      await this.sessions.attachCallSid(this.pool, callSessionId, sid);
      this.metrics.count('CallPlaced');
      log.info({ callSessionId, sid, callerIdSource: callerId.source }, 'call placed');
      return { status: 'placed', callSessionId, callSid: sid };
    } catch (err) {
      log.error({ err, callSessionId }, 'twilio call creation failed');
      this.metrics.count('CallPlaceFailed');
      // Routed through the normal path: session -> failed -> finalizer -> retry policy.
      await this.statusService.apply({ callSessionId, callSid: '', status: 'failed', eventKey: null, reason: 'provider_error' });
      return { status: 'failed', callSessionId, reason: errorMessage(err) };
    }
  }
}
