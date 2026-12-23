import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived HMAC token bound to a call session. Carried as a TwiML <Parameter> so only a call
 * we created can open an authorised media stream (defence-in-depth on top of Twilio's signature).
 */
export function signStreamToken(secret: string, callSessionId: string, ttlSeconds = 300, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  return `${exp}.${mac(secret, callSessionId, exp)}`;
}

export function verifyStreamToken(secret: string, callSessionId: string, token: string, now = Date.now()): boolean {
  const [expStr, sig] = token.split('.');
  const exp = Number(expStr);
  if (!sig || !Number.isInteger(exp) || exp < Math.floor(now / 1000)) return false;
  const expected = Buffer.from(mac(secret, callSessionId, exp));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const mac = (secret: string, id: string, exp: number) => createHmac('sha256', secret).update(`${id}.${exp}`).digest('hex');
