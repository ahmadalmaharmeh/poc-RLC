import { describe, expect, it } from 'vitest';
import { callAnalysisJsonSchema, callAnalysisSchema } from '../../src/modules/analysis/schema.js';
import { ConversationContext } from '../../src/modules/nova/conversation-context.js';
import { ToolExecutor } from '../../src/modules/nova/tools.js';
import { buildSystemPrompt, unknownPlaceholders } from '../../src/modules/nova/prompt-builder.js';
import { defaultVoiceFor, voiceMatchesGender } from '../../src/modules/nova/voices.js';
import { isWithinCallingWindow, nextAttemptAt, parsePolicy } from '../../src/modules/scheduler/campaign-policy.js';
import { signStreamToken, verifyStreamToken } from '../../src/modules/telephony/stream-token.js';
import { canTransition } from '../../src/domain/types.js';
import { AsyncQueue } from '../../src/shared/async-queue.js';
import { isTransientError, NonRetryableError } from '../../src/shared/errors.js';
import type { Lead } from '../../src/domain/types.js';

const lead = { firstName: 'Sam', rejectionReason: 'income too low' } as Lead;

describe('stream token', () => {
  it('verifies for the same session, rejects tampering and expiry', () => {
    const t = signStreamToken('s'.repeat(20), 'sess-1', 60, 1_000_000);
    expect(verifyStreamToken('s'.repeat(20), 'sess-1', t, 1_000_000)).toBe(true);
    expect(verifyStreamToken('s'.repeat(20), 'sess-2', t, 1_000_000)).toBe(false);
    expect(verifyStreamToken('x'.repeat(20), 'sess-1', t, 1_000_000)).toBe(false);
    expect(verifyStreamToken('s'.repeat(20), 'sess-1', t, 1_000_000 + 61_000)).toBe(false);
    expect(verifyStreamToken('s'.repeat(20), 'sess-1', 'garbage', 1_000_000)).toBe(false);
  });
});

describe('call status transitions', () => {
  it('only moves forward', () => {
    expect(canTransition('initiated', 'ringing')).toBe(true);
    expect(canTransition('in_progress', 'ringing')).toBe(false);
    expect(canTransition('completed', 'in_progress')).toBe(false);
    expect(canTransition('completed', 'failed')).toBe(false); // terminal states never change
  });
});

describe('campaign policy', () => {
  const policy = parsePolicy({ maxAttempts: 3, retryBackoffMinutes: [30, 240] });
  const now = new Date('2026-01-01T12:00:00Z');
  it('computes backoff and exhausts at maxAttempts', () => {
    expect(nextAttemptAt(policy, 1, now)?.toISOString()).toBe('2026-01-01T12:30:00.000Z');
    expect(nextAttemptAt(policy, 2, now)?.toISOString()).toBe('2026-01-01T16:00:00.000Z');
    expect(nextAttemptAt(policy, 3, now)).toBeNull();
  });
  it('evaluates the calling window in the lead timezone', () => {
    const w = { startHour: 9, endHour: 20 };
    expect(isWithinCallingWindow(new Date('2026-01-01T12:00:00Z'), 'UTC', w)).toBe(true);
    expect(isWithinCallingWindow(new Date('2026-01-01T12:00:00Z'), 'Asia/Tokyo', w)).toBe(false); // 21:00 local
    expect(isWithinCallingWindow(new Date('2026-01-01T12:00:00Z'), 'Not/AZone', w)).toBe(true); // falls back to UTC
  });
});

