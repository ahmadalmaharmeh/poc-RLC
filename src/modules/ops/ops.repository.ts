import type { Db } from '../../db/pool.js';
import { conditionsSchema, type Conditions } from '../routing/routing-engine.js';

/**
 * Read/write access behind the /v1 ops API. All SQL for operator-facing resources lives here;
 * the routes only validate, call this, and shape responses. Rows are mapped to camelCase DTOs with ISO timestamps.
 */

const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
type R = Record<string, any>;

/** Builds `SET a = $2, b = $3` from a camelCase patch, using an explicit allow-list of columns. */
function setClause(patch: Record<string, unknown>, columns: Record<string, string>, json: Set<string> = new Set()) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(columns)) {
    if (patch[key] === undefined) continue;
    values.push(json.has(key) ? JSON.stringify(patch[key]) : patch[key]);
    sets.push(`${col} = $${values.length + 1}`);
  }
  return { sets, values };
}

// ---------------------------------------------------------------------------------------------------------------- mappers
export const toCampaign = (r: R) => ({
  id: r.id as string, name: r.name as string, createdBy: r.created_by as string, agentProfileVersionId: r.agent_profile_version_id as string,
  status: r.status as 'active' | 'paused' | 'completed' | 'cancelled', policy: r.policy_json as Record<string, unknown>, createdAt: iso(r.created_at)!,
  agentProfile: {
    id: r.agent_profile_version_id as string, profileId: r.agent_profile_id as string, name: r.agent_name as string,
    gender: r.agent_gender as 'male' | 'female', voiceId: r.agent_voice_id as string,
    version: r.agent_version as number, latestVersion: r.agent_latest_version as number,
  },
  instructions: (r.instructions ?? null) as string | null,
  buyers: r.buyer_names as { id: string; name: string; defaultDisplayName: string; displayName: string; custom: boolean; active: boolean }[],
  knowledge: {
    scope: r.knowledge_scope as 'all' | 'selected',
    articles: r.knowledge_articles as { id: string; topic: string; title: string; version: number; approved: boolean }[],
  },
  callerId: {
    mode: r.caller_id_mode as 'fixed' | 'local_presence',
    phoneNumber: r.caller_number_id
      ? { id: r.caller_number_id as string, e164: r.caller_e164 as string, label: r.caller_label as string, active: r.caller_active as boolean }
      : null,
  },
  queue: r.queue_stats ? (r.queue_stats as Record<string, number>) : undefined,
});
export const toLead = (r: R) => ({
  id: r.id as string, firstName: r.first_name as string, fullName: r.full_name as string, phoneE164: r.phone_e164 as string,
  locale: r.locale as string, timezone: r.timezone as string,
  region: (r.region ?? null) as string | null, country: (r.country ?? null) as string | null, rejectionCode: r.rejection_code as string, rejectionReason: r.rejection_reason as string,
  rejectionCriteria: r.rejection_criteria as Record<string, unknown>, reportedData: r.reported_data as Record<string, unknown>,
  status: r.status as string, doNotCall: r.do_not_call as boolean, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
});
export const toQueueItem = (r: R) => ({
  id: r.id as string, campaignId: r.batch_id as string, leadId: r.lead_id as string, status: r.status as string, attempts: r.attempts as number,
  nextAttemptAt: iso(r.next_attempt_at_utc)!, lastOutcome: (r.last_outcome ?? null) as string | null, updatedAt: iso(r.updated_at)!,
});
export const toCallSummary = (r: R) => ({
  id: r.id as string, leadId: r.lead_id as string, leadName: (r.lead_name ?? null) as string | null, queueItemId: r.queue_item_id as string,
  attemptNumber: r.attempt_number as number, status: r.status as string, twilioCallSid: (r.twilio_call_sid ?? null) as string | null,
  startedAt: iso(r.started_at), endedAt: iso(r.ended_at), durationSeconds: (r.duration_seconds ?? null) as number | null,
  terminationReason: (r.termination_reason ?? null) as string | null, transcriptStatus: r.transcript_status as string,
  finalized: r.finalized_at != null, outcome: (r.last_outcome ?? null) as string | null,
  collectedInformation: r.collected_information as Record<string, unknown>,
  recordingStatus: (r.recording_status ?? null) as 'pending' | 'stored' | 'failed' | null,
  insights: r.insights_status
    ? {
        status: r.insights_status as 'pending' | 'processing' | 'completed' | 'skipped' | 'failed',
        headline: (r.insights_headline ?? null) as string | null,
        sentiment: (r.insights_sentiment ?? null) as 'positive' | 'neutral' | 'negative' | 'mixed' | null,
        agentScore: r.insights_score == null ? null : Number(r.insights_score),
      }
    : null,
  createdAt: iso(r.created_at)!,
});
export const toBuyerRow = (r: R) => ({
  id: r.id as string, name: r.name as string, displayName: r.display_name as string, phoneE164: (r.phone_e164 ?? null) as string | null,
  timezone: r.timezone as string, hoursStart: r.hours_start as number, hoursEnd: r.hours_end as number,
  maxConcurrentTransfers: r.max_concurrent_transfers as number, active: r.active as boolean, createdAt: iso(r.created_at)!,
});
export const toRule = (r: R) => ({
  id: r.id as string, name: r.name as string, priority: r.priority as number, conditions: r.conditions as Conditions,
  action: r.action as 'transfer' | 'callback' | 'handled_by_ai', buyerId: (r.buyer_id ?? null) as string | null,
  buyerName: (r.buyer_name ?? null) as string | null, fallbackAction: r.fallback_action as 'callback' | 'handled_by_ai',
  active: r.active as boolean, conditionsValid: conditionsSchema.safeParse(r.conditions).success, createdAt: iso(r.created_at)!,
});
export const toArticle = (r: R) => ({
  id: r.id as string, topic: r.topic as string, title: r.title as string, keywords: r.keywords as string[], answer: r.answer as string,
  approved: r.approved as boolean, version: r.version as number, campaignId: (r.campaign_id ?? null) as string | null, createdAt: iso(r.created_at)!,
});

