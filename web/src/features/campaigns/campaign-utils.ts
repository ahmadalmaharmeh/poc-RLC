import type { Campaign } from '@/api/client';

/** Queue counts summarised the way an operator thinks about them. */
export function queueSummary(c: Pick<Campaign, 'queue'>) {
  const q = c.queue ?? {};
  const n = (...k: string[]) => k.reduce((s, key) => s + (q[key] ?? 0), 0);
  const total = Object.values(q).reduce((a, b) => a + b, 0);
  const done = n('completed');
  const active = n('pending', 'claimed', 'calling', 'awaiting_analysis');
  const live = n('claimed', 'calling');
  const stopped = n('exhausted', 'cancelled', 'manual_review');
  return { total, done, active, live, stopped, pct: total ? Math.round((done / total) * 100) : 0 };
}

export interface PolicyShape {
  maxAttempts: number;
  retryBackoffMinutes: number[];
  maxConcurrentCalls: number;
  callingWindow: { startHour: number; endHour: number };
  maxCallSeconds: number;
  recordCalls?: boolean;
}
export const asPolicy = (p: unknown) => p as PolicyShape;

export function describeWindow(w: { startHour: number; endHour: number }) {
  if (w.startHour === 0 && w.endHour === 24) return 'Any time';
  const h = (x: number) => `${String(x % 24).padStart(2, '0')}:00`;
  return `${h(w.startHour)}–${h(w.endHour)}`;
}

export function describeBackoff(mins: number[]) {
  const f = (m: number) => (m >= 1440 && m % 1440 === 0 ? `${m / 1440}d` : m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`);
  return mins.map(f).join(' → ');
}
