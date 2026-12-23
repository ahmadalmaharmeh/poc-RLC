import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallRuntime, type RuntimeDeps } from '../../src/modules/media/call-runtime.js';
import type { NovaHandlers } from '../../src/modules/nova/nova-session.js';
import { SILENCE_END_MESSAGE, SILENCE_NUDGE_MESSAGE } from '../../src/modules/nova/prompt-builder.js';
import { signStreamToken } from '../../src/modules/telephony/stream-token.js';
import { createLogger } from '../../src/shared/logger.js';

const SECRET = 'x'.repeat(32);

/** A CallRuntime wired to in-memory fakes: no DB, no Bedrock, no Twilio. */
function setup() {
  let handlers!: NovaHandlers;
  const userTexts: string[] = [];
  const toTwilio: Record<string, any>[] = [];
  const metrics = { count: vi.fn(), timing: vi.fn() };
  const nova = {
    start: vi.fn(async () => undefined),
    sendAudio: vi.fn(),
    sendUserText: vi.fn((t: string) => void userTexts.push(t)),
    sendToolResult: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const deps = {
    cfg: { STREAM_TOKEN_SECRET: SECRET, NOVA_INPUT_SAMPLE_RATE: 16000, NOVA_OUTPUT_SAMPLE_RATE: 24000, NOVA_MAX_SESSION_SECONDS: 480, SILENCE_NUDGE_SECONDS: 8, SILENCE_HANGUP_SECONDS: 10, PUBLIC_BASE_URL: 'https://x' },
    pool: { query: vi.fn(async () => ({ rows: [{ agent_profile_version_id: 'p1', policy_json: {}, instructions: 'Ask {{first_name}} about income.' }] })) },
    sessions: {
      getById: vi.fn(async () => ({ leadId: 'l1', queueItemId: 'q1' })),
      markStreamStarted: vi.fn(async () => undefined),
      markStreamClosed: vi.fn(async () => undefined),
      setNovaSessionId: vi.fn(async () => undefined),
      mergeCollected: vi.fn(async () => undefined),
    },
    leads: { getById: vi.fn(async () => ({ id: 'l1', firstName: 'Sam', rejectionReason: 'income too low' })) },
    transcripts: { insert: vi.fn(async () => undefined), update: vi.fn(async () => undefined) },
    finalizer: { tryFinalize: vi.fn(async () => undefined) },
    telephony: { hangup: vi.fn(async () => undefined), transfer: vi.fn(async () => undefined) },
    metrics,
    logger: createLogger('silent', 'test'),
    createNova: vi.fn((h: NovaHandlers, _opts: { voiceId: string }) => ((handlers = h), nova)),
    loadAgent: vi.fn(async () => ({ id: 'p1', name: 'Adam', gender: 'male', voiceId: 'matthew', systemPrompt: 'Calm and brief.' })),
    knowledge: { answer: vi.fn(async () => ({ text: 'A review takes two to three business days.' })) },
    routing: { decide: vi.fn(), markStatus: vi.fn(async () => undefined), markTransferring: vi.fn(async () => undefined) },
  } as unknown as RuntimeDeps;
  const rt = new CallRuntime(deps, (m) => void toTwilio.push(m as Record<string, any>), () => undefined);
  const start = () =>
    rt.onTwilioMessage({
      event: 'start',
      start: { streamSid: 'MZ1', callSid: 'CA1', customParameters: { callSessionId: 's1', token: signStreamToken(SECRET, 's1') } },
    } as never);
  const markEcho = (name: string) => rt.onTwilioMessage({ event: 'mark', mark: { name } } as never);
  return { rt, start, markEcho, deps, get handlers() { return handlers; }, nova, userTexts, toTwilio, metrics };
}

describe('CallRuntime', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('kicks off with a single-turn greeting that asks for the lead by name', async () => {
    const s = setup();
    await s.start();
    expect(s.userTexts[0]).toMatch(/ONE short turn[\s\S]*Am I speaking with Sam\?/);
  });

  it("speaks as the campaign's agent: its voice, identity, persona and the campaign instructions", async () => {
    const s = setup();
    await s.start();
    expect(s.deps.createNova).toHaveBeenCalledWith(expect.anything(), { voiceId: 'matthew' });
    const { systemPrompt } = (s.nova.start.mock.calls[0] as unknown as [{ systemPrompt: string }])[0];
    expect(systemPrompt).toContain('Your name is Adam. You are a male AI assistant');
    expect(systemPrompt).toContain('Calm and brief.');
    expect(systemPrompt).toContain('# This campaign\nAsk Sam about income.');
  });

  it('silence watchdog: arms only after the turn finished PLAYING, nudges once, then ends politely', async () => {
    const s = setup();
    await s.start();
    s.handlers.onAssistantTurnEnd();
    expect(s.toTwilio.at(-1)).toMatchObject({ event: 'mark', mark: { name: 'turn' } });

    await vi.advanceTimersByTimeAsync(30_000); // audio still playing at Twilio: no echo yet => no nudge
    expect(s.userTexts).not.toContain(SILENCE_NUDGE_MESSAGE);

    await s.markEcho('turn');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(s.userTexts).toContain(SILENCE_NUDGE_MESSAGE);

    s.handlers.onAssistantTurnEnd(); // "are you still there?" played
    await s.markEcho('turn');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.userTexts).toContain(SILENCE_END_MESSAGE);
  });

  it('customer speech cancels the watchdog and resets the nudge', async () => {
    const s = setup();
    await s.start();
    s.handlers.onAssistantTurnEnd();
    await s.markEcho('turn');
    await vi.advanceTimersByTimeAsync(5_000);
    s.handlers.onText({ role: 'USER', text: 'yes this is Sam', stage: 'FINAL' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.userTexts).not.toContain(SILENCE_NUDGE_MESSAGE);
  });

  it('measures greeting latency and customer-to-assistant response latency', async () => {
    const s = setup();
    await s.start();
    await vi.advanceTimersByTimeAsync(900);
    s.handlers.onAudio(Buffer.alloc(960));
    expect(s.metrics.timing).toHaveBeenCalledWith('GreetingLatency', expect.any(Number));

    s.handlers.onText({ role: 'USER', text: 'yes', stage: 'FINAL' });
    await vi.advanceTimersByTimeAsync(700);
    s.handlers.onAudio(Buffer.alloc(960));
    s.handlers.onAudio(Buffer.alloc(960)); // later chunks of the same turn are not re-measured
    const resp = s.metrics.timing.mock.calls.filter((c) => c[0] === 'ResponseLatency');
    expect(resp).toEqual([['ResponseLatency', 700]]);
  });
});

