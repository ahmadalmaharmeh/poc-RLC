import { describe, expect, it } from 'vitest';
import { NovaSonicSession, type NovaHandlers } from '../../src/modules/nova/nova-session.js';
import { NOVA_TOOLS } from '../../src/modules/nova/tools.js';
import { createLogger } from '../../src/shared/logger.js';
import { AsyncQueue } from '../../src/shared/async-queue.js';

const dec = new TextDecoder();
const enc = new TextEncoder();
const chunk = (event: unknown) => ({ chunk: { bytes: enc.encode(JSON.stringify({ event })) } });

/** Fake Bedrock client: records every event the session sends, lets the test push model events back. */
function fakeClient() {
  const sent: Record<string, Record<string, any>>[] = [];
  const responses = new AsyncQueue<any>();
  const client = {
    async send(cmd: { input: { body: AsyncIterable<{ chunk: { bytes: Uint8Array } }> } }) {
      void (async () => {
        for await (const part of cmd.input.body) sent.push(JSON.parse(dec.decode(part.chunk.bytes)).event);
      })();
      return { body: responses };
    },
  };
  return { client: client as never, sent, raw: (part: unknown) => responses.push(part), respond: (e: unknown) => responses.push(chunk(e)), end: () => responses.close() };
}

function setup() {
  const f = fakeClient();
  const got = { audio: 0, text: [] as unknown[], tools: [] as unknown[], interrupted: 0, turnEnds: 0, closed: false, errors: [] as Error[] };
  const handlers: NovaHandlers = {
    onAudio: (b) => (got.audio += b.length),
    onText: (t) => got.text.push(t),
    onToolUse: (t) => got.tools.push(t),
    onInterrupted: () => got.interrupted++,
    onAssistantTurnEnd: () => got.turnEnds++,
    onError: (e) => got.errors.push(e),
    onClose: () => (got.closed = true),
  };
  const session = new NovaSonicSession(f.client, { modelId: 'm', inputSampleRate: 16000, outputSampleRate: 24000, voiceId: 'tiffany' }, handlers, createLogger('silent', 'test'));
  return { f, got, session };
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const names = (sent: Record<string, unknown>[]) => sent.map((e) => Object.keys(e)[0]);

describe('NovaSonicSession protocol', () => {
  it('sends setup events in the required order, with tools and audio config', async () => {
    const { f, session } = setup();
    await session.start({ systemPrompt: 'sys', tools: NOVA_TOOLS });
    session.sendAudio(Buffer.alloc(640));
    await tick();
    expect(names(f.sent).slice(0, 7)).toEqual(['sessionStart', 'promptStart', 'contentStart', 'textInput', 'contentEnd', 'contentStart', 'audioInput']);
    const ps = f.sent[1]!.promptStart!;
    expect(ps.audioOutputConfiguration.sampleRateHertz).toBe(24000);
    expect(ps.toolConfiguration.tools.map((t: any) => t.toolSpec.name)).toEqual(NOVA_TOOLS.map((t) => t.name));
    expect(typeof ps.toolConfiguration.tools[0].toolSpec.inputSchema.json).toBe('string');
    expect(f.sent[2]!.contentStart).toMatchObject({ type: 'TEXT', role: 'SYSTEM', interactive: false });
    expect(f.sent[5]!.contentStart).toMatchObject({ type: 'AUDIO', role: 'USER', interactive: true });
    expect(f.sent[5]!.contentStart!.audioInputConfiguration.sampleRateHertz).toBe(16000);
    f.end();
  });

  it('sends turn detection (endpointing) config only when set', async () => {
    const { f, session } = setup();
    await session.start({ systemPrompt: 'sys', tools: [] });
    await tick();
    expect(f.sent[0]!.sessionStart!.turnDetectionConfiguration).toBeUndefined();
    f.end();
    const f2 = fakeClient();
    const s2 = new NovaSonicSession(f2.client, { modelId: 'm', inputSampleRate: 16000, outputSampleRate: 24000, voiceId: 'matthew', endpointingSensitivity: 'HIGH' }, { onClose: () => undefined } as unknown as NovaHandlers, createLogger('silent', 'test'));
    await s2.start({ systemPrompt: 'sys', tools: [] });
    await tick();
    expect(f2.sent[0]!.sessionStart!.turnDetectionConfiguration).toEqual({ endpointingSensitivity: 'HIGH' });
    f2.end();
  });

  it('a FINAL transcript supersedes the speculative copy; audio, interruptions and turn ends are surfaced', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: [] });
    const u = (id: string, role: string, type: string, stage?: string) =>
      f.respond({ contentStart: { contentId: id, type, role, additionalModelFields: stage ? JSON.stringify({ generationStage: stage }) : undefined } });

    u('c1', 'USER', 'TEXT', 'FINAL');
    f.respond({ textOutput: { contentId: 'c1', role: 'USER', content: 'my income is 1800' } });
    u('c2', 'ASSISTANT', 'TEXT', 'SPECULATIVE');
    f.respond({ textOutput: { contentId: 'c2', role: 'ASSISTANT', content: 'draft reply' } });
    u('c3', 'ASSISTANT', 'TEXT', 'FINAL');
    f.respond({ textOutput: { contentId: 'c3', role: 'ASSISTANT', content: 'Thanks for sharing.' } });
    u('c4', 'ASSISTANT', 'AUDIO');
    f.respond({ audioOutput: { contentId: 'c4', content: Buffer.alloc(100).toString('base64') } });
    f.respond({ contentEnd: { contentId: 'c4', type: 'AUDIO', stopReason: 'END_TURN' } });
    f.respond({ textOutput: { contentId: 'c9', role: 'ASSISTANT', content: '{ "interrupted" : true }' } });
    await tick();

    expect(got.text).toEqual([
      { role: 'USER', text: 'my income is 1800', stage: 'FINAL' },
      { role: 'ASSISTANT', text: 'Thanks for sharing.', stage: 'FINAL' },
    ]);
    expect(got.audio).toBe(100);
    expect(got.turnEnds).toBe(1);
    expect(got.interrupted).toBe(1);
    f.end();
  });

  it('Nova 2 Sonic sends assistant text only as SPECULATIVE: it is committed at turn end, labelled, and in order', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: [] });
    const text = (id: string, role: string, content: string, stage?: string) => {
      f.respond({ contentStart: { contentId: id, type: 'TEXT', role, additionalModelFields: stage ? JSON.stringify({ generationStage: stage }) : undefined } });
      f.respond({ textOutput: { contentId: id, role, content } });
      f.respond({ contentEnd: { contentId: id, type: 'TEXT', stopReason: 'PARTIAL_TURN' } });
    };
    text('t1', 'ASSISTANT', 'Hi, am I speaking with Sam?', 'SPECULATIVE');
    f.respond({ contentStart: { contentId: 'a1', type: 'AUDIO', role: 'ASSISTANT' } });
    f.respond({ contentEnd: { contentId: 'a1', type: 'AUDIO', stopReason: 'END_TURN' } });
    text('u1', 'USER', 'Yes it is', 'FINAL');
    text('t2', 'ASSISTANT', 'What is your monthly income?', 'SPECULATIVE');
    text('u2', 'USER', 'wait, one second'); // customer talks over: pending assistant text must be committed first
    await tick();
    expect(got.text).toEqual([
      { role: 'ASSISTANT', text: 'Hi, am I speaking with Sam?', stage: 'SPECULATIVE' },
      { role: 'USER', text: 'Yes it is', stage: 'FINAL' },
      { role: 'ASSISTANT', text: 'What is your monthly income?', stage: 'SPECULATIVE' },
      { role: 'USER', text: 'wait, one second', stage: 'FINAL' },
    ]);
    f.end();
  });

  it('an interrupted turn is committed with stage INTERRUPTED', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: [] });
    f.respond({ contentStart: { contentId: 't1', type: 'TEXT', role: 'ASSISTANT', additionalModelFields: '{"generationStage":"SPECULATIVE"}' } });
    f.respond({ textOutput: { contentId: 't1', role: 'ASSISTANT', content: 'Let me explain the whole process in detail' } });
    f.respond({ textOutput: { contentId: 'x', role: 'ASSISTANT', content: '{ "interrupted" : true }' } });
    await tick();
    expect(got.text).toEqual([{ role: 'ASSISTANT', text: 'Let me explain the whole process in detail', stage: 'INTERRUPTED' }]);
    expect(got.interrupted).toBe(1);
    f.end();
  });

  it('delivers tool calls on TOOL contentEnd and sends results back in the TOOL protocol', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: NOVA_TOOLS });
    f.respond({ contentStart: { contentId: 't1', type: 'TOOL', role: 'TOOL' } });
    f.respond({ toolUse: { contentId: 't1', toolUseId: 'u-1', toolName: 'record_customer_information', content: '{"field":"monthly_income","value":"1800"}' } });
    f.respond({ contentEnd: { contentId: 't1', type: 'TOOL', stopReason: 'TOOL_USE' } });
    await tick();
    expect(got.tools).toEqual([{ toolUseId: 'u-1', name: 'record_customer_information', input: { field: 'monthly_income', value: '1800' } }]);

    session.sendToolResult('u-1', { ok: true });
    await tick();
    const tail = names(f.sent).slice(-3);
    expect(tail).toEqual(['contentStart', 'toolResult', 'contentEnd']);
    expect(f.sent.at(-3)!.contentStart).toMatchObject({ type: 'TOOL', role: 'TOOL', toolResultInputConfiguration: { toolUseId: 'u-1' } });
    expect(JSON.parse(f.sent.at(-2)!.toolResult!.content)).toEqual({ ok: true });
    f.end();
  });

  it('closes gracefully: contentEnd -> promptEnd -> sessionEnd, then onClose', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: [] });
    const closing = session.close();
    f.end();
    await closing;
    await tick();
    expect(names(f.sent).slice(-3)).toEqual(['contentEnd', 'promptEnd', 'sessionEnd']);
    expect(got.closed).toBe(true);
  });

  it('reports model stream exceptions via onError, then closes', async () => {
    const { f, got, session } = setup();
    await session.start({ systemPrompt: 's', tools: [] });
    f.raw({ throttlingException: { message: 'Too many requests' } });
    await tick();
    expect(got.errors).toHaveLength(1);
    expect(got.errors[0]!.message).toMatch(/throttlingException/);
    expect(got.closed).toBe(true);
  });
});
