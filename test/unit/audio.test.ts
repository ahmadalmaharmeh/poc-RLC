import { describe, expect, it } from 'vitest';
import { mulawDecode, mulawEncode } from '../../src/modules/media/audio/mulaw.js';
import { Resampler } from '../../src/modules/media/audio/resampler.js';
import { AudioAdapter, TWILIO_FRAME_BYTES } from '../../src/modules/media/audio/audio-adapter.js';

const sine = (freq: number, rate: number, n: number, amp = 12000) =>
  Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate)));

const rms = (a: Int16Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

describe('mulaw', () => {
  it('round-trips within companding error', () => {
    const pcm = sine(440, 8000, 800);
    const back = mulawDecode(mulawEncode(pcm));
    let worst = 0;
    pcm.forEach((v, i) => (worst = Math.max(worst, Math.abs(v - back[i]!) / Math.max(1, Math.abs(v)))));
    expect(rms(back)).toBeGreaterThan(rms(pcm) * 0.97);
    expect(rms(back)).toBeLessThan(rms(pcm) * 1.03);
    // known G.711 vectors
    expect(mulawEncode(Int16Array.of(0))[0]).toBe(0xff);
    expect(mulawDecode(Uint8Array.of(0xff))[0]).toBe(0);
  });
});

describe('Resampler', () => {
  it('produces the expected length ratio across chunk boundaries', () => {
    const r = new Resampler(24000, 8000);
    const input = sine(300, 24000, 2400);
    let out = 0;
    for (let i = 0; i < input.length; i += 333) out += r.process(input.subarray(i, i + 333)).length;
    expect(Math.abs(out - 800)).toBeLessThanOrEqual(2);
  });

  it('chunked processing matches one-shot processing (no boundary artefacts)', () => {
    const input = sine(500, 8000, 1600);
    const whole = new Resampler(8000, 16000).process(input);
    const r = new Resampler(8000, 16000);
    const parts: number[] = [];
    for (let i = 0; i < input.length; i += 97) parts.push(...r.process(input.subarray(i, i + 97)));
    const n = Math.min(whole.length, parts.length);
    expect(n).toBeGreaterThan(3000);
    for (let i = 0; i < n; i++) expect(parts[i]).toBe(whole[i]);
  });

  it('preserves signal energy when upsampling and attenuates content above the new Nyquist when downsampling', () => {
    const up = new Resampler(8000, 16000).process(sine(400, 8000, 800));
    expect(rms(up)).toBeGreaterThan(rms(sine(400, 8000, 800)) * 0.95);
    const alias = new Resampler(24000, 8000).process(sine(9000, 24000, 2400)); // above 4 kHz Nyquist
    expect(rms(alias)).toBeLessThan(rms(sine(9000, 24000, 2400)) * 0.5);
  });

  it('is a passthrough at equal rates', () => {
    const a = sine(100, 8000, 50);
    expect(new Resampler(8000, 8000).process(a)).toBe(a);
  });
});

describe('AudioAdapter', () => {
  it('converts Twilio frames to Nova PCM at 2x length (8k -> 16k, 16-bit)', () => {
    const adapter = new AudioAdapter(16000, 24000);
    const payload = Buffer.from(mulawEncode(sine(300, 8000, 160))).toString('base64'); // 20 ms
    const pcm = adapter.twilioToNova(payload);
    expect(pcm.length).toBeGreaterThanOrEqual(2 * 2 * 159); // ~320 samples * 2 bytes
    expect(pcm.length).toBeLessThanOrEqual(2 * 2 * 160);
  });

  it('emits whole 160-byte frames and handles odd-length chunks', () => {
    const adapter = new AudioAdapter(16000, 24000);
    const pcm = Buffer.alloc(24000 * 2 * 0.1); // 100 ms at 24 kHz
    const odd = pcm.subarray(0, pcm.length - 1);
    const frames = [...adapter.novaToTwilio(odd), ...adapter.novaToTwilio(pcm.subarray(pcm.length - 1))];
    expect(frames.length).toBeGreaterThanOrEqual(4);
    for (const f of frames) expect(Buffer.from(f, 'base64').length).toBe(TWILIO_FRAME_BYTES);
  });

  it('resetOutput drops buffered audio (barge-in)', () => {
    const adapter = new AudioAdapter(16000, 24000);
    adapter.novaToTwilio(Buffer.alloc(24000 * 2 * 0.0075)); // < one frame -> buffered
    adapter.resetOutput();
    expect(adapter.flushOutput()).toEqual([]);
  });
});
