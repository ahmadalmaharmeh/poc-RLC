import type { Db } from '../../db/pool.js';
import type { Lead } from '../../domain/types.js';

interface LeadRow {
  id: string;
  buyer_id: string | null;
  first_name: string;
  full_name: string;
  phone_e164: string;
  locale: string;
  timezone: string;
  region: string | null;
  country: string | null;
  rejection_code: string;
  rejection_reason: string;
  rejection_criteria: Record<string, unknown>;
  reported_data: Record<string, unknown>;
  do_not_call: boolean;
}

const toLead = (r: LeadRow): Lead => ({
  id: r.id,
  buyerId: r.buyer_id,
  firstName: r.first_name,
  fullName: r.full_name,
  phoneE164: r.phone_e164,
  locale: r.locale,
  timezone: r.timezone,
  region: r.region ?? null,
  country: r.country ?? null,
  rejectionCode: r.rejection_code,
  rejectionReason: r.rejection_reason,
  rejectionCriteria: r.rejection_criteria,
  reportedData: r.reported_data,
  doNotCall: r.do_not_call,
});

/** Port to the host platform's lead store. In production this is backed by the existing lead service. */
export class LeadRepository {
  async getById(db: Db, id: string): Promise<Lead | null> {
    const { rows } = await db.query<LeadRow>('SELECT * FROM leads WHERE id = $1', [id]);
    return rows[0] ? toLead(rows[0]) : null;
  }

  async setStatus(db: Db, id: string, status: string, doNotCall?: boolean): Promise<void> {
    await db.query(
      `UPDATE leads SET status = $2, do_not_call = COALESCE($3, do_not_call), updated_at = now() WHERE id = $1`,
      [id, status, doNotCall ?? null],
    );
  }
}
