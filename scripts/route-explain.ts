/**
 * Explains a routing decision WITHOUT a call: which rules matched, which were skipped and why, and who gets the transfer.
 * Usage: npm run route:explain -- --intent appeal_decision [--income 1800] [--code INCOME_BELOW_REQUIREMENT] [--locale en-US] [--now 2026-01-01T03:00:00Z]
 */
import { parseArgs } from 'node:util';
import { createPool } from '../src/db/pool.js';
import { INTENTS, evaluateRouting, type Intent } from '../src/modules/routing/routing-engine.js';
import { RoutingRepository } from '../src/modules/routing/routing.repository.js';
import { createLogger } from '../src/shared/logger.js';

const { values } = parseArgs({ options: { intent: { type: 'string' }, income: { type: 'string' }, code: { type: 'string' }, locale: { type: 'string' }, now: { type: 'string' } } });
if (!values.intent || !INTENTS.includes(values.intent as Intent)) {
  console.error(`--intent is required, one of: ${INTENTS.join(', ')}`);
  process.exit(1);
}
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
const repo = new RoutingRepository();
const [rules, buyers] = await Promise.all([repo.loadRules(pool, createLogger('warn', 'production')), repo.loadBuyers(pool)]);
const ctx = {
  intent: values.intent as Intent,
  rejectionCode: values.code ?? 'INCOME_BELOW_REQUIREMENT',
  locale: values.locale ?? 'en-US',
  income: values.income ? Number(values.income) : null,
  now: values.now ? new Date(values.now) : new Date(),
};
const d = evaluateRouting(rules, buyers, ctx);

console.log(`\ncontext: intent=${ctx.intent} income=${ctx.income ?? 'unknown'} rejection=${ctx.rejectionCode} locale=${ctx.locale} now=${ctx.now.toISOString()}\n`);
for (const t of d.trace) console.log(`${t.matched ? '  MATCH ' : '  skip  '} [${String(t.priority).padStart(3)}] ${t.rule}\n           ${t.detail}`);
console.log(`\nDECISION: ${d.action.toUpperCase()}${d.buyer ? ` -> ${d.buyer.name} (${d.buyer.displayName})` : ''}`);
for (const r of d.reasons) console.log(`  - ${r}`);
await pool.end();
