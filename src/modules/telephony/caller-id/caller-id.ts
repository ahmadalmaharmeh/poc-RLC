/**
 * Caller ID selection (pure). A campaign either dials from one fixed number, or uses local presence: for each lead,
 * the number that looks most local to them, which measurably raises answer rates.
 */
export type CallerIdMode = 'fixed' | 'local_presence';

export interface CallerNumber {
  id: string;
  e164: string;
  country: string | null;
  region: string | null;
  active: boolean;
}

export interface CallerIdChoice {
  from: string;
  phoneNumberId: string | null;
  /** Why this number: region = same state/region as the lead; area_code = shares the lead's area code; country = same country code. */
  source: 'region' | 'area_code' | 'country' | 'campaign_number' | 'platform_default';
}

/** ITU two-digit country calling codes; 1 and 7 are single-digit; everything else is three digits. */
const TWO_DIGIT = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49', '51', '52', '53', '54', '55',
  '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
]);

export function callingCode(e164: string): string {
  const d = e164.replace(/^\+/, '');
  if (d.startsWith('1') || d.startsWith('7')) return d.slice(0, 1);
  return TWO_DIGIT.has(d.slice(0, 2)) ? d.slice(0, 2) : d.slice(0, 3);
}

const commonPrefix = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};
const norm = (s: string | null | undefined) => (s ?? '').trim().toUpperCase();

export function chooseCallerId(p: {
  mode: CallerIdMode;
  campaignNumber: CallerNumber | null;
  numbers: CallerNumber[];
  lead: { phoneE164: string; region: string | null; country: string | null };
  platformDefault: string;
}): CallerIdChoice {
  const campaign = p.campaignNumber?.active ? p.campaignNumber : null;
  const fallback: CallerIdChoice = campaign
    ? { from: campaign.e164, phoneNumberId: campaign.id, source: 'campaign_number' }
    : { from: p.platformDefault, phoneNumberId: null, source: 'platform_default' };
  if (p.mode === 'fixed') return fallback;

  const leadCc = callingCode(p.lead.phoneE164);
  const leadDigits = p.lead.phoneE164.replace(/^\+/, '');
  const candidates = p.numbers.filter(
    (n) => n.active && !(n.country && p.lead.country && norm(n.country) !== norm(p.lead.country)),
  );
  const closeness = (n: CallerNumber) => commonPrefix(n.e164.replace(/^\+/, ''), leadDigits);
  const best = (list: CallerNumber[]) => [...list].sort((a, b) => closeness(b) - closeness(a) || a.e164.localeCompare(b.e164))[0];

  const leadRegion = norm(p.lead.region);
  if (leadRegion) {
    const sameRegion = best(candidates.filter((n) => norm(n.region) === leadRegion));
    if (sameRegion) return { from: sameRegion.e164, phoneNumberId: sameRegion.id, source: 'region' };
  }
  const sameCountry = candidates.filter((n) => callingCode(n.e164) === leadCc);
  const closest = best(sameCountry);
  if (closest) {
    const areaMatch = closeness(closest) > leadCc.length;
    // Prefer the campaign's own number when it is just as local as anything else.
    if (!areaMatch && campaign && callingCode(campaign.e164) === leadCc) return fallback;
    return { from: closest.e164, phoneNumberId: closest.id, source: areaMatch ? 'area_code' : 'country' };
  }
  return fallback;
}
