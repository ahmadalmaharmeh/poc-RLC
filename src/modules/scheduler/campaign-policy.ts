import { z } from 'zod';

export const campaignPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(3),
  /** Delay before attempt N+1 (minutes); the last value repeats. */
  retryBackoffMinutes: z.array(z.number().positive()).min(1).default([30, 240, 1440]),
  maxConcurrentCalls: z.number().int().min(1).default(2),
  callingWindow: z
    .object({ startHour: z.number().int().min(0).max(23), endHour: z.number().int().min(1).max(24) })
    .default({ startHour: 9, endHour: 20 }),
  /** Record the call (dual channel) so it can be played back. Only takes effect when RECORDING_ENABLED=true. */
  recordCalls: z.boolean().default(true),
  maxCallSeconds: z.number().int().min(30).default(480),
});
export type CampaignPolicy = z.infer<typeof campaignPolicySchema>;

export function parsePolicy(raw: unknown): CampaignPolicy {
  return campaignPolicySchema.parse(raw ?? {});
}

/** Local hour (0-23) of `now` in an IANA timezone. */
export function localHour(now: Date, timeZone: string): number {
  try {
    const h = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone }).format(now);
    return Number(h) % 24;
  } catch {
    return now.getUTCHours();
  }
}

export function isWithinCallingWindow(now: Date, timeZone: string, w: CampaignPolicy['callingWindow']): boolean {
  const h = localHour(now, timeZone);
  return h >= w.startHour && h < w.endHour;
}

/**
 * Next moment the calling window is open in the lead's timezone (hour granularity, aligned to the hour),
 * or `now` if it is open already. Used to put a workflow to sleep exactly until it may dial.
 */
export function nextWindowOpening(now: Date, timeZone: string, w: CampaignPolicy['callingWindow']): Date {
  if (isWithinCallingWindow(now, timeZone, w)) return now;
  const hourStart = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  for (let h = 1; h <= 48; h++) {
    const t = new Date(hourStart.getTime() + h * 3_600_000);
    if (isWithinCallingWindow(t, timeZone, w)) return t;
  }
  return new Date(now.getTime() + 24 * 3_600_000); // empty window (misconfigured): re-check tomorrow
}

/** attempts = number of attempts already made (>=1). */
export function nextAttemptAt(policy: CampaignPolicy, attempts: number, now: Date): Date | null {
  if (attempts >= policy.maxAttempts) return null;
  const idx = Math.min(attempts - 1, policy.retryBackoffMinutes.length - 1);
  const minutes = policy.retryBackoffMinutes[Math.max(0, idx)]!;
  return new Date(now.getTime() + minutes * 60_000);
}
