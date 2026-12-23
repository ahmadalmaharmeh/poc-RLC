/**
 * Runs the whole post-call pipeline offline against a real Postgres:
 *   call ends -> finalize -> publish job -> analysis (mock or Bedrock) -> rules -> lead/queue update.
 * Usage: DATABASE_URL=... ANALYSIS_PROVIDER=mock npm run simulate:postcall
 */
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { BedrockClaudeAnalyzer } from '../src/modules/analysis/bedrock-claude.analyzer.js';
import { MockAnalyzer } from '../src/modules/analysis/mock.analyzer.js';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { buildPipeline, createFixture, endCall } from './lib/pipeline.js';

const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
await migrate(pool);

const analyzer =
  process.env.ANALYSIS_PROVIDER === 'bedrock'
    ? new BedrockClaudeAnalyzer(new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? 'us-east-1' }), process.env.CLAUDE_MODEL_ID ?? 'us.anthropic.claude-sonnet-4-5-20250929-v1:0')
    : new MockAnalyzer();

const p = buildPipeline(pool, analyzer, { level: process.env.LOG_LEVEL ?? 'warn' });
const fx = await createFixture(pool, {
  transcript: [
    ['ASSISTANT', 'Hi, this is Sara, an AI assistant. Am I speaking with Sam?'],
    ['USER', 'Yes, speaking.'],
    ['ASSISTANT', 'Thanks Sam. Has your monthly income changed since your application?'],
    ['USER', 'Yes, my monthly income is now 1800.'],
    ['ASSISTANT', 'Great. Could you provide proof of income, like a payslip?'],
    ['USER', 'Yes, I can provide my salary certificate.'],
  ],
});

await endCall(p, fx.callSessionId);
const job = p.publisher.jobs[0];
if (!job || job.queue !== 'analysis') throw new Error('no analysis job published');
await p.analysis.handleMessage(JSON.stringify(job.job));

const { rows } = await pool.query(
  `SELECT r.qualification_status, r.next_action, r.verification_required, r.decision_metadata, l.status AS lead_status, q.status AS queue_status, f.due_at
     FROM lead_qualification_results r JOIN leads l ON l.id = r.lead_id
     JOIN call_sessions s ON s.id = r.call_session_id JOIN call_queue_items q ON q.id = s.queue_item_id
     LEFT JOIN follow_up_jobs f ON f.call_session_id = r.call_session_id
    WHERE r.call_session_id = $1`,
  [fx.callSessionId],
);
console.log(JSON.stringify(rows[0], null, 2));
await pool.end();
