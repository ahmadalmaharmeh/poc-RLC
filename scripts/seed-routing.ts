/**
 * Seeds buyers, routing rules and approved answers (idempotent).
 * Usage: npm run seed:routing
 *   SEED_BUYER_PHONE=+...   optional: one real number all buyers forward to (a SECOND phone you own, never the caller's)
 *   SEED_APPEALS_PHONE / SEED_INCOME_REVIEW_PHONE   optional per-buyer numbers
 * Without any phone, buyers are "not transferable" and the engine safely falls back to a callback.
 */
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seedRouting } from './lib/seed-routing.js';

const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
await migrate(pool);
const r = await seedRouting(pool, {
  ...(process.env.SEED_BUYER_PHONE ? { buyerPhone: process.env.SEED_BUYER_PHONE } : {}),
  ...(process.env.SEED_INCOME_REVIEW_PHONE ? { incomeReviewPhone: process.env.SEED_INCOME_REVIEW_PHONE } : {}),
  ...(process.env.SEED_APPEALS_PHONE ? { appealsPhone: process.env.SEED_APPEALS_PHONE } : {}),
});
console.log(`Seeded ${r.buyers} buyers (${r.transferable} transferable), ${r.rules} rules, ${r.articles} approved answers.`);
if (r.transferable === 0) console.log('No buyer phone configured: every transfer decision will fall back to a callback. Set SEED_BUYER_PHONE to test live transfers.');
await pool.end();
