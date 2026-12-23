/**
 * Puts the lead back in the call queue so the worker dials it again (for repeat tests).
 * Usage: npm run requeue            (optionally: REQUEUE_NAME=Ahmad npm run requeue  to change the name the AI uses)
 */
import { createPool } from '../src/db/pool.js';

const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
const lead = (await pool.query<{ id: string }>('SELECT id FROM leads ORDER BY created_at DESC LIMIT 1')).rows[0];
if (!lead) throw new Error('No lead found. Run: SEED_PHONES=+... npm run seed');

if (process.env.REQUEUE_NAME) {
  await pool.query('UPDATE leads SET first_name = $2, full_name = $2, do_not_call = false, status = $3 WHERE id = $1', [lead.id, process.env.REQUEUE_NAME, 'rejected']);
} else {
  await pool.query(`UPDATE leads SET do_not_call = false, status = 'rejected' WHERE id = $1`, [lead.id]);
}
const { rowCount } = await pool.query(
  `UPDATE call_queue_items SET status = 'pending', attempts = 0, next_attempt_at_utc = now(), last_outcome = NULL, locked_by = NULL, locked_until = NULL, updated_at = now()
    WHERE lead_id = $1`,
  [lead.id],
);
console.log(`Requeued ${rowCount} item(s). Start the worker (npm run dev:worker) and your phone will ring within ~5 seconds.`);
await pool.end();