describe('tool executor (model output is untrusted)', () => {
  const mk = () => new ToolExecutor(new ConversationContext(lead));
  it('rejects unknown tools and invalid arguments', async () => {
    const t = mk();
    expect((await t.execute('delete_lead', {})).result.ok).toBe(false);
    expect((await t.execute('record_customer_information', { field: 'is_admin', value: 'true' })).result.ok).toBe(false);
    expect((await t.execute('record_customer_information', { field: 'monthly_income', value: 'lots' })).result.ok).toBe(false);
  });
  it('normalises values, returns next_step and drives the phase machine', async () => {
    const ctx = new ConversationContext(lead);
    const t = new ToolExecutor(ctx);
    expect((await t.execute('confirm_identity', { is_correct_person: true })).result.next_step).toMatch(/monthly income/);
    ctx.noteUserTurn(); // "eighteen hundred"
    const r = await t.execute('record_customer_information', { field: 'monthly_income', value: '$1,800' });
    expect(r.collectedPatch).toEqual({ monthly_income: 1800 });
    expect(String(r.result.next_step)).toMatch(/ask ONLY that[\s\S]*income_confirmed/);
    ctx.noteUserTurn(); // "yes, correct"
    const c = await t.execute('record_customer_information', { field: 'income_confirmed', value: 'yes' });
    expect(String(c.result.next_step)).toMatch(/proof/);
    ctx.noteUserTurn(); // "yes, I have a payslip"
    const p = await t.execute('record_customer_information', { field: 'proof_available', value: 'Yes' });
    expect(p.collectedPatch).toEqual({ proof_available: true });
    expect(String(p.result.next_step)).toMatch(/end_call/);
    expect(String(p.result.next_step)).toMatch(/anything else/);
  });
  it('never records proof from an answer to a different question (the income "yes")', async () => {
    const ctx = new ConversationContext(lead);
    const t = new ToolExecutor(ctx);
    await t.execute('confirm_identity', { is_correct_person: true });
    ctx.noteUserTurn();
    await t.execute('record_customer_information', { field: 'monthly_income', value: '1000' });
    // proof before the income was even confirmed
    expect((await t.execute('record_customer_information', { field: 'proof_available', value: 'yes' })).result).toMatchObject({ ok: false, error: 'proof_question_not_answered_yet' });
    ctx.noteUserTurn(); // "yes yes correct"
    await t.execute('record_customer_information', { field: 'income_confirmed', value: 'yes' });
    // same customer turn reused as the proof answer -> refused, model is told to ask
    const reused = await t.execute('record_customer_information', { field: 'proof_available', value: 'yes' });
    expect(reused.result).toMatchObject({ ok: false, error: 'proof_question_not_answered_yet' });
    expect(reused.collectedPatch).toBeUndefined();
    expect(String(reused.result.next_step)).toMatch(/Ask it now/);
    ctx.noteUserTurn(); // real answer to the proof question
    expect((await t.execute('record_customer_information', { field: 'proof_available', value: 'yes' })).collectedPatch).toEqual({ proof_available: true });
  });
  it('a rejected read-back withdraws the mis-heard income', async () => {
    const ctx = new ConversationContext(lead);
    const t = new ToolExecutor(ctx);
    await t.execute('confirm_identity', { is_correct_person: true });
    await t.execute('record_customer_information', { field: 'monthly_income', value: '18000' });
    const no = await t.execute('record_customer_information', { field: 'income_confirmed', value: 'no' });
    expect(no.collectedPatch).toEqual({ income_confirmed: false, monthly_income: null });
    expect(ctx.collected['monthly_income']).toBeUndefined();
    expect(ctx.phase).toBe('discovery');
  });
  it('wrong person => no details disclosed, call ends', async () => {
    const r = (await mk().execute('confirm_identity', { is_correct_person: false }));
    expect(String(r.result.next_step)).toMatch(/wrong_person/);
  });
  it('end_call surfaces a hang-up request', async () => {
    expect((await mk().execute('end_call', { reason: 'completed' })).endCall).toEqual({ reason: 'completed' });
  });
});

