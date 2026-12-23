import { describe, expect, it, vi } from 'vitest';
import type { NovaHandlers } from '../../src/modules/nova/nova-session.js';
import { VoiceSampler, toWav } from '../../src/modules/nova/voice-sampler.js';
import { createLogger } from '../../src/shared/logger.js';

/** A fake Nova session that "speaks" two PCM chunks and ends the turn, or fails. */
function factory(mode: 'ok' | 'fail' = 'ok') {
  const create = vi.fn((h: NovaHandlers, _voiceId: string) => ({
    start: vi.fn(async () => undefined),
    sendAudio: vi.fn(),
    close: vi.fn(async () => undefined),
    sendUserText: vi.fn(() => {
      setTimeout(() => {
        if (mode === 'fail') return h.onError(new Error('throttled'));
        h.onAudio(Buffer.alloc(100, 1));
        h.onAudio(Buffer.alloc(60, 2));
        h.onAssistantTurnEnd();
      }, 5);
    }),
  }));
  return create;
}
const logger = createLogger('silent', 'test');

describe('VoiceSampler', () => {
  it('returns a WAV of the spoken audio in the requested voice', async () => {
    const create = factory();
    const wav = await new VoiceSampler(create, 24000, logger).sample('tiffany', 'Lina');
    expect(create).toHaveBeenCalledWith(expect.anything(), 'tiffany');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.length).toBe(44 + 160);
  });

  it('caches per voice + name and shares in-flight generations', async () => {
    const create = factory();
    const s = new VoiceSampler(create, 24000, logger);
    const [a, b] = await Promise.all([s.sample('matthew', 'Adam'), s.sample('matthew', 'Adam')]);
    await s.sample('matthew', 'Adam');
    expect(a).toBe(b);
    expect(create).toHaveBeenCalledTimes(1);
    await s.sample('matthew', 'Omar');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('never caches a failure', async () => {
    const create = factory('fail');
    const s = new VoiceSampler(create, 24000, logger);
    await expect(s.sample('amy', 'Lina')).rejects.toThrow('throttled');
    await expect(s.sample('amy', 'Lina')).rejects.toThrow('throttled');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('writes a valid 16-bit mono header', () => {
    const w = toWav(Buffer.alloc(10), 16000);
    expect([w.readUInt16LE(20), w.readUInt16LE(22), w.readUInt16LE(34), w.readUInt32LE(40)]).toEqual([1, 1, 16, 10]);
  });
});
