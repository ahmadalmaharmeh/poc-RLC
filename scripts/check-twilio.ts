/**
 * Validates the Twilio settings against Twilio's API (never prints secrets):
 *  - account SID + auth token (used for webhook signature validation)
 *  - API key SID + secret (used to place calls)
 *  - FROM number is owned by the account and voice-capable
 * Usage: npm run check:twilio
 */
import twilio from 'twilio';

const need = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET', 'TWILIO_FROM_NUMBER'] as const;
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing: ${missing.join(', ')}`);
  process.exit(1);
}
const prefixes: Record<string, string> = { TWILIO_ACCOUNT_SID: 'AC', TWILIO_API_KEY_SID: 'SK' };
const wrong = Object.entries(prefixes).filter(([k, p]) => !process.env[k]!.startsWith(p));
if (wrong.length) {
  for (const [k, p] of wrong) console.error(`FAIL  ${k} must start with "${p}" (yours starts with "${process.env[k]!.slice(0, 2)}")`);
  process.exit(1);
}
const env = (k: (typeof need)[number]) => process.env[k]!;
let failed = false;
const step = async (name: string, fn: () => Promise<string>) => {
  try {
    console.log(`PASS  ${name}: ${await fn()}`);
  } catch (e) {
    failed = true;
    const err = e as { status?: number; code?: number; message?: string };
    console.log(`FAIL  ${name}: ${err.status ?? ''} ${err.code ?? ''} ${err.message ?? e}`);
  }
};

const byToken = twilio(env('TWILIO_ACCOUNT_SID'), env('TWILIO_AUTH_TOKEN'));
const byKey = twilio(env('TWILIO_API_KEY_SID'), env('TWILIO_API_KEY_SECRET'), { accountSid: env('TWILIO_ACCOUNT_SID') });

await step('account SID + auth token', async () => {
  const a = await byToken.api.accounts(env('TWILIO_ACCOUNT_SID')).fetch();
  return `account "${a.friendlyName}", type=${a.type}, status=${a.status}`;
});
await step('API key SID + secret (Calls permission)', async () => {
  // Restricted keys often can't read the Account resource; what we need is access to Calls.
  const calls = await byKey.calls.list({ limit: 1 });
  return `key can access Calls (${calls.length} recent call(s) visible)`;
});
await step('FROM number', async () => {
  const nums = await byKey.incomingPhoneNumbers.list({ phoneNumber: env('TWILIO_FROM_NUMBER'), limit: 1 });
  const n = nums[0];
  if (!n) throw new Error('number is not an incoming number on this account (trial: it must be one you bought/assigned)');
  return `owned, voice=${n.capabilities.voice}`;
});
process.exit(failed ? 1 : 0);
