/**
 * Wires the post-call pipeline (finalizer -> analysis -> qualification -> outcome) without Twilio/SQS/Bedrock,
 * so it can be exercised in integration tests and the offline simulation script.
 */
import { createLogger } from '../../src/shared/logger.js';
import type { Pool } from '../../src/db/pool.js';
import type { AnalysisJob, JobPublisher, RecordingJob } from '../../src/infra/queue/jobs.js';
import { AnalysisRepository } from '../../src/modules/analysis/analysis.repository.js';
import { AnalysisService } from '../../src/modules/analysis/analysis.service.js';
import type { CallAnalyzer } from '../../src/modules/analysis/analyzer.js';
import { CallFinalizer } from '../../src/modules/calls/call-finalizer.js';
import { CallSessionRepository } from '../../src/modules/calls/call-session.repository.js';
import { LeadRepository } from '../../src/modules/leads/lead.repository.js';
import { OutcomeProcessor } from '../../src/modules/outcome/outcome.processor.js';
import { QualificationEngine } from '../../src/modules/qualification/qualification-engine.js';
import { QueueRepository } from '../../src/modules/scheduler/queue.repository.js';
import { CallStatusService } from '../../src/modules/telephony/call-status.service.js';
import { TranscriptRepository } from '../../src/modules/transcript/transcript.repository.js';
import { Metrics } from '../../src/shared/metrics.js';

export class InMemoryPublisher implements JobPublisher {
  jobs: { queue: 'analysis' | 'recording'; job: AnalysisJob | RecordingJob }[] = [];
  async publish(queue: 'analysis' | 'recording', job: AnalysisJob | RecordingJob): Promise<void> {
    this.jobs.push({ queue, job });
  }
}

export function buildPipeline(pool: Pool, analyzer: CallAnalyzer, opts: { now?: () => Date; maxAttempts?: number; level?: string } = {}) {
  const logger = createLogger(opts.level ?? 'silent', 'test');
  const leads = new LeadRepository();
  const queue = new QueueRepository();
  const sessions = new CallSessionRepository();
  const transcripts = new TranscriptRepository();
  const analyses = new AnalysisRepository();
  const outcomes = new OutcomeProcessor(leads, queue);
  const publisher = new InMemoryPublisher();
  const finalizer = new CallFinalizer(pool, sessions, transcripts, analyses, outcomes, publisher, logger, 30);
  const statusService = new CallStatusService(pool, sessions, finalizer, logger);
  const analysis = new AnalysisService({
    pool, sessions, leads, queue, transcripts, analyses, analyzer, outcomes, logger,
    engine: new QualificationEngine(),
    metrics: new Metrics(logger),
    maxAttempts: opts.maxAttempts ?? 3,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { pool, leads, queue, sessions, transcripts, analyses, outcomes, publisher, finalizer, statusService, analysis };
}
export type Pipeline = ReturnType<typeof buildPipeline>;

export interface FixtureOptions {
  transcript: [speaker: 'USER' | 'ASSISTANT', text: string][];
  requiredIncome?: number;
  rejectionCode?: string;
  maxAttempts?: number;
  collected?: Record<string, unknown>;
}

/** Inserts profile, batch, lead, queue item and an in-progress call session with a transcript. */
export async function createFixture(pool: Pool, o: FixtureOptions) {
  const profile = await pool.query<{ id: string }>(
    `WITH p AS (INSERT INTO agent_profiles DEFAULT VALUES RETURNING id)
     INSERT INTO agent_profile_versions (profile_id, name, version, gender, voice_id, system_prompt)
     SELECT p.id, 'Adam', 1, 'male', 'matthew', 'You are a friendly agent calling {{first_name}}.' FROM p
     RETURNING id`,
  );
  const batch = await pool.query<{ id: string }>(
    `INSERT INTO call_batches (name, created_by, agent_profile_version_id, policy_json) VALUES ('fixture', 'test', $1, $2) RETURNING id`,
    [profile.rows[0]!.id, JSON.stringify({ maxAttempts: o.maxAttempts ?? 3, retryBackoffMinutes: [10], callingWindow: { startHour: 0, endHour: 24 } })],
  );
  const lead = await pool.query<{ id: string }>(
    `INSERT INTO leads (first_name, full_name, phone_e164, rejection_code, rejection_reason, rejection_criteria, reported_data)
     VALUES ('Sam', 'Sam Tester', '+15005550006', $1, 'Income below requirement', $2, '{"monthly_income":1200}') RETURNING id`,
    [o.rejectionCode ?? 'INCOME_BELOW_REQUIREMENT', JSON.stringify({ required_monthly_income: o.requiredIncome ?? 1500 })],
  );
  const item = await pool.query<{ id: string }>(
    `INSERT INTO call_queue_items (batch_id, lead_id, status, attempts) VALUES ($1, $2, 'calling', 1) RETURNING id`,
    [batch.rows[0]!.id, lead.rows[0]!.id],
  );
  const session = await pool.query<{ id: string }>(
    `INSERT INTO call_sessions (queue_item_id, lead_id, attempt_number, status, twilio_call_sid, twilio_stream_sid, started_at, collected_information)
     VALUES ($1, $2, 1, 'in_progress', 'CA' || replace(gen_random_uuid()::text, '-', ''), 'MZ1', now(), $3) RETURNING id`,
    [item.rows[0]!.id, lead.rows[0]!.id, JSON.stringify(o.collected ?? {})],
  );
  const callSessionId = session.rows[0]!.id;
  let seq = 0;
  for (const [speaker, text] of o.transcript) {
    await pool.query(
      `INSERT INTO call_transcripts (call_session_id, sequence_number, speaker, message, occurred_at_utc) VALUES ($1, $2, $3, $4, now())`,
      [callSessionId, ++seq, speaker, text],
    );
  }
  return { leadId: lead.rows[0]!.id, queueItemId: item.rows[0]!.id, callSessionId, batchId: batch.rows[0]!.id };
}

/** Simulates the call ending: media stream closes, then Twilio reports `completed`. */
export async function endCall(p: Pipeline, callSessionId: string, status: 'completed' | 'no_answer' | 'busy' | 'failed' = 'completed') {
  await p.sessions.markStreamClosed(p.pool, callSessionId, 'complete');
  await p.statusService.apply({ callSessionId, callSid: '', status, eventKey: `${callSessionId}:${status}` });
}
