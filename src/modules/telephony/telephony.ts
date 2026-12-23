import twilio from 'twilio';
import type { AppConfig } from '../../config/env.js';
import type { CallStatus } from '../../domain/types.js';

export interface PlaceCallParams {
  to: string;
  /** Caller ID (E.164). Default: TWILIO_FROM_NUMBER. */
  from?: string;
  voiceUrl: string;
  statusCallbackUrl: string;
  recordingCallbackUrl?: string;
  record: boolean;
  timeoutSeconds: number;
}

/** Port for the telephony provider (Twilio today). */
export interface TelephonyProvider {
  placeCall(p: PlaceCallParams): Promise<string>;
  hangup(callSid: string): Promise<void>;
  /** Hand the live call to another party (warm bridge). Ends the media stream; `actionUrl` receives the dial outcome. */
  transfer(p: TransferParams): Promise<void>;
  /** Numbers this account may use as caller ID (purchased numbers + verified caller IDs). Optional per provider. */
  listOwnedNumbers?(): Promise<{ e164: string; label: string }[]>;
}

export interface TransferParams {
  callSid: string;
  to: string;
  actionUrl: string;
  ringSeconds?: number;
  /** Shown to the buyer; the number the lead was called from keeps the experience consistent. */
  callerId?: string;
}

export class TwilioTelephony implements TelephonyProvider {
  private readonly client: twilio.Twilio;

  constructor(private readonly cfg: Pick<AppConfig, 'TWILIO_ACCOUNT_SID' | 'TWILIO_API_KEY_SID' | 'TWILIO_API_KEY_SECRET' | 'TWILIO_FROM_NUMBER'>) {
    this.client = twilio(cfg.TWILIO_API_KEY_SID, cfg.TWILIO_API_KEY_SECRET, { accountSid: cfg.TWILIO_ACCOUNT_SID });
  }

  async placeCall(p: PlaceCallParams): Promise<string> {
    const call = await this.client.calls.create({
      to: p.to,
      from: p.from ?? this.cfg.TWILIO_FROM_NUMBER,
      url: p.voiceUrl,
      method: 'POST',
      timeout: p.timeoutSeconds,
      statusCallback: p.statusCallbackUrl,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      ...(p.record
        ? {
            record: true,
            recordingChannels: 'dual' as const,
            ...(p.recordingCallbackUrl
              ? { recordingStatusCallback: p.recordingCallbackUrl, recordingStatusCallbackMethod: 'POST', recordingStatusCallbackEvent: ['completed'] }
              : {}),
          }
        : {}),
    });
    return call.sid;
  }

  async transfer(p: TransferParams): Promise<void> {
    const vr = new twilio.twiml.VoiceResponse();
    const dial = vr.dial({ callerId: p.callerId ?? this.cfg.TWILIO_FROM_NUMBER, timeout: p.ringSeconds ?? 25, answerOnBridge: true, action: p.actionUrl, method: 'POST' });
    dial.number(p.to);
    await this.client.calls(p.callSid).update({ twiml: vr.toString() });
  }

  async hangup(callSid: string): Promise<void> {
    await this.client.calls(callSid).update({ status: 'completed' });
  }

  async listOwnedNumbers(): Promise<{ e164: string; label: string }[]> {
    const [owned, verified] = await Promise.all([
      this.client.incomingPhoneNumbers.list({ limit: 1000 }),
      this.client.outgoingCallerIds.list({ limit: 1000 }),
    ]);
    const all = [
      ...owned.map((n) => ({ e164: n.phoneNumber, label: n.friendlyName || n.phoneNumber })),
      ...verified.map((n) => ({ e164: n.phoneNumber, label: `${n.friendlyName || n.phoneNumber} (verified caller ID)` })),
    ];
    return [...new Map(all.map((n) => [n.e164, n])).values()];
  }
}

/** For fake-Twilio simulations: nothing is sent to the provider, actions are only logged. Cannot place real calls. */
export class SimulatedTelephony implements TelephonyProvider {
  constructor(private readonly log: { info(o: object, m: string): void }) {}
  async placeCall(): Promise<string> {
    throw new Error('TELEPHONY_MODE=simulated cannot place calls');
  }
  async hangup(callSid: string): Promise<void> {
    this.log.info({ callSid }, '[simulated] hangup');
  }
  async transfer(p: { callSid: string; to: string; actionUrl: string }): Promise<void> {
    this.log.info({ callSid: p.callSid, to: `${p.to.slice(0, 5)}******` }, '[simulated] transfer');
  }
}

const TWILIO_STATUS: Record<string, CallStatus> = {
  queued: 'initiated',
  initiated: 'initiated',
  ringing: 'ringing',
  'in-progress': 'in_progress',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no_answer',
  failed: 'failed',
  canceled: 'cancelled',
};
export const mapTwilioStatus = (s: string): CallStatus | null => TWILIO_STATUS[s] ?? null;
