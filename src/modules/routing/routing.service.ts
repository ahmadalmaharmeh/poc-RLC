import { audit } from '../../db/audit.js';
import { withTx, type Pool } from '../../db/pool.js';
import type { Lead } from '../../domain/types.js';
import type { Logger } from '../../shared/logger.js';
import type { Metrics } from '../../shared/metrics.js';
import { evaluateRouting, type Intent, type RoutingDecision } from './routing-engine.js';
import type { DecisionStatus, RoutingRepository } from './routing.repository.js';

export interface RouteRequest {
  callSessionId: string;
  lead: Lead;
  intent: Intent;
  /** The customer's request in the model's words (stored for audit; never used for matching). */
  reason: string;
  /** Validated income captured during this call, if any. */
  income: number | null;
  /** The call's campaign: its spoken buyer names apply. */
  campaignId?: string | null;
  now?: Date;
}

const DAY_MS = 86_400_000;

export class RoutingService {
  constructor(
    private readonly pool: Pool,
    private readonly repo: RoutingRepository,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
  ) {}

  /** Evaluate the rules, persist the decision + trace, and (for callbacks) schedule the follow-up. */
  async decide(req: RouteRequest): Promise<{ decisionId: string; decision: RoutingDecision }> {
    const now = req.now ?? new Date();
    const [rules, buyers] = await Promise.all([this.repo.loadRules(this.pool, this.logger), this.repo.loadBuyers(this.pool, req.campaignId ?? null)]);
    const decision = evaluateRouting(rules, buyers, {
      intent: req.intent,
      rejectionCode: req.lead.rejectionCode,
      locale: req.lead.locale,
      income: req.income,
      now,
    });

    const status: DecisionStatus = decision.action === 'transfer' ? 'decided' : decision.action === 'callback' ? 'callback_requested' : 'skipped';
    const decisionId = await withTx(this.pool, async (tx) => {
      const id = await this.repo.insertDecision(tx, {
        callSessionId: req.callSessionId, leadId: req.lead.id, intent: req.intent, reason: req.reason.slice(0, 300),
        ruleId: decision.ruleId, buyerId: decision.buyer?.id ?? null, action: decision.action, status,
        reasons: decision.reasons, trace: decision.trace,
      });
      if (decision.action === 'callback') {
        await tx.query(
          `INSERT INTO follow_up_jobs (lead_id, call_session_id, kind, due_at) VALUES ($1, $2, 'buyer_callback', $3) ON CONFLICT (call_session_id) DO NOTHING`,
          [req.lead.id, req.callSessionId, new Date(now.getTime() + DAY_MS)],
        );
      }
      await audit(tx, {
        leadId: req.lead.id, callSessionId: req.callSessionId, type: 'routing.decided',
        payload: { intent: req.intent, action: decision.action, rule: decision.ruleName, buyer: decision.buyer?.name ?? null },
      });
      return id;
    });

    this.metrics.count('RoutingDecision', 1, { action: decision.action });
    this.logger.info({ decisionId, action: decision.action, rule: decision.ruleName, buyer: decision.buyer?.name, intent: req.intent }, 'routing decided');
    return { decisionId, decision };
  }

  markTransferring(decisionId: string) {
    return this.repo.setStatus(this.pool, decisionId, 'transferring');
  }
  markStatus(decisionId: string, status: DecisionStatus) {
    return this.repo.setStatus(this.pool, decisionId, status);
  }
}
