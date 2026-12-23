import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError, notFound } from '../errors.js';
import { TAGS } from '../openapi.js';
import type { OpsDeps } from '../ops-api.js';
import { CallInsights, CallRecording, IdParams, errors } from '../schemas.js';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Recording playback + AI call insights for one call. */
export const postCallRoutes = (d: OpsDeps): FastifyPluginAsyncZod => async (app) => {
  const requireCall = async (id: string) => {
    const call = await d.ops.getCall(d.pool, id);
    if (!call) throw notFound('call');
    return call;
  };

  app.get('/calls/:id/recording', {
    schema: {
      tags: [TAGS.calls], summary: 'Call recording: status and a signed playback link',
      description: [
        'Recordings are archived from Twilio to our own bucket (S3, or MinIO locally) by a Temporal workflow.',
        '',
        '- `stored`: `playbackUrl` streams the audio (HTTP Range supported, so seeking is instant) and `downloadUrl` saves it.',
        '- Links are signed and expire (`expiresAt`, RECORDING_URL_TTL_SECONDS). Fetch this endpoint again for a fresh link.',
        '- `pending`: Twilio finished; archiving is in progress (Twilio can take a minute to publish the media).',
        '- `not_recorded`: the campaign has `recordCalls` off, RECORDING_ENABLED was off, or the call never connected.',
      ].join('\n'),
      params: IdParams, response: { 200: CallRecording, ...errors(401, 404) },
    },
  }, async (req) => {
    await requireCall(req.params.id);
    const rec = await d.recordings.latestForSession(d.pool, req.params.id);
    const base = { recordingEnabled: d.postCall.recordingEnabled };
    if (!rec) {
      return {
        ...base, status: 'not_recorded' as const, recordingId: null, durationSeconds: null, channels: null, sizeBytes: null, contentType: null,
        startedAt: null, storedAt: null, attempts: 0, error: null, playbackUrl: null, downloadUrl: null, expiresAt: null,
      };
    }
    const playable = rec.status === 'stored' && d.store != null;
    const play = playable ? d.signer.sign(rec.id) : null;
    const dl = playable ? d.signer.sign(rec.id, { download: true }) : null;
    return {
      ...base, status: rec.status, recordingId: rec.id, durationSeconds: rec.durationSeconds, channels: rec.channels, sizeBytes: rec.sizeBytes,
      contentType: rec.contentType, startedAt: iso(rec.startedAt), storedAt: iso(rec.storedAt), attempts: rec.attempts,
      error: rec.status === 'stored' ? null : rec.errorMessage,
      playbackUrl: play?.url ?? null, downloadUrl: dl?.url ?? null, expiresAt: iso(play?.expiresAt ?? null),
    };
  });

  app.post('/calls/:id/recording/retry', {
    schema: {
      tags: [TAGS.calls], summary: 'Retry archiving a failed recording',
      params: IdParams,
      response: { 202: z.object({ status: z.enum(['started', 'already_running']) }), ...errors(401, 404, 409) },
    },
  }, async (req, reply) => {
    await requireCall(req.params.id);
    if (!d.postCall.recordingEnabled) throw new HttpError(409, 'recording_disabled', 'RECORDING_ENABLED is false on this server');
    const rec = await d.recordings.latestForSession(d.pool, req.params.id);
    if (!rec) throw new HttpError(409, 'not_recorded', 'this call has no recording');
    if (rec.status === 'stored') throw new HttpError(409, 'already_stored', 'the recording is already archived');
    const status = await d.postCall.rearchive({ recordingSid: rec.sid, callSessionId: rec.callSessionId });
    return reply.code(202).send({ status });
  });

  app.get('/calls/:id/insights', {
    schema: {
      tags: [TAGS.calls], summary: 'AI call insights: summary, sentiment, facts with evidence, next actions, agent scorecard',
      description: [
        'Produced by Claude after the call is finalized (CALL_INSIGHTS_ENABLED=true), as a Temporal workflow with retries.',
        '',
        '- Every quote is checked against the transcript; quotes that cannot be found are removed and listed in `validationFlags`.',
        '- `overallScore` is the mean of the scorecard, computed by the server (not by the model).',
        '- Insights are read-only intelligence: they never change the lead, the queue or routing.',
      ].join('\n'),
      params: IdParams, response: { 200: CallInsights, ...errors(401, 404) },
    },
  }, async (req) => {
    await requireCall(req.params.id);
    const row = await d.insightsRepo.get(d.pool, req.params.id);
    const insightsEnabled = d.postCall.insightsEnabled;
    if (!row) {
      return {
        status: 'not_analyzed' as const, modelId: null, promptVersion: null, overallScore: null, insights: null, validationFlags: [],
        skipReason: null, error: null, attempts: 0, usage: { inputTokens: null, outputTokens: null, latencyMs: null },
        analyzedAt: null, updatedAt: null, insightsEnabled,
      };
    }
    return {
      status: row.status, modelId: row.modelId, promptVersion: row.promptVersion, overallScore: row.overallScore, insights: row.insights,
      validationFlags: row.validationFlags, skipReason: row.skipReason, error: row.status === 'failed' ? row.errorMessage : null,
      attempts: row.attempts, usage: row.usage, analyzedAt: iso(row.analyzedAt), updatedAt: iso(row.updatedAt), insightsEnabled,
    };
  });

  app.post('/calls/:id/insights/reanalyze', {
    schema: {
      tags: [TAGS.calls], summary: 'Run the AI analysis again (e.g. after a failure, or with a newer prompt)',
      description: 'Starts a new insights workflow for this call. The previous result stays visible until the new one completes.',
      params: IdParams,
      response: { 202: z.object({ status: z.enum(['started', 'already_running']) }), ...errors(401, 404, 409) },
    },
  }, async (req, reply) => {
    const call = await requireCall(req.params.id);
    if (!d.postCall.insightsEnabled) throw new HttpError(409, 'insights_disabled', 'CALL_INSIGHTS_ENABLED is false on this server');
    if (!call.finalized) throw new HttpError(409, 'call_not_finalized', 'the call is still in progress');
    const status = await d.postCall.reanalyze(call.id);
    return reply.code(202).send({ status });
  });
};