describe('prompt builder', () => {
  const agent = { name: 'Adam', gender: 'male' as const, persona: 'I am {{agent_name}}, calm and brief. {{unknown}}' };

  it('layers identity -> persona -> campaign instructions -> voice style -> guardrails', () => {
    const p = buildSystemPrompt({ agent, instructions: 'Call {{first_name}} about {{rejection_reason}}.', lead });
    expect(p).toContain('Your name is Adam. You are a male AI assistant');
    expect(p).toContain('I am Adam, calm and brief.');
    expect(p).toContain('# This campaign\nCall Sam about income too low.');
    expect(p).toContain('You are an AI assistant');
    const order = ['# Who you are', 'I am Adam', '# This campaign', '# How you speak', '# Non-negotiable rules'].map((s) => p.indexOf(s));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('omits the campaign section when there are no instructions', () => {
    const p = buildSystemPrompt({ agent: { ...agent, gender: 'female', name: 'Lina' }, instructions: '   ', lead });
    expect(p).not.toContain('# This campaign');
    expect(p).toContain('Your name is Lina. You are a female AI assistant');
  });

  it('flags unknown placeholders', () => {
    expect(unknownPlaceholders('Hi {{first_name}} {{ firstname }} {{agent_name}} {{x}} {{x}}')).toEqual(['firstname', 'x']);
  });
});

describe('voices', () => {
  it('match their gender and default per gender', () => {
    expect(defaultVoiceFor('male')).toBe('matthew');
    expect(defaultVoiceFor('female')).toBe('tiffany');
    expect(voiceMatchesGender('amy', 'female')).toBe(true);
    expect(voiceMatchesGender('matthew', 'female')).toBe(false);
  });
});

describe('analysis schema', () => {
  it('generates a JSON schema usable as a Bedrock tool input schema', () => {
    const s = callAnalysisJsonSchema as { type: string; properties: Record<string, unknown>; required: string[] };
    expect(s.type).toBe('object');
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(['call_outcome', 'extracted_information', 'evidence', 'summary']));
    expect(s.required).toContain('recommended_next_action');
  });
  it('rejects out-of-contract model output', () => {
    expect(callAnalysisSchema.safeParse({ call_outcome: 'approved' }).success).toBe(false);
  });
});

describe('AsyncQueue', () => {
  it('delivers in order, drops oldest droppable when full, and ends on close', async () => {
    const q = new AsyncQueue<{ n: number; audio: boolean }>(2, (x) => x.audio);
    q.push({ n: 1, audio: true });
    q.push({ n: 2, audio: true });
    q.push({ n: 3, audio: true }); // evicts n=1
    q.close();
    const got: number[] = [];
    for await (const x of q) got.push(x.n);
    expect(got).toEqual([2, 3]);
    expect(q.dropped).toBe(1);
  });
  it('wakes a waiting consumer', async () => {
    const q = new AsyncQueue<number>();
    const it = q[Symbol.asyncIterator]();
    const p = it.next();
    q.push(7);
    expect((await p).value).toBe(7);
  });
});

describe('error classification', () => {
  it('treats throttling as transient and NonRetryable as terminal', () => {
    expect(isTransientError(Object.assign(new Error('x'), { name: 'ThrottlingException' }))).toBe(true);
    expect(isTransientError({ $metadata: { httpStatusCode: 503 } })).toBe(true);
    expect(isTransientError(new NonRetryableError('x'))).toBe(false);
    expect(isTransientError(new Error('boom'))).toBe(false);
  });
});

import { TranscriptCollector } from '../../src/modules/transcript/transcript-collector.js';

describe('TranscriptCollector', () => {
  const mk = () => {
    const rows: { sequence: number; speaker: string; text: string; stage: string }[] = [];
    const repo = {
      insert: async (_db: unknown, _id: string, l: { sequence: number; speaker: string; text: string; stage: string }) => void rows.push({ sequence: l.sequence, speaker: l.speaker, text: l.text, stage: l.stage }),
      update: async (_db: unknown, _id: string, seq: number, p: { text: string; stage: string }) => {
        const r = rows.find((x) => x.sequence === seq)!;
        r.text = p.text;
        r.stage = p.stage;
      },
    };
    const c = new TranscriptCollector('s', repo as never, {} as never, { error() {} } as never);
    return { c, rows };
  };

  it('merges a late FINAL copy into the stored SPECULATIVE line instead of duplicating it', async () => {
    const { c, rows } = mk();
    c.add('ASSISTANT', 'Hello, this is Sara.', 'SPECULATIVE');
    c.add('ASSISTANT', 'Hello, this is Sara.', 'FINAL');
    expect(await c.flush()).toBe('complete');
    expect(rows).toEqual([{ sequence: 1, speaker: 'ASSISTANT', text: 'Hello, this is Sara.', stage: 'FINAL' }]);
  });

  it('keeps distinct turns and does not merge across speakers', async () => {
    const { c, rows } = mk();
    c.add('ASSISTANT', 'Are you Sam?', 'SPECULATIVE');
    c.add('USER', 'yes', 'FINAL');
    c.add('ASSISTANT', 'Great, what is your income?', 'SPECULATIVE');
    await c.flush();
    expect(rows.map((r) => r.sequence)).toEqual([1, 2, 3]);
  });

  it('a truncated FINAL (customer interrupted) still merges and wins', async () => {
    const { c, rows } = mk();
    c.add('ASSISTANT', 'Let me explain the whole process in detail', 'INTERRUPTED');
    c.add('ASSISTANT', 'Let me explain the whole', 'FINAL');
    await c.flush();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ text: 'Let me explain the whole', stage: 'FINAL' });
  });

  it('ignores blank text', async () => {
    const { c, rows } = mk();
    c.add('USER', '   ');
    await c.flush();
    expect(rows).toHaveLength(0);
  });
});
