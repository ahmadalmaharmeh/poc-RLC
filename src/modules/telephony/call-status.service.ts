import { audit, claimWebhookEvent } from '../../db/audit.js';
import { withTx, type Pool } from '../../db/pool.js';
import type { CallStatus } from '../../domain/types.js';
import type { Logger } from '../../shared/logger.js';
import type { CallFinalizer } from '../calls/call-finalizer.js';
import type { CallSessionRepository } from '../calls/call-session.repository.js';

export interface StatusUpdate {
  callSessionId: string;
  callSid: string;
  status: CallStatus;
  /** Provider event identity for de-duplication, or null to skip dedup (internal updates). */
  eventKey: string | null;
  durationSeconds?: number | null;
  reason?: string | null;
  at?: Date;
}

/** Single entry point for call-status transitions (Twilio callbacks and internal failures alike). */
export class CallStatusService {
  constructor(
    private readonly pool: Pool,
    private readonly sessions: CallSessionRepository,
    private readonly finalizer: CallFinalizer,
    private readonly logger: Logger,
  ) {}

  async apply(u: StatusUpdate): Promise<'applied' | 'duplicate' | 'stale' | 'unknown_session'> {
    const result = await withTx(this.pool, async (tx) => {
      if (u.eventKey && !(await claimWebhookEvent(tx, 'twilio.status', u.eventKey))) return 'duplicate' as const;
      const session = await this.sessions.getById(tx, u.callSessionId, true);
      if (!session) return 'unknown_session' as const;
      if (!session.twilioCallSid && u.callSid) await this.sessions.attachCallSid(tx, session.id, u.callSid); // callback beat the dispatcher
      const applied = await this.sessions.applyStatus(tx, session, u.status, {
        at: u.at ?? new Date(),
        durationSeconds: u.durationSeconds,
        reason: u.reason,
      });
      if (applied) await audit(tx, { leadId: session.leadId, callSessionId: session.id, type: 'call.status', payload: { from: session.status, to: u.status } });
      return applied ? ('applied' as const) : ('stale' as const);
    });
    if (result === 'applied') await this.finalizer.tryFinalize(u.callSessionId);
    this.logger.debug({ callSessionId: u.callSessionId, status: u.status, result }, 'call status');
    return result;
  }
}
