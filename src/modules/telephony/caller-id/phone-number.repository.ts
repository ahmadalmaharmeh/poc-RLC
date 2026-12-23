import type { Db } from '../../../db/pool.js';
import type { CallerNumber } from './caller-id.js';

export interface PhoneNumber extends CallerNumber {
  label: string;
  createdAt: string;
}

const toPhoneNumber = (r: Record<string, unknown>): PhoneNumber => ({
  id: r.id as string, e164: r.e164 as string, label: r.label as string, country: (r.country ?? null) as string | null,
  region: (r.region ?? null) as string | null, active: r.active as boolean, createdAt: (r.created_at as Date).toISOString(),
});

export class PhoneNumberRepository {
  async list(db: Db, f: { activeOnly?: boolean } = {}): Promise<PhoneNumber[]> {
    const { rows } = await db.query(`SELECT * FROM phone_numbers WHERE ($1::boolean IS NOT TRUE OR active) ORDER BY country NULLS LAST, region NULLS LAST, e164`, [f.activeOnly ?? false]);
    return rows.map(toPhoneNumber);
  }
  async get(db: Db, id: string): Promise<PhoneNumber | null> {
    const { rows } = await db.query(`SELECT * FROM phone_numbers WHERE id = $1`, [id]);
    return rows[0] ? toPhoneNumber(rows[0]) : null;
  }
  async create(db: Db, p: { e164: string; label: string; country?: string | null; region?: string | null; active?: boolean }): Promise<PhoneNumber> {
    const { rows } = await db.query(
      `INSERT INTO phone_numbers (e164, label, country, region, active) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [p.e164, p.label, p.country ?? null, p.region ?? null, p.active ?? true],
    );
    return toPhoneNumber(rows[0]!);
  }
  /** Insert or refresh the label of numbers found in the provider account; never touches region/country set by an operator. */
  async upsertFromProvider(db: Db, items: { e164: string; label: string }[]): Promise<{ added: number; existing: number }> {
    let added = 0;
    for (const i of items) {
      const { rowCount } = await db.query(`INSERT INTO phone_numbers (e164, label) VALUES ($1, $2) ON CONFLICT (e164) DO NOTHING`, [i.e164, i.label]);
      added += rowCount ?? 0;
    }
    return { added, existing: items.length - added };
  }
  async update(db: Db, id: string, p: { label?: string; country?: string | null; region?: string | null; active?: boolean }): Promise<PhoneNumber | null> {
    const { rows } = await db.query(
      `UPDATE phone_numbers SET
          label   = COALESCE($2, label),
          country = CASE WHEN $3::boolean THEN $4 ELSE country END,
          region  = CASE WHEN $5::boolean THEN $6 ELSE region END,
          active  = COALESCE($7, active)
        WHERE id = $1 RETURNING *`,
      [id, p.label ?? null, p.country !== undefined, p.country ?? null, p.region !== undefined, p.region ?? null, p.active ?? null],
    );
    return rows[0] ? toPhoneNumber(rows[0]) : null;
  }
}