describe('SpeechDetector', () => {
  it('reports speech only after several loud frames in a row', async () => {
    const { SpeechDetector } = await import('../../src/modules/media/audio/speech-detector.js');
    const d = new SpeechDetector(900, 3);
    const frame = (amp: number) => {
      const b = Buffer.alloc(640);
      for (let i = 0; i < 320; i++) b.writeInt16LE(i % 2 ? amp : -amp, i * 2);
      return b;
    };
    expect([d.push(frame(100)), d.push(frame(3000)), d.push(frame(3000))]).toEqual([false, false, false]);
    expect(d.push(frame(3000))).toBe(true);
    expect(d.push(frame(50))).toBe(false);
  });
});

/** A promise the test resolves (or rejects) when it chooses: stands in for a slow tool. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const TRANSFER = { decisionId: 'd1', decision: { action: 'transfer', buyer: { name: 'appeals', displayName: 'our appeals specialist', phoneE164: '+15550001111' } } };

describe('CallRuntime: asynchronous tool calls (Nova 2 Sonic)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const results = (s: ReturnType<typeof setup>) => s.nova.sendToolResult.mock.calls as unknown as [string, Record<string, any>][];
  const route = (s: ReturnType<typeof setup>, id: string) => s.handlers.onToolUse({ toolUseId: id, name: 'route_to_buyer', input: { intent: 'appeal_decision', reason: 'wants to appeal' } });

  it('answers every overlapping call once, each with its own toolUseId, in completion order', async () => {
    const s = setup();
    await s.start();
    const slow = deferred<{ text: string }>();
    (s.deps.knowledge.answer as any).mockReturnValueOnce(slow.promise);
    s.handlers.onToolUse({ toolUseId: 't-lookup', name: 'lookup_answer', input: { topic: 'processing_time', question: 'how long?' } });
    s.handlers.onToolUse({ toolUseId: 't-identity', name: 'confirm_identity', input: { is_correct_person: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(results(s).map((r) => r[0])).toEqual(['t-identity']); // the fast tool does not wait for the slow one

    slow.resolve({ text: 'Two to three business days.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(results(s).map((r) => r[0])).toEqual(['t-identity', 't-lookup']);
    expect(results(s)[1]![1]).toMatchObject({ ok: true, found: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(results(s)).toHaveLength(2); // no late timeout answers
  });

  it('a hung tool still gets an answer after TOOL_TIMEOUT_MS, and its late transfer is superseded, never executed', async () => {
    const s = setup();
    await s.start();
    const slow = deferred<typeof TRANSFER>();
    (s.deps.routing.decide as any).mockReturnValueOnce(slow.promise);
    route(s, 't-route');
    await vi.advanceTimersByTimeAsync(7_999);
    expect(results(s)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(results(s)).toEqual([['t-route', expect.objectContaining({ ok: false, error: 'tool_timeout' })]]);
    expect(s.metrics.count).toHaveBeenCalledWith('ToolTimeout', 1, { tool: 'route_to_buyer' });

    slow.resolve(TRANSFER); // the decision arrives after the model was already told it failed
    await vi.advanceTimersByTimeAsync(0);
    expect(results(s)).toHaveLength(1);
    expect(s.deps.routing.markStatus).toHaveBeenCalledWith('d1', 'superseded');
    s.handlers.onAssistantTurnEnd();
    expect(s.toTwilio.at(-1)).toMatchObject({ event: 'mark', mark: { name: 'turn' } }); // not a transfer
  });

  it('a tool that throws is answered once with tool_failed (no second answer from the timer)', async () => {
    const s = setup();
    await s.start();
    (s.deps.routing.decide as any).mockRejectedValueOnce(new Error('db down'));
    route(s, 't-route');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(results(s)).toEqual([['t-route', expect.objectContaining({ ok: false, error: 'tool_failed' })]]);
  });

  it('one transfer at a time: a second route_to_buyer while the first is running is refused without a new decision', async () => {
    const s = setup();
    await s.start();
    const first = deferred<typeof TRANSFER>();
    (s.deps.routing.decide as any).mockReturnValueOnce(first.promise);
    route(s, 't-1');
    route(s, 't-2'); // customer changed their mind before the first decision came back
    expect(results(s)).toEqual([['t-2', expect.objectContaining({ ok: false, error: 'transfer_already_in_progress' })]]);

    first.resolve(TRANSFER);
    await vi.advanceTimersByTimeAsync(0);
    route(s, 't-3'); // ...and after it, while the transfer is pending
    expect(s.deps.routing.decide).toHaveBeenCalledTimes(1);
    expect(results(s).map(([id, r]) => [id, r.error ?? r.action])).toEqual([['t-2', 'transfer_already_in_progress'], ['t-1', 'transfer'], ['t-3', 'transfer_already_in_progress']]);
    expect(results(s)[2]![1].next_step).toContain('our appeals specialist');
  });

  it('end_call during a transfer is refused, and the transfer goes ahead', async () => {
    const s = setup();
    await s.start();
    const first = deferred<typeof TRANSFER>();
    (s.deps.routing.decide as any).mockReturnValueOnce(first.promise);
    route(s, 't-route');
    s.handlers.onToolUse({ toolUseId: 't-end', name: 'end_call', input: { reason: 'completed' } });
    expect(results(s)).toEqual([['t-end', expect.objectContaining({ ok: false, error: 'transfer_in_progress' })]]);

    first.resolve(TRANSFER);
    await vi.advanceTimersByTimeAsync(0);
    s.handlers.onAssistantTurnEnd();
    expect(s.toTwilio.at(-1)).toMatchObject({ event: 'mark', mark: { name: 'transfer' } });
  });

  it('once the call is ending, route_to_buyer is refused and no routing decision is made', async () => {
    const s = setup();
    await s.start();
    s.handlers.onToolUse({ toolUseId: 't-end', name: 'end_call', input: { reason: 'not_interested' } });
    await vi.advanceTimersByTimeAsync(0);
    route(s, 't-route');
    expect(s.deps.routing.decide).not.toHaveBeenCalled();
    expect(results(s).map(([id, r]) => [id, r.ok, r.error])).toEqual([['t-end', true, undefined], ['t-route', false, 'call_ending']]);
    s.handlers.onAssistantTurnEnd();
    expect(s.toTwilio.at(-1)).toMatchObject({ event: 'mark', mark: { name: 'goodbye' } });
  });

  it('a transfer decided after the call already ended is superseded', async () => {
    const s = setup();
    await s.start();
    const slow = deferred<typeof TRANSFER>();
    (s.deps.routing.decide as any).mockReturnValueOnce(slow.promise);
    route(s, 't-route');
    await s.rt.onTwilioMessage({ event: 'stop' } as never); // customer hung up
    slow.resolve(TRANSFER);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.deps.routing.markStatus).toHaveBeenCalledWith('d1', 'superseded');
    expect(s.deps.telephony.transfer).not.toHaveBeenCalled();
  });
});
