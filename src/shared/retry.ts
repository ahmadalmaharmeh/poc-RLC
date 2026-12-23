/** Exponential backoff with full jitter. attempt is 1-based. */
export function backoffSeconds(attempt: number, baseSeconds = 5, capSeconds = 900): number {
  const exp = Math.min(capSeconds, baseSeconds * 2 ** Math.max(0, attempt - 1));
  return Math.floor(Math.random() * exp) + 1;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
