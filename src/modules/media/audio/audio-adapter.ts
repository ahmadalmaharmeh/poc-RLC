import { mulawDecode, mulawEncode } from './mulaw.js';
import { Resampler } from './resampler.js';

export const TWILIO_SAMPLE_RATE = 8000;
/** 20 ms of 8 kHz μ-law — the natural Twilio frame. */
export const TWILIO_FRAME_BYTES = 160;

/**
 * Per-call bridge between Twilio's μ-law/8 kHz and Nova's PCM16 (configurable rates).
 * One instance per call: the resamplers are stateful.
 */
export class AudioAdapter {
  private readonly up: Resampler;
  private readonly down: Resampler;
  private pendingOddByte: number | null = null;
  private outBuf: Uint8Array = new Uint8Array(0);

  constructor(
    private readonly novaInputRate: number,
    private readonly novaOutputRate: number,
  ) {
    this.up = new Resampler(TWILIO_SAMPLE_RATE, novaInputRate);
    this.down = new Resampler(novaOutputRate, TWILIO_SAMPLE_RATE);
  }

  /** Twilio media payload (base64 μ-law) -> PCM16LE bytes at the Nova input rate. */
  twilioToNova(payloadBase64: string): Buffer {
    const pcm = this.up.process(mulawDecode(Buffer.from(payloadBase64, 'base64')));
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }

  /** Nova audio (PCM16LE at the Nova output rate) -> base64 μ-law payloads, one per 20 ms frame. */
  novaToTwilio(pcm: Buffer): string[] {
    let bytes: Buffer = pcm;
    if (this.pendingOddByte !== null) {
      bytes = Buffer.concat([Buffer.from([this.pendingOddByte]), bytes]);
      this.pendingOddByte = null;
    }
    if (bytes.length % 2 === 1) {
      this.pendingOddByte = bytes[bytes.length - 1]!;
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const samples = new Int16Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);

    const encoded = mulawEncode(this.down.process(samples));
    const merged = new Uint8Array(this.outBuf.length + encoded.length);
    merged.set(this.outBuf);
    merged.set(encoded, this.outBuf.length);

    const frames: string[] = [];
    let offset = 0;
    while (merged.length - offset >= TWILIO_FRAME_BYTES) {
      frames.push(Buffer.from(merged.subarray(offset, offset + TWILIO_FRAME_BYTES)).toString('base64'));
      offset += TWILIO_FRAME_BYTES;
    }
    this.outBuf = merged.slice(offset);
    return frames;
  }

  /** Emit any buffered tail (padded with μ-law silence) — call at end of an assistant turn. */
  flushOutput(): string[] {
    if (this.outBuf.length === 0) return [];
    const padded = new Uint8Array(TWILIO_FRAME_BYTES).fill(0xff);
    padded.set(this.outBuf);
    this.outBuf = new Uint8Array(0);
    return [Buffer.from(padded).toString('base64')];
  }

  /** Drop buffered outbound audio (barge-in). */
  resetOutput(): void {
    this.outBuf = new Uint8Array(0);
    this.pendingOddByte = null;
  }
}
