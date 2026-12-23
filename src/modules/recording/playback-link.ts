import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived signed links for recording playback. The browser's <audio> element cannot send the x-api-key header,
 * so the API (which checked the key) hands out a URL that is valid for one recording, one disposition, a few minutes.
 * The signing key is derived from STREAM_TOKEN_SECRET with a purpose label, so it can never verify a stream token.
 */
export class PlaybackLinkSigner {
  private readonly key: Buffer;

  constructor(secret: string, private readonly ttlSeconds: number) {
    this.key = createHmac('sha256', secret).update('rlc/recording-playback/v1').digest();
  }

  private mac(recordingId: string, exp: number, download: boolean): string {
    return createHmac('sha256', this.key).update(`${recordingId}.${exp}.${download ? 'dl' : 'inline'}`).digest('base64url');
  }

  /** Relative URL (same origin as the console, through the Vite proxy in dev and the API in prod). */
  sign(recordingId: string, opts: { download?: boolean; now?: Date } = {}): { url: string; expiresAt: Date } {
    const now = opts.now ?? new Date();
    const exp = Math.floor(now.getTime() / 1000) + this.ttlSeconds;
    const dl = opts.download === true;
    const sig = this.mac(recordingId, exp, dl);
    return { url: `/media/recordings/${recordingId}?exp=${exp}&sig=${sig}${dl ? '&dl=1' : ''}`, expiresAt: new Date(exp * 1000) };
  }

  verify(recordingId: string, exp: number, sig: string, download: boolean, now = new Date()): 'ok' | 'expired' | 'invalid' {
    const want = Buffer.from(this.mac(recordingId, exp, download));
    const got = Buffer.from(sig);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return 'invalid';
    return exp * 1000 < now.getTime() ? 'expired' : 'ok';
  }
}
