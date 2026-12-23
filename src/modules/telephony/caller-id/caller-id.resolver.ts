import type { Db } from '../../../db/pool.js';
import { chooseCallerId, type CallerIdChoice, type CallerIdMode, type CallerNumber } from './caller-id.js';
import type { PhoneNumberRepository } from './phone-number.repository.js';

/** Loads a campaign's caller ID settings and the number pool, then applies the pure selection rule. */
export class CallerIdResolver {
  constructor(
    private readonly numbers: PhoneNumberRepository,
    private readonly platformDefault: string,
  ) {}

  async resolve(db: Db, campaignId: string, lead: { phoneE164: string; region: string | null; country: string | null }): Promise<CallerIdChoice> {
    const { rows } = await db.query<{ caller_id_mode: CallerIdMode; caller_number_id: string | null }>(
      `SELECT caller_id_mode, caller_number_id FROM call_batches WHERE id = $1`,
      [campaignId],
    );
    const cfg = rows[0] ?? { caller_id_mode: 'fixed' as const, caller_number_id: null };
    const pool: CallerNumber[] = cfg.caller_id_mode === 'local_presence' ? await this.numbers.list(db, { activeOnly: true }) : [];
    const campaignNumber = cfg.caller_number_id ? await this.numbers.get(db, cfg.caller_number_id) : null;
    return chooseCallerId({ mode: cfg.caller_id_mode, campaignNumber, numbers: pool, lead, platformDefault: this.platformDefault });
  }
}
