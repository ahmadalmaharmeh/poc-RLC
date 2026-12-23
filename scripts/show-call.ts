/**
 * Shows the result of the most recent calls (status, collected info, transcript) — the output of the real-time path.
 * Usage: npm run show:call            (latest call)    |    npm run show:call -- <callSessionId>
 */
import { createPool } from '../src/db/pool.js';

const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
const id = process.argv[2];
const { rows: sessions } = await pool.query(
  `SELECT s.id, s.status, s.attempt_number, s.twilio_call_sid, s.nova_session_id, s.started_at, s.ended_at, s.duration_seconds,
          s.transcript_status, s.finalized_at IS NOT NULL AS finalized, s.collected_information, q.status AS queue_status, q.last_outcome
     FROM call_sessions s JOIN call_queue_items q ON q.id = s.queue_item_id
    ${id ? 'WHERE s.id = $1' : ''} ORDER BY s.created_at DESC LIMIT ${id ? 1 : 3}`,
  id ? [id] : [],
);
for (const s of sessions) {
  console.log('\n=== call', s.id, '===');
  console.log({ ...s, collected_information: JSON.stringify(s.collected_information) });
  const { rows } = await pool.query(`SELECT speaker, message FROM call_transcripts WHERE call_session_id = $1 ORDER BY sequence_number`, [s.id]);
  for (const r of rows) console.log(`  ${r.speaker === 'USER' ? 'Customer ' : 'Assistant'}: ${r.message}`);
  if (rows.length === 0) console.log('  (no transcript)');
  const { rows: decisions } = await pool.query(
    `SELECT d.intent, d.action, d.status, b.name AS buyer, r.name AS rule, d.reason, d.reasons
       FROM call_routing_decisions d LEFT JOIN buyers b ON b.id = d.buyer_id LEFT JOIN routing_rules r ON r.id = d.rule_id
      WHERE d.call_session_id = $1 ORDER BY d.created_at`,
    [s.id],
  );
  for (const d of decisions) {
    console.log(`  ROUTING: intent=${d.intent} -> ${String(d.action).toUpperCase()}${d.buyer ? ` to ${d.buyer}` : ''}  [status=${d.status}]`);
    console.log(`           rule: ${d.rule ?? '(none matched)'}; customer asked: "${d.reason}"`);
    for (const why of d.reasons as string[]) console.log(`           - ${why}`);
  }
}
await pool.end();
