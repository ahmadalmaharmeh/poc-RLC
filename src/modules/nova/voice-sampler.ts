import type { Logger } from '../../shared/logger.js';
import type { NovaHandlers } from './nova-session.js';

interface SamplerSession {
  start(p: { systemPrompt: string; tools: never[] }): Promise<void>;
  sendUserText(text: string): void;
  sendAudio(pcm: Buffer): void;
  close(): Promise<void>;
}

/**
 * Lets an operator HEAR a voice before choosing it: a real one-turn call greeting by Nova Sonic in that voice, returned as WAV.
 * Samples are cached (they never change for a voice + name) and concurrent requests share one generation,
 * so browsing voices costs a few Bedrock seconds once, not per click.
 */
export class VoiceSampler {
  private readonly cache = new Map<string, Promise<Buffer>>();

  constructor(
    private readonly createSession: (handlers: NovaHandlers, voiceId: string) => SamplerSession,
    private readonly sampleRate: number,
    private readonly logger: Logger,
    private readonly maxEntries = 40,
    private readonly timeoutMs = 20_000,
  ) {}

  sample(voiceId: string, name: string): Promise<Buffer> {
    const key = `${voiceId}|${name}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key); // refresh LRU position
      this.cache.set(key, hit);
      return hit;
    }
    const p = this.generate(voiceId, name);
    this.cache.set(key, p);
    p.catch(() => this.cache.delete(key)); // never cache a failure
    while (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  private generate(voiceId: string, name: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void session.close().catch(() => undefined);
        const pcm = Buffer.concat(chunks);
        if (err || pcm.length === 0) return reject(err ?? new Error('the model returned no audio'));
        resolve(toWav(pcm, this.sampleRate));
      };
      const session = this.createSession(
        {
          onAudio: (pcm) => void chunks.push(pcm),
          onText: () => undefined,
          onToolUse: () => undefined,
          onInterrupted: () => undefined,
          onAssistantTurnEnd: () => finish(),
          onError: (e) => finish(e),
          onClose: () => finish(),
        },
        voiceId,
      );
      const timer = setTimeout(() => finish(chunks.length ? undefined : new Error('voice sample timed out')), this.timeoutMs);
      void (async () => {
        try {
          // A natural call opening (how the agent really sounds). "Repeat this sentence verbatim" prompts are
          // rejected by Bedrock's content filters, so the sample is a real one-turn greeting instead.
          await session.start({
            systemPrompt: `You are ${name}, a warm, professional assistant from the lending team. When the call connects, greet the customer in one or two short sentences. Speak English.`,
            tools: [],
          });
          session.sendUserText('[system: the call just connected. Introduce yourself by name, say you are calling from the lending team, and ask whether now is a good time to talk. Nothing else.]');
          for (let i = 0; i < 50; i++) session.sendAudio(Buffer.alloc(640)); // 1 s of silence: the model needs an open audio stream
        } catch (err) {
          this.logger.warn({ err, voiceId }, 'voice sample failed to start');
          finish(err as Error);
        }
      })();
    });
  }
}

/** 16-bit mono PCM -> WAV. */
export function toWav(pcm: Buffer, sampleRate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
