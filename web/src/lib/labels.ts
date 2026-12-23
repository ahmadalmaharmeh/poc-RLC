/** Human labels and tones for every machine value the API returns. One table, used everywhere. */
export type Tone = 'neutral' | 'accent' | 'good' | 'warn' | 'bad';

const title = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const OUTCOMES: Record<string, [string, Tone, string]> = {
  transferred: ['Transferred', 'good', 'Connected live to a specialist.'],
  transfer_failed: ['Transfer failed', 'warn', 'A transfer was attempted but the specialist did not connect.'],
  callback_requested: ['Callback', 'accent', 'A specialist will call the customer back.'],
  information_collected: ['Info collected', 'good', 'The customer gave their updated details.'],
  not_interested: ['Not interested', 'neutral', 'The customer declined.'],
  wrong_person: ['Wrong person', 'neutral', 'Someone other than the lead answered.'],
  no_resolution: ['No resolution', 'neutral', 'Answered, but nothing was collected or decided.'],
  no_answer: ['No answer', 'neutral', 'The phone rang out.'],
  busy: ['Busy', 'neutral', 'The line was busy.'],
  failed: ['Failed', 'bad', 'The call could not be placed.'],
  cancelled: ['Cancelled', 'neutral', 'Cancelled before connecting.'],
  in_progress: ['Live', 'accent', 'The call is in progress.'],
  call_completed: ['Completed', 'good', 'The call completed.'],
};
export const outcomeLabel = (o: string | null | undefined) => (o ? (OUTCOMES[o]?.[0] ?? title(o)) : '—');
export const outcomeTone = (o: string | null | undefined): Tone => (o ? (OUTCOMES[o]?.[1] ?? 'neutral') : 'neutral');
export const outcomeHelp = (o: string) => OUTCOMES[o]?.[2] ?? '';

const CAMPAIGN_STATUS: Record<string, Tone> = { active: 'good', paused: 'warn', completed: 'neutral', cancelled: 'bad' };
export const campaignTone = (s: string): Tone => CAMPAIGN_STATUS[s] ?? 'neutral';

const CALL_STATUS: Record<string, [string, Tone]> = {
  initiated: ['Dialling', 'accent'],
  ringing: ['Ringing', 'accent'],
  in_progress: ['Live', 'accent'],
  completed: ['Completed', 'good'],
  no_answer: ['No answer', 'neutral'],
  busy: ['Busy', 'neutral'],
  failed: ['Failed', 'bad'],
  cancelled: ['Cancelled', 'neutral'],
};
export const callStatusLabel = (s: string) => CALL_STATUS[s]?.[0] ?? title(s);
export const callStatusTone = (s: string): Tone => CALL_STATUS[s]?.[1] ?? 'neutral';
export const isLiveCall = (s: string) => s === 'initiated' || s === 'ringing' || s === 'in_progress';

const QUEUE: Record<string, [string, Tone]> = {
  pending: ['Scheduled', 'accent'],
  claimed: ['Dialling', 'accent'],
  calling: ['On a call', 'accent'],
  awaiting_analysis: ['Processing', 'accent'],
  completed: ['Done', 'good'],
  exhausted: ['Out of attempts', 'warn'],
  manual_review: ['Needs review', 'warn'],
  cancelled: ['Cancelled', 'neutral'],
};
export const queueLabel = (s: string) => QUEUE[s]?.[0] ?? title(s);
export const queueTone = (s: string): Tone => QUEUE[s]?.[1] ?? 'neutral';

export const humanize = title;

export const CALLER_SOURCE: Record<string, string> = {
  region: 'Same region as the lead',
  area_code: 'Closest area code',
  country: 'Same country',
  campaign_number: "Campaign's number",
  platform_default: 'Platform default number',
};
