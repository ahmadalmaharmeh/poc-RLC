import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import twilio from 'twilio';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import type { JobPublisher } from '../../infra/queue/jobs.js';
import type { Pool } from '../../db/pool.js';
import type { PostCallPipeline } from '../orchestration/post-call.pipeline.js';
import type { RecordingRepository } from '../recording/recording.repository.js';
import type { CallSessionRepository } from '../calls/call-session.repository.js';
import type { RoutingService } from '../routing/routing.service.js';
import { signStreamToken } from './stream-token.js';
import { mapTwilioStatus } from './telephony.js';
import type { CallStatusService } from './call-status.service.js';

export interface WebhookDeps {
  cfg: AppConfig;
  pool: Pool;
  sessions: CallSessionRepository;
  statusService: CallStatusService;
  routing: RoutingService;
  recordings: RecordingRepository;
  publisher: JobPublisher;
  postCall: PostCallPipeline;
}

const sessionQuery = z.object({ callSessionId: z.uuid() });

/** OpenAPI docs only: these routes are called by Twilio (form-encoded, signed), so no schema validation is attached. */
const doc = (summary: string, description: string) => ({
  schema: { tags: ['Twilio webhooks'], summary, description: `${description}\n\nRequires a valid \`X-Twilio-Signature\` for \`PUBLIC_BASE_URL\` + path, so any other caller gets **403**.` },
});

/** Rejects any request not signed by Twilio for exactly this URL + body. */
function twilioSignatureGuard(cfg: AppConfig) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const signature = req.headers['x-twilio-signature'];
    const url = `${cfg.PUBLIC_BASE_URL.replace(/\/$/, '')}${req.raw.url}`;
    const ok = typeof signature === 'string' && twilio.validateRequest(cfg.TWILIO_AUTH_TOKEN, signature, url, (req.body ?? {}) as Record<string, string>);
    if (!ok) {
      req.log.warn({ url }, 'invalid twilio signature');
      return reply.code(403).send({ error: 'invalid signature' });
    }
  };
}

export function registerTwilioWebhooks(app: FastifyInstance, d: WebhookDeps): void {
  const guard = twilioSignatureGuard(d.cfg);
  const wsBase = d.cfg.PUBLIC_BASE_URL.replace(/^http/, 'ws').replace(/\/$/, '');

  // Fetched by Twilio when the callee answers: connect the call to our media stream.
  app.post('/twilio/voice', { preHandler: guard, ...doc('Call answered → TwiML', 'Twilio fetches this when the lead answers. It returns `<Connect><Stream>` to `wss://…/twilio/media` with a signed, short-lived stream token. That WebSocket carries the bidirectional audio between Twilio and Nova Sonic.') }, async (req, reply) => {
    const q = sessionQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'callSessionId required' });
    const session = await d.sessions.getById(d.pool, q.data.callSessionId);
    if (!session || session.finalizedAt) return reply.code(404).send({ error: 'unknown session' });

    const vr = new twilio.twiml.VoiceResponse();
    const stream = vr.connect().stream({ url: `${wsBase}/twilio/media` });
    stream.parameter({ name: 'callSessionId', value: session.id });
    stream.parameter({ name: 'token', value: signStreamToken(d.cfg.STREAM_TOKEN_SECRET, session.id) });
    return reply.type('text/xml').send(vr.toString());
  });

  const statusBody = z.object({
    CallSid: z.string(),
    CallStatus: z.string(),
    CallDuration: z.string().optional(),
    SequenceNumber: z.string().optional(),
  });
  app.post('/twilio/status', { preHandler: guard, ...doc('Call status callback', 'initiated, ringing, answered, completed, busy, no-answer, failed. Events are de-duplicated and applied through a monotonic state machine, then trigger finalization.') }, async (req, reply) => {
    const q = sessionQuery.safeParse(req.query);
    const b = statusBody.safeParse(req.body);
    if (!q.success || !b.success) return reply.code(400).send({ error: 'bad request' });
    const status = mapTwilioStatus(b.data.CallStatus);
    if (!status) return reply.code(200).send({ ignored: true });
    const result = await d.statusService.apply({
      callSessionId: q.data.callSessionId,
      callSid: b.data.CallSid,
      status,
      eventKey: `${b.data.CallSid}:${b.data.CallStatus}:${b.data.SequenceNumber ?? '0'}`,
      durationSeconds: b.data.CallDuration ? Number(b.data.CallDuration) : null,
    });
    return reply.code(200).send({ result });
  });

  // <Dial action>: Twilio reports how the transfer to the buyer ended. Called when the bridged leg finishes.
  const dialBody = z.object({ DialCallStatus: z.string(), DialCallDuration: z.string().optional() });
  app.post('/twilio/dial-status', { preHandler: guard, ...doc('Live transfer outcome', 'The `<Dial>` action callback after a transfer to a buyer. It marks the routing decision `connected` or `buyer_no_answer`.') }, async (req, reply) => {
    const q = z.object({ callSessionId: z.uuid(), decisionId: z.uuid() }).safeParse(req.query);
    const b = dialBody.safeParse(req.body);
    if (!q.success || !b.success) return reply.code(400).send({ error: 'bad request' });
    const connected = b.data.DialCallStatus === 'completed' || b.data.DialCallStatus === 'answered';
    await d.routing.markStatus(q.data.decisionId, connected ? 'connected' : 'buyer_no_answer');
    const vr = new twilio.twiml.VoiceResponse();
    if (!connected) vr.say('Sorry, our specialist is not available right now. They will call you back soon. Goodbye.');
    vr.hangup();
    return reply.type('text/xml').send(vr.toString());
  });

  const recordingBody = z.object({
    RecordingSid: z.string(),
    RecordingStatus: z.string(),
    RecordingUrl: z.url().optional(),
    RecordingDuration: z.string().optional(),
    RecordingStartTime: z.string().optional(),
    RecordingChannels: z.string().optional(),
  });
  if (!d.cfg.POST_CALL_ENABLED && !d.cfg.RECORDING_ENABLED) return;
  app.post('/twilio/recording', {
    preHandler: guard,
    ...doc('Recording ready', 'Twilio calls this when a call recording is complete. The audio is then archived to S3/MinIO by a Temporal workflow (RECORDING_ENABLED=true).'),
  }, async (req, reply) => {
    const q = sessionQuery.safeParse(req.query);
    const b = recordingBody.safeParse(req.body);
    if (!q.success || !b.success) return reply.code(400).send({ error: 'bad request' });
    if (b.data.RecordingStatus !== 'completed' || !b.data.RecordingUrl) return reply.code(200).send({ ignored: true });

    const startedAt = b.data.RecordingStartTime ? new Date(b.data.RecordingStartTime) : null;
    // Upsert + workflow start are both idempotent, so Twilio retries / duplicate callbacks are harmless.
    await d.recordings.upsertPending(d.pool, {
      callSessionId: q.data.callSessionId,
      sid: b.data.RecordingSid,
      sourceUrl: b.data.RecordingUrl,
      durationSeconds: b.data.RecordingDuration ? Number(b.data.RecordingDuration) : null,
      startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt : null,
      channels: b.data.RecordingChannels ? Number(b.data.RecordingChannels) : null,
    });
    if (d.cfg.RECORDING_ENABLED) {
      await d.postCall.recordingCompleted({ recordingSid: b.data.RecordingSid, callSessionId: q.data.callSessionId });
    } else {
      await d.publisher.publish('recording', { type: 'recording', callSessionId: q.data.callSessionId, recordingSid: b.data.RecordingSid });
    }
    return reply.code(200).send({ queued: true });
  });
}