// ---------------------------------------------------------------------------------------------------------------- repository
export class OpsRepository {
  // ---- campaigns
  private readonly campaignSelect = `
    SELECT b.*,
           (SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*)::int AS n FROM call_queue_items WHERE batch_id = b.id GROUP BY status) s) AS queue_stats,
           a.name AS agent_name, a.version AS agent_version, a.profile_id AS agent_profile_id, a.gender AS agent_gender, a.voice_id AS agent_voice_id,
           (SELECT max(version) FROM agent_profile_versions WHERE profile_id = a.profile_id) AS agent_latest_version,
           pn.e164 AS caller_e164, pn.label AS caller_label, pn.active AS caller_active,
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', k.id, 'topic', k.topic, 'title', k.title, 'version', k.version, 'approved', k.approved)
                                      ORDER BY k.topic, k.version DESC), '[]'::jsonb)
              FROM campaign_knowledge_articles ck JOIN knowledge_articles k ON k.id = ck.article_id WHERE ck.campaign_id = b.id) AS knowledge_articles
      , (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                  'id', bu.id, 'name', bu.name, 'defaultDisplayName', bu.display_name,
                  'displayName', COALESCE(n.display_name, bu.display_name), 'custom', n.display_name IS NOT NULL, 'active', bu.active)
                ORDER BY bu.name), '[]'::jsonb)
           FROM buyers bu LEFT JOIN campaign_buyer_names n ON n.buyer_id = bu.id AND n.campaign_id = b.id
          WHERE bu.active OR n.display_name IS NOT NULL) AS buyer_names
      FROM call_batches b
      JOIN agent_profile_versions a ON a.id = b.agent_profile_version_id
      LEFT JOIN phone_numbers pn ON pn.id = b.caller_number_id`;
  async listCampaigns(db: Db) {
    const { rows } = await db.query(`${this.campaignSelect} ORDER BY b.created_at DESC`);
    return rows.map(toCampaign);
  }
  async getCampaign(db: Db, id: string) {
    const { rows } = await db.query(`${this.campaignSelect} WHERE b.id = $1`, [id]);
    return rows[0] ? toCampaign(rows[0]) : null;
  }
  async createCampaign(db: Db, p: {
    name: string; createdBy: string; agentProfileVersionId: string; instructions?: string | null; policy: unknown;
    knowledgeScope?: 'all' | 'selected'; callerIdMode?: 'fixed' | 'local_presence'; callerNumberId?: string | null;
  }) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO call_batches (name, created_by, agent_profile_version_id, instructions, policy_json, knowledge_scope, caller_id_mode, caller_number_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [p.name, p.createdBy, p.agentProfileVersionId, p.instructions ?? null, JSON.stringify(p.policy), p.knowledgeScope ?? 'all', p.callerIdMode ?? 'fixed', p.callerNumberId ?? null],
    );
    return rows[0]!.id;
  }
  async updateCampaign(db: Db, id: string, patch: {
    status?: string; name?: string; policy?: unknown; agentProfileVersionId?: string; instructions?: string | null;
    knowledgeScope?: 'all' | 'selected'; callerIdMode?: 'fixed' | 'local_presence'; callerNumberId?: string | null;
  }) {
    const { sets, values } = setClause(
      patch,
      { status: 'status', name: 'name', policy: 'policy_json', agentProfileVersionId: 'agent_profile_version_id', instructions: 'instructions',
        knowledgeScope: 'knowledge_scope', callerIdMode: 'caller_id_mode', callerNumberId: 'caller_number_id' },
      new Set(['policy']),
    );
    if (sets.length) await db.query(`UPDATE call_batches SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
  }
  /**
   * Replaces the campaign's spoken buyer names. A name equal to the buyer's default is not stored,
   * so the campaign keeps following the default if it changes later.
   */
  async setBuyerNames(db: Db, campaignId: string, names: { buyerId: string; displayName: string }[]) {
    await db.query(`DELETE FROM campaign_buyer_names WHERE campaign_id = $1`, [campaignId]);
    if (!names.length) return;
    await db.query(
      `INSERT INTO campaign_buyer_names (campaign_id, buyer_id, display_name)
       SELECT $1, x.buyer_id, btrim(x.display_name)
         FROM unnest($2::uuid[], $3::text[]) AS x(buyer_id, display_name)
         JOIN buyers bu ON bu.id = x.buyer_id
        WHERE btrim(x.display_name) <> '' AND btrim(x.display_name) <> bu.display_name
       ON CONFLICT (campaign_id, buyer_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
      [campaignId, names.map((n) => n.buyerId), names.map((n) => n.displayName)],
    );
  }
  /** Replaces the campaign's pinned knowledge articles. */
  async setCampaignArticles(db: Db, campaignId: string, articleIds: string[]) {
    await db.query(`DELETE FROM campaign_knowledge_articles WHERE campaign_id = $1`, [campaignId]);
    if (articleIds.length) {
      await db.query(
        `INSERT INTO campaign_knowledge_articles (campaign_id, article_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
        [campaignId, articleIds],
      );
    }
  }
  /** Ids from the list that do not exist (for 422s that name the culprit). */
  async missingIds(db: Db, table: 'knowledge_articles' | 'leads' | 'buyers', ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[])`, [ids]);
    const found = new Set(rows.map((r) => r.id));
    return ids.filter((i) => !found.has(i));
  }
  async doNotCallLeads(db: Db, ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM leads WHERE id = ANY($1::uuid[]) AND do_not_call`, [ids]);
    return rows.map((r) => r.id);
  }

  // ---- leads
  async listLeads(db: Db, f: { phone?: string; q?: string; limit: number }) {
    const { rows } = await db.query(
      `SELECT * FROM leads
        WHERE ($1::text IS NULL OR phone_e164 = $1)
          AND ($2::text IS NULL OR first_name ILIKE '%' || $2 || '%' OR full_name ILIKE '%' || $2 || '%' OR phone_e164 LIKE '%' || $2 || '%')
        ORDER BY created_at DESC LIMIT $3`,
      [f.phone ?? null, f.q ?? null, f.limit],
    );
    return rows.map(toLead);
  }
  async getLead(db: Db, id: string) {
    const { rows } = await db.query(`SELECT * FROM leads WHERE id = $1`, [id]);
    return rows[0] ? toLead(rows[0]) : null;
  }
  async createLead(db: Db, p: {
    firstName: string; fullName?: string; phoneE164: string; locale: string; timezone: string; region?: string | null; country?: string | null; rejectionCode: string;
    rejectionReason: string; rejectionCriteria: Record<string, unknown>; reportedData: Record<string, unknown>;
  }) {
    const { rows } = await db.query(
      `INSERT INTO leads (first_name, full_name, phone_e164, locale, timezone, region, country, rejection_code, rejection_reason, rejection_criteria, reported_data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [p.firstName, p.fullName ?? p.firstName, p.phoneE164, p.locale, p.timezone, p.region ?? null, p.country ?? null, p.rejectionCode, p.rejectionReason,
        JSON.stringify(p.rejectionCriteria), JSON.stringify(p.reportedData)],
    );
    return toLead(rows[0]!);
  }
  async updateLead(db: Db, id: string, patch: Record<string, unknown>) {
    const { sets, values } = setClause(
      patch,
      { firstName: 'first_name', fullName: 'full_name', phoneE164: 'phone_e164', locale: 'locale', timezone: 'timezone', region: 'region', country: 'country',
        rejectionReason: 'rejection_reason', rejectionCriteria: 'rejection_criteria', reportedData: 'reported_data', status: 'status', doNotCall: 'do_not_call' },
      new Set(['rejectionCriteria', 'reportedData']),
    );
    if (sets.length) await db.query(`UPDATE leads SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [id, ...values]);
    return this.getLead(db, id);
  }

  // ---- queue
  async listQueueItems(db: Db, f: { campaignId?: string; leadId?: string; status?: string; limit: number }) {
    const { rows } = await db.query(
      `SELECT * FROM call_queue_items
        WHERE ($1::uuid IS NULL OR batch_id = $1) AND ($2::uuid IS NULL OR lead_id = $2) AND ($3::text IS NULL OR status = $3)
        ORDER BY updated_at DESC LIMIT $4`,
      [f.campaignId ?? null, f.leadId ?? null, f.status ?? null, f.limit],
    );
    return rows.map(toQueueItem);
  }
  async getQueueItem(db: Db, id: string) {
    const { rows } = await db.query(`SELECT * FROM call_queue_items WHERE id = $1`, [id]);
    return rows[0] ? toQueueItem(rows[0]) : null;
  }
  /** Adds leads to a campaign for the worker to dial. Items currently being dialled are left untouched. */
  async enqueue(db: Db, campaignId: string, leadIds: string[], dueAt: Date) {
    const { rows } = await db.query(
      `INSERT INTO call_queue_items (batch_id, lead_id, next_attempt_at_utc)
       SELECT $1, unnest($2::uuid[]), $3
       ON CONFLICT (batch_id, lead_id) DO UPDATE
          SET status = 'pending', next_attempt_at_utc = EXCLUDED.next_attempt_at_utc, locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE call_queue_items.status NOT IN ('claimed', 'calling')
       RETURNING *`,
      [campaignId, leadIds, dueAt],
    );
    return rows.map(toQueueItem);
  }
  async requeue(db: Db, id: string, p: { dueAt: Date; resetAttempts: boolean }) {
    const { rows } = await db.query(
      `UPDATE call_queue_items
          SET status = 'pending', next_attempt_at_utc = $2, attempts = CASE WHEN $3 THEN 0 ELSE attempts END,
              last_outcome = NULL, locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND status NOT IN ('claimed', 'calling') RETURNING *`,
      [id, p.dueAt, p.resetAttempts],
    );
    return rows[0] ? toQueueItem(rows[0]) : null;
  }

  // ---- calls
  private readonly callSelect = `
    SELECT s.*, q.last_outcome, l.first_name AS lead_name,
           rec.status AS recording_status,
           ins.status AS insights_status, ins.headline AS insights_headline, ins.sentiment AS insights_sentiment, ins.overall_score AS insights_score
      FROM call_sessions s JOIN call_queue_items q ON q.id = s.queue_item_id JOIN leads l ON l.id = s.lead_id
      LEFT JOIN LATERAL (
        SELECT r.status FROM call_recordings r WHERE r.call_session_id = s.id ORDER BY (r.status = 'stored') DESC, r.created_at DESC LIMIT 1
      ) rec ON true
      LEFT JOIN call_insights ins ON ins.call_session_id = s.id`;
  async listCalls(db: Db, f: { leadId?: string; campaignId?: string; status?: string; limit: number }) {
    const { rows } = await db.query(
      `${this.callSelect} WHERE ($1::uuid IS NULL OR s.lead_id = $1) AND ($2::text IS NULL OR s.status = $2) AND ($4::uuid IS NULL OR q.batch_id = $4)
        ORDER BY s.created_at DESC LIMIT $3`,
      [f.leadId ?? null, f.status ?? null, f.limit, f.campaignId ?? null],
    );
    return rows.map(toCallSummary);
  }
  async getCall(db: Db, id: string) {
    const { rows } = await db.query(`${this.callSelect} WHERE s.id = $1`, [id]);
    return rows[0] ? toCallSummary(rows[0]) : null;
  }
  async transcript(db: Db, callSessionId: string) {
    const { rows } = await db.query(
      `SELECT sequence_number, speaker, message, generation_stage, occurred_at_utc FROM call_transcripts WHERE call_session_id = $1 ORDER BY sequence_number`,
      [callSessionId],
    );
    return rows.map((r) => ({
      sequence: r.sequence_number as number, speaker: (r.speaker === 'USER' ? 'customer' : 'assistant') as 'customer' | 'assistant',
      text: r.message as string, stage: r.generation_stage as string, at: iso(r.occurred_at_utc)!,
    }));
  }
  async routingDecisions(db: Db, callSessionId: string) {
    const { rows } = await db.query(
      `SELECT d.*, b.name AS buyer_name, r.name AS rule_name FROM call_routing_decisions d
         LEFT JOIN buyers b ON b.id = d.buyer_id LEFT JOIN routing_rules r ON r.id = d.rule_id
        WHERE d.call_session_id = $1 ORDER BY d.created_at`,
      [callSessionId],
    );
    return rows.map((r) => ({
      id: r.id as string, intent: r.intent as string, customerRequest: (r.reason ?? null) as string | null, action: r.action as string,
      status: r.status as string, rule: (r.rule_name ?? null) as string | null, buyer: (r.buyer_name ?? null) as string | null,
      reasons: r.reasons as string[], trace: r.trace as { rule: string; priority: number; matched: boolean; detail: string }[],
      createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
    }));
  }
  async followUps(db: Db, callSessionId: string) {
    const { rows } = await db.query(`SELECT * FROM follow_up_jobs WHERE call_session_id = $1`, [callSessionId]);
    return rows.map((r) => ({ id: r.id as string, kind: r.kind as string, dueAt: iso(r.due_at)!, status: r.status as string }));
  }
  async auditEvents(db: Db, callSessionId: string) {
    const { rows } = await db.query(`SELECT event_type, payload, created_at FROM audit_events WHERE call_session_id = $1 ORDER BY id`, [callSessionId]);
    return rows.map((r) => ({ type: r.event_type as string, payload: r.payload as Record<string, unknown>, at: iso(r.created_at)! }));
  }

  // ---- buyers
  async listBuyers(db: Db) {
    const { rows } = await db.query(`SELECT * FROM buyers ORDER BY name`);
    return rows.map(toBuyerRow);
  }
  async getBuyer(db: Db, id: string) {
    const { rows } = await db.query(`SELECT * FROM buyers WHERE id = $1`, [id]);
    return rows[0] ? toBuyerRow(rows[0]) : null;
  }
  async createBuyer(db: Db, p: Record<string, unknown>) {
    const { rows } = await db.query(
      `INSERT INTO buyers (name, display_name, phone_e164, timezone, hours_start, hours_end, max_concurrent_transfers, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [p.name, p.displayName, p.phoneE164 ?? null, p.timezone, p.hoursStart, p.hoursEnd, p.maxConcurrentTransfers, p.active],
    );
    return toBuyerRow(rows[0]!);
  }
  async updateBuyer(db: Db, id: string, patch: Record<string, unknown>) {
    const { sets, values } = setClause(patch, {
      displayName: 'display_name', phoneE164: 'phone_e164', timezone: 'timezone', hoursStart: 'hours_start', hoursEnd: 'hours_end',
      maxConcurrentTransfers: 'max_concurrent_transfers', active: 'active',
    });
    if (sets.length) await db.query(`UPDATE buyers SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
    return this.getBuyer(db, id);
  }

  // ---- routing rules
  private readonly ruleSelect = `SELECT r.*, b.name AS buyer_name FROM routing_rules r LEFT JOIN buyers b ON b.id = r.buyer_id`;
  async listRules(db: Db) {
    const { rows } = await db.query(`${this.ruleSelect} ORDER BY r.priority, r.name`);
    return rows.map(toRule);
  }
  async getRule(db: Db, id: string) {
    const { rows } = await db.query(`${this.ruleSelect} WHERE r.id = $1`, [id]);
    return rows[0] ? toRule(rows[0]) : null;
  }
  async createRule(db: Db, p: { name: string; priority: number; conditions: Conditions; action: string; buyerId?: string | null; fallbackAction: string; active: boolean }) {
    const { rows } = await db.query(
      `INSERT INTO routing_rules (name, priority, conditions, action, buyer_id, fallback_action, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [p.name, p.priority, JSON.stringify(p.conditions), p.action, p.buyerId ?? null, p.fallbackAction, p.active],
    );
    return (await this.getRule(db, rows[0]!.id))!;
  }
  async updateRule(db: Db, id: string, patch: Record<string, unknown>) {
    const { sets, values } = setClause(
      patch,
      { name: 'name', priority: 'priority', conditions: 'conditions', action: 'action', buyerId: 'buyer_id', fallbackAction: 'fallback_action', active: 'active' },
      new Set(['conditions']),
    );
    if (sets.length) await db.query(`UPDATE routing_rules SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
    return this.getRule(db, id);
  }

  // ---- knowledge
  /** Library articles (default), or the private articles of one campaign. */
  async listArticles(db: Db, f: { topic?: string; includeHistory: boolean; campaignId?: string }) {
    const where = `($1::text IS NULL OR topic = $1) AND campaign_id IS NOT DISTINCT FROM $2::uuid`;
    const { rows } = await db.query(
      f.includeHistory
        ? `SELECT * FROM knowledge_articles WHERE ${where} ORDER BY topic, version DESC`
        : `SELECT DISTINCT ON (topic) * FROM knowledge_articles WHERE ${where} ORDER BY topic, version DESC`,
      [f.topic ?? null, f.campaignId ?? null],
    );
    return rows.map(toArticle);
  }
  async getArticle(db: Db, id: string) {
    const { rows } = await db.query(`SELECT * FROM knowledge_articles WHERE id = $1`, [id]);
    return rows[0] ? toArticle(rows[0]) : null;
  }
  /** Answers are versioned: publishing a topic again creates a new version, the latest approved one is served. */
  /** campaignId set = private to that campaign (never served to other campaigns or listed as the library version). */
  async publishArticle(db: Db, p: { topic: string; title: string; keywords: string[]; answer: string; approved: boolean; campaignId?: string | null }) {
    const { rows } = await db.query(
      `INSERT INTO knowledge_articles (topic, title, keywords, answer, approved, campaign_id, version)
       VALUES ($1, $2, $3, $4, $5, $6, (SELECT COALESCE(max(version), 0) + 1 FROM knowledge_articles WHERE topic = $1)) RETURNING *`,
      [p.topic, p.title, p.keywords, p.answer, p.approved, p.campaignId ?? null],
    );
    return toArticle(rows[0]!);
  }
  async setArticleApproved(db: Db, id: string, approved: boolean) {
    await db.query(`UPDATE knowledge_articles SET approved = $2 WHERE id = $1`, [id, approved]);
    return this.getArticle(db, id);
  }
}
