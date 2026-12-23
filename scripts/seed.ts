/**
 * Seeds one agent profile, one campaign and N rejected leads for the PoC.
 * Usage: SEED_PHONES=+15551234567,+15557654321 npm run seed
 * Only use numbers you own or have consent to call.
 */
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seedRouting } from './lib/seed-routing.js';

const phones = (process.env.SEED_PHONES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (phones.length === 0) {
  console.error('Set SEED_PHONES to a comma-separated list of E.164 numbers you are allowed to call.');
  process.exit(1);
}
const timezone = process.env.SEED_TIMEZONE ?? 'UTC';

const pool = createPool(process.env.DATABASE_URL ?? 'postgres://rlc:rlc@localhost:5433/rlc', 2);
await migrate(pool);

/** WHO calls: Adam's persona (agent profile). */
const AGENT_PERSONA = `You are a calm, professional assistant calling on behalf of the lending team.
You sound like an experienced customer-care professional: respectful, efficient, never pushy. Keep every turn short.`;
/** WHAT this campaign is about (campaign instructions). */
const CAMPAIGN_INSTRUCTIONS = `Context: {{first_name}}'s loan application was not approved because {{rejection_reason}}.
Goal, in this order: confirm you are speaking with {{first_name}}; briefly explain why you are calling; find out whether their monthly income has changed; confirm the amount; ask whether they can provide proof of income; answer questions or connect them to the right specialist when needed; close politely.`;

// Re-running the seed adds a version to the same "Adam" profile instead of creating another profile.
const existing = await pool.query<{ profile_id: string }>(
  `SELECT profile_id FROM agent_profile_versions WHERE description = 'Seed: income follow-up agent' ORDER BY created_at LIMIT 1`,
);
const profileId = existing.rows[0]?.profile_id ?? (await pool.query<{ id: string }>(`INSERT INTO agent_profiles DEFAULT VALUES RETURNING id`)).rows[0]!.id;
const profile = await pool.query<{ id: string }>(
  `INSERT INTO agent_profile_versions (profile_id, version, name, gender, voice_id, description, system_prompt)
   VALUES ($1, (SELECT COALESCE(max(version), 0) + 1 FROM agent_profile_versions WHERE profile_id = $1), 'Adam', 'male', 'matthew', 'Seed: income follow-up agent', $2)
   RETURNING id`,
  [profileId, AGENT_PERSONA],
);
const batch = await pool.query<{ id: string }>(
  `INSERT INTO call_batches (name, created_by, agent_profile_version_id, instructions, policy_json)
   VALUES ('poc-income-campaign', 'seed', $1, $3, $2) RETURNING id`,
  [profile.rows[0]!.id, JSON.stringify({ maxAttempts: 3, retryBackoffMinutes: [5, 60, 1440], maxConcurrentCalls: 2, callingWindow: { startHour: 0, endHour: 24 }, recordCalls: false, maxCallSeconds: 300 }), CAMPAIGN_INSTRUCTIONS],
);
for (const [i, phone] of phones.entries()) {
  const lead = await pool.query<{ id: string }>(
    `INSERT INTO leads (first_name, full_name, phone_e164, timezone, rejection_code, rejection_reason, rejection_criteria, reported_data)
     VALUES ($1, $2, $3, $4, 'INCOME_BELOW_REQUIREMENT', 'your reported monthly income was below the requirement', '{"required_monthly_income":1500}', '{"monthly_income":1200}')
     RETURNING id`,
    [`Test${i + 1}`, `Test Lead ${i + 1}`, phone, timezone],
  );
  await pool.query(`INSERT INTO call_queue_items (batch_id, lead_id) VALUES ($1, $2)`, [batch.rows[0]!.id, lead.rows[0]!.id]);
}
const routing = await seedRouting(pool, { ...(process.env.SEED_BUYER_PHONE ? { buyerPhone: process.env.SEED_BUYER_PHONE } : {}) });
console.log(`Routing: ${routing.buyers} buyers (${routing.transferable} transferable), ${routing.rules} rules, ${routing.articles} approved answers.`);
console.log(`Seeded batch ${batch.rows[0]!.id} with ${phones.length} lead(s). The worker will pick them up on its next tick.`);
await pool.end();
