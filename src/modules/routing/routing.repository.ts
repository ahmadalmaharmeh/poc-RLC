import type { Db } from '../../db/pool.js';
import type { Logger } from '../../shared/logger.js';
import { conditionsSchema, type Buyer, type Rule, type RouteAction, type TraceEntry } from './routing-engine.js';

export type DecisionStatus = 'decided' | 'transferring' | 'connected' | 'buyer_no_answer' | 'failed' | 'callback_requested' | 'skipped' | 'superseded';

export class RoutingRepository {
  async loadRules(db: Db, logger?: Logger): Promise<Rule[]> {
    const { rows } = await db.query<{ id: string; name: string; priority: number; conditions: unknown; action: Rule['action']; buyer_id: string | null; fallback_action: Rule['fallbackAction'] }>(
      `SELECT id, name, priority, conditions, action, buyer_id, fallback_action FROM routing_rules WHERE active ORDER BY priority, name`,
    );
    const rules: Rule[] = [];
    for (const r of rows) {
      const parsed = conditionsSchema.safeParse(r.conditions);
      if (!parsed.success) {
        logger?.error({ rule: r.name, issues: parsed.error.issues }, 'routing rule has invalid conditions; rule skipped');
        continue; // a broken rule must never match "everything"
      }
      rules.push({ id: r.id, name: r.name, priority: r.priority, conditions: parsed.data, action: r.action, buyerId: r.buyer_id, fallbackAction: r.fallback_action });
    }
    return rules;
  }

  /** campaignId: use the campaign's spoken buyer names (campaign_buyer_names) where it set one. */
  async loadBuyers(db: Db, campaignId: string | null = null): Promise<Map<string, Buyer>> {
    const { rows } = await db.query<{
      id: string; name: string; display_name: string; phone_e164: string | null; timezone: string;
      hours_start: number; hours_end: number; max_concurrent_transfers: number; active: boolean; in_flight: string;
    }>(
      `SELECT b.id, b.name, COALESCE(n.display_name, b.display_name) AS display_name, b.phone_e164, b.timezone,
              b.hours_start, b.hours_end, b.max_concurrent_transfers, b.active,
              (SELECT count(*) FROM call_routing_decisions d
                WHERE d.buyer_id = b.id AND d.status = 'transferring' AND d.updated_at > now() - interval '10 minutes') AS in_flight
         FROM buyers b
         LEFT JOIN campaign_buyer_names n ON n.buyer_id = b.id AND n.campaign_id = $1`,
      [campaignId],
    );
    return new Map(
      rows.map((r) => [
        r.id,
        { id: r.id, name: r.name, displayName: r.display_name, phoneE164: r.phone_e164, timezone: r.timezone, hoursStart: r.hours_start,
          hoursEnd: r.hours_end, maxConcurrentTransfers: r.max_concurrent_transfers, active: r.active, activeTransfers: Number(r.in_flight) },
      ]),
    );
  }

  async insertDecision(
    db: Db,
    d: { callSessionId: string; leadId: string; intent: string; reason: string | null; ruleId: string | null; buyerId: string | null; action: RouteAction; status: DecisionStatus; reasons: string[]; trace: TraceEntry[] },
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO call_routing_decisions (call_session_id, lead_id, intent, reason, rule_id, buyer_id, action, status, reasons, trace)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [d.callSessionId, d.leadId, d.intent, d.reason, d.ruleId, d.buyerId, d.action, d.status, JSON.stringify(d.reasons), JSON.stringify(d.trace)],
    );
    return rows[0]!.id;
  }

  async setStatus(db: Db, id: string, status: DecisionStatus): Promise<void> {
    await db.query(`UPDATE call_routing_decisions SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
  }

  async getBuyerPhone(db: Db, buyerId: string): Promise<string | null> {
    const { rows } = await db.query<{ phone_e164: string | null }>('SELECT phone_e164 FROM buyers WHERE id = $1', [buyerId]);
    return rows[0]?.phone_e164 ?? null;
  }
}
