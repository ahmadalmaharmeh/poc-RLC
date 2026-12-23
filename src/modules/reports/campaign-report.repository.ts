import type { Db } from '../../db/pool.js';
import type { CallFact, LeadFact } from './campaign-report.js';

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Loads the raw facts of one campaign (calls in the range, all of its leads). Two indexed queries. */
export class CampaignReportRepository {
  async load(db: Db, campaignId: string, from: Date, to: Date): Promise<{ calls: CallFact[]; leads: LeadFact[] }> {
    const [calls, leads] = await Promise.all([
      db.query(
        `SELECT s.id, s.lead_id, s.status, s.created_at, s.started_at, s.duration_seconds, s.caller_number, s.collected_information,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('intent', d.intent, 'action', d.action, 'status', d.status, 'buyer', b.name) ORDER BY d.created_at)
                            FROM call_routing_decisions d LEFT JOIN buyers b ON b.id = d.buyer_id WHERE d.call_session_id = s.id), '[]'::jsonb) AS routing,
                (SELECT count(*)::int FROM call_transcripts t WHERE t.call_session_id = s.id AND t.speaker = 'USER') AS customer_turns
           FROM call_sessions s JOIN call_queue_items q ON q.id = s.queue_item_id
          WHERE q.batch_id = $1 AND s.created_at >= $2 AND s.created_at < $3
          ORDER BY s.created_at`,
        [campaignId, from, to],
      ),
      db.query(
        `SELECT q.lead_id, q.status, q.attempts, q.last_outcome, l.first_name, l.full_name, l.phone_e164,
                l.rejection_criteria->>'required_monthly_income' AS required_income, l.reported_data->>'monthly_income' AS reported_income
           FROM call_queue_items q JOIN leads l ON l.id = q.lead_id
          WHERE q.batch_id = $1 ORDER BY l.first_name`,
        [campaignId],
      ),
    ]);
    return {
      calls: calls.rows.map((r) => ({
        id: r.id, leadId: r.lead_id, status: r.status, createdAt: r.created_at, startedAt: r.started_at, durationSeconds: r.duration_seconds,
        callerNumber: r.caller_number, collected: r.collected_information ?? {}, routing: r.routing, customerTurns: r.customer_turns,
      })),
      leads: leads.rows.map((r) => ({
        leadId: r.lead_id, name: r.full_name || r.first_name, phone: r.phone_e164, queueStatus: r.status, attempts: r.attempts,
        queueOutcome: r.last_outcome, requiredIncome: num(r.required_income), reportedIncome: num(r.reported_income),
      })),
    };
  }
}
