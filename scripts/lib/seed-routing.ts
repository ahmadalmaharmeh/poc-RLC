/** Idempotent sample data for live-call routing and knowledge. Safe to re-run (upserts by name/topic). */
import type { Pool } from '../../src/db/pool.js';

export interface RoutingSeedOptions {
  /** Default destination for every buyer without its own number. Leave unset => buyers are not transferable (callback fallback). */
  buyerPhone?: string;
  incomeReviewPhone?: string;
  appealsPhone?: string;
  timezone?: string;
  hoursStart?: number;
  hoursEnd?: number;
}

export async function seedRouting(pool: Pool, o: RoutingSeedOptions = {}) {
  const tz = o.timezone ?? 'Asia/Amman';
  const buyers = [
    { name: 'income-review', display: 'our income review specialist', phone: o.incomeReviewPhone ?? o.buyerPhone },
    { name: 'appeals-desk', display: 'our appeals specialist', phone: o.appealsPhone ?? o.buyerPhone },
    { name: 'general-support', display: 'a member of our support team', phone: o.buyerPhone },
  ];
  const ids: Record<string, string> = {};
  for (const b of buyers) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO buyers (name, display_name, phone_e164, timezone, hours_start, hours_end)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name, phone_e164 = EXCLUDED.phone_e164,
         timezone = EXCLUDED.timezone, hours_start = EXCLUDED.hours_start, hours_end = EXCLUDED.hours_end
       RETURNING id`,
      [b.name, b.display, b.phone ?? null, tz, o.hoursStart ?? 8, o.hoursEnd ?? 22],
    );
    ids[b.name] = rows[0]!.id;
  }

  const rules = [
    { name: 'appeal-or-complaint -> appeals desk', priority: 10, conditions: { intents: ['appeal_decision', 'complaint'] }, action: 'transfer', buyer: 'appeals-desk', fallback: 'callback' },
    { name: 'income meets requirement -> income review', priority: 20, conditions: { intents: ['document_help', 'speak_to_agent', 'pricing_question'], rejection_codes: ['INCOME_BELOW_REQUIREMENT'], min_income: 1500 }, action: 'transfer', buyer: 'income-review', fallback: 'callback' },
    { name: 'income below requirement -> general support', priority: 30, conditions: { intents: ['document_help', 'speak_to_agent', 'pricing_question'], rejection_codes: ['INCOME_BELOW_REQUIREMENT'], max_income: 1499.99 }, action: 'transfer', buyer: 'general-support', fallback: 'callback' },
    { name: 'any other request for a person -> general support', priority: 40, conditions: { intents: ['speak_to_agent'] }, action: 'transfer', buyer: 'general-support', fallback: 'callback' },
    { name: 'unclassified question -> callback', priority: 90, conditions: { intents: ['other'] }, action: 'callback', buyer: null, fallback: 'callback' },
  ];
  for (const r of rules) {
    await pool.query(
      `INSERT INTO routing_rules (name, priority, conditions, action, buyer_id, fallback_action)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (name) DO UPDATE SET priority = EXCLUDED.priority, conditions = EXCLUDED.conditions, action = EXCLUDED.action,
         buyer_id = EXCLUDED.buyer_id, fallback_action = EXCLUDED.fallback_action, active = true`,
      [r.name, r.priority, JSON.stringify(r.conditions), r.action, r.buyer ? ids[r.buyer]! : null, r.fallback],
    );
  }

  const articles = [
    { topic: 'income_requirement', title: 'Income requirement', keywords: ['income', 'salary', 'earn', 'requirement', 'minimum'],
      answer: 'For this product the minimum monthly income is {{required_monthly_income}}. Your application was reviewed against that figure.' },
    { topic: 'accepted_documents', title: 'Accepted proof of income', keywords: ['document', 'proof', 'payslip', 'certificate', 'statement', 'paper'],
      answer: 'We accept a recent payslip, a salary certificate from your employer, or a bank statement showing your salary deposits for the last three months.' },
    { topic: 'reapply_process', title: 'How to reapply', keywords: ['reapply', 'again', 'apply', 'resubmit', 'retry'],
      answer: 'Once your proof of income is received, your application is resubmitted for review. A specialist will confirm the next steps with you.' },
    { topic: 'processing_time', title: 'Processing time', keywords: ['long', 'time', 'days', 'when', 'wait', 'duration'],
      answer: 'A resubmitted application is usually reviewed within three to five business days after we receive your documents.' },
    { topic: 'data_privacy', title: 'Data and privacy', keywords: ['privacy', 'data', 'recorded', 'recording', 'safe', 'secure'],
      answer: 'Your information is used only to review your application and is stored securely. This call may be recorded for quality and training.' },
    { topic: 'appeal_process', title: 'Appealing a decision', keywords: ['appeal', 'dispute', 'unfair', 'wrong', 'mistake', 'review'],
      answer: 'You can ask for your decision to be reviewed. I cannot change a decision myself, but I can connect you to a specialist who handles appeals.' },
  ];
  for (const a of articles) {
    await pool.query(
      `INSERT INTO knowledge_articles (topic, title, keywords, answer) VALUES ($1, $2, $3, $4)
       ON CONFLICT (topic, version) DO UPDATE SET title = EXCLUDED.title, keywords = EXCLUDED.keywords, answer = EXCLUDED.answer, approved = true`,
      [a.topic, a.title, a.keywords, a.answer],
    );
  }
  return { buyers: buyers.length, rules: rules.length, articles: articles.length, transferable: buyers.filter((b) => b.phone).length };
}
