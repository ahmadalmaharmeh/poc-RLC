import { describe, expect, it } from 'vitest';
import { callingCode, chooseCallerId, type CallerNumber } from '../../src/modules/telephony/caller-id/caller-id.js';

const n = (id: string, e164: string, region: string | null = null, country: string | null = null, active = true): CallerNumber => ({ id, e164, region, country, active });
const POOL = [n('dal', '+12145550100', 'TX', 'US'), n('la', '+13105550100', 'CA', 'US'), n('amm', '+96265550100', 'Amman', 'JO'), n('off', '+17185550100', 'NY', 'US', false)];
const DEFAULT = '+15005550006';
const pick = (lead: { phoneE164: string; region?: string | null; country?: string | null }, extra: Partial<Parameters<typeof chooseCallerId>[0]> = {}) =>
  chooseCallerId({ mode: 'local_presence', campaignNumber: null, numbers: POOL, lead: { region: null, country: null, ...lead }, platformDefault: DEFAULT, ...extra });

describe('caller ID selection', () => {
  it('knows country calling codes', () => {
    expect(callingCode('+12145550100')).toBe('1');
    expect(callingCode('+442071234567')).toBe('44');
    expect(callingCode('+962791234567')).toBe('962');
    expect(callingCode('+79161234567')).toBe('7');
  });

  it('fixed mode: the campaign number, else the platform default (an inactive number is never used)', () => {
    expect(chooseCallerId({ mode: 'fixed', campaignNumber: POOL[0]!, numbers: POOL, lead: { phoneE164: '+962791234567', region: null, country: null }, platformDefault: DEFAULT }))
      .toEqual({ from: '+12145550100', phoneNumberId: 'dal', source: 'campaign_number' });
    expect(chooseCallerId({ mode: 'fixed', campaignNumber: POOL[3]!, numbers: POOL, lead: { phoneE164: '+1', region: null, country: null }, platformDefault: DEFAULT }).source).toBe('platform_default');
  });

  it('local presence: same region first, case-insensitive', () => {
    expect(pick({ phoneE164: '+13105551234', region: 'tx' })).toMatchObject({ from: '+12145550100', source: 'region' });
    expect(pick({ phoneE164: '+962791234567', region: 'AMMAN' })).toMatchObject({ phoneNumberId: 'amm', source: 'region' });
  });

  it('then the closest area code, then any number with the same country code', () => {
    expect(pick({ phoneE164: '+13105559999' })).toMatchObject({ phoneNumberId: 'la', source: 'area_code' });
    expect(pick({ phoneE164: '+962791234567' })).toMatchObject({ phoneNumberId: 'amm', source: 'country' });
  });

  it('never crosses countries, never uses inactive numbers, falls back to campaign then platform number', () => {
    expect(pick({ phoneE164: '+442071234567' })).toMatchObject({ from: DEFAULT, source: 'platform_default' });
    expect(pick({ phoneE164: '+442071234567' }, { campaignNumber: POOL[1]! })).toMatchObject({ phoneNumberId: 'la', source: 'campaign_number' });
    expect(pick({ phoneE164: '+17185551234', region: 'NY' }).phoneNumberId).not.toBe('off');
    expect(pick({ phoneE164: '+12145551234', region: 'TX', country: 'CA' })).toMatchObject({ source: 'platform_default' }); // country mismatch excludes US numbers
  });

  it('prefers the campaign number when the pool offers nothing more local than the country', () => {
    const campaignNumber = n('camp', '+18005550100', null, 'US');
    expect(pick({ phoneE164: '+19175551234' }, { campaignNumber })).toMatchObject({ phoneNumberId: 'camp', source: 'campaign_number' });
  });
});
