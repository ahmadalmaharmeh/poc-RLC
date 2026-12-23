import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError, notFound } from '../errors.js';
import { TAGS } from '../openapi.js';
import type { OpsDeps } from '../ops-api.js';
import { AuditEvent, CallDetail, CallNowBody, CallNowResult, CallQuery, CallSummary, IdParams, TranscriptLine, errors } from '../schemas.js';

const LIVE = new Set(['initiated', 'ringing', 'in_progress']);

/** Placing real calls and inspecting everything that happened on them. */
export const callRoutes = (d: OpsDeps): FastifyPluginAsyncZod => async (app) => {
  app.post('/calls', {
    schema: {
      tags: [TAGS.calls], summary: 'Call a lead now (step 8): places a REAL phone call',
      description: [
        'Places the call immediately through Twilio; **no worker is needed**. The lead\'s phone rings within a few seconds.',
        '',
        '- The campaign\'s calling window (in the lead\'s timezone) and concurrency limit are enforced. If either blocks the call, you get `422 call_not_placed` and **nothing is dialled later**.',
        '- `doNotCall` leads are refused.',
        '- `409 call_in_progress` means this lead is already being dialled in this campaign.',
        '',
        'Then poll `GET /v1/calls/{callSessionId}` to follow the status, the transcript and any routing or transfer.',
      ].join('\n'),
      body: CallNowBody,
      response: { 202: CallNowResult, ...errors(400, 401, 404, 409, 422) },
    },
  }, async (req, reply) => {
    const { leadId, campaignId } = req.body;
    const [campaign, lead] = await Promise.all([d.ops.getCampaign(d.pool, campaignId), d.ops.getLead(d.pool, leadId)]);
    if (!campaign) throw notFound('campaign');
    if (!lead) throw notFound('lead');
    if (campaign.status !== 'active') throw new HttpError(422, 'campaign_not_active', `campaign is ${campaign.status}`);
    if (lead.doNotCall) throw new HttpError(422, 'do_not_call', 'this lead is marked do-not-call');

    // Temporal: a manual-mode workflow places the call (one attempt, never retried later). Legacy: direct dispatch.
    const r = await d.orchestrator.callNow({ campaignId, leadId });
    switch (r.status) {
      case 'placed':
        req.log.info({ callSessionId: r.callSessionId, leadId, workflowId: r.workflowId }, 'manual call placed via ops api');
        return reply.code(202).send({
          status: 'placed', callSessionId: r.callSessionId, twilioCallSid: r.twilioCallSid ?? '', queueItemId: r.queueItemId,
          workflowId: r.workflowId, temporalUiUrl: r.workflowId ? `${d.cfg.TEMPORAL_UI_URL.replace(/\/$/, '')}/namespaces/${d.cfg.TEMPORAL_NAMESPACE}/workflows/${r.workflowId}` : null,
          next: `GET /v1/calls/${r.callSessionId}`,
        });
      case 'busy':
        throw new HttpError(409, 'call_in_progress', 'this lead is already being dialled (or a workflow is managing it) in this campaign', {
          reason: r.reason, queueItemId: r.queueItemId, workflowId: r.workflowId,
        });
      case 'not_placed':
        throw new HttpError(422, 'call_not_placed', `not placed: ${r.reason.replaceAll('_', ' ')}`, {
          reason: r.reason, queueItemId: r.queueItemId, leadTimezone: lead.timezone,
          callingWindow: (campaign.policy as { callingWindow?: unknown }).callingWindow, ...r.details,
        });
    }
  });

  app.get('/calls', {
    schema: { tags: [TAGS.calls], summary: 'List calls (newest first)', querystring: CallQuery, response: { 200: z.array(CallSummary), ...errors(400, 401) } },
  }, async (req) => d.ops.listCalls(d.pool, req.query));

  app.get('/calls/:id', {
    schema: {
      tags: [TAGS.calls], summary: 'Everything about a call (step 9): status, transcript, collected data, routing',
      description: [
        'Poll this while the call is live. `transcript` fills turn by turn.',
        '',
        '- `collectedInformation`: the validated facts the AI recorded.',
        '- `routingDecisions`: every routing decision with the rule trace and the transfer status (`decided` → `transferring` → `connected` / `buyer_no_answer`).',
        '- `finalized`: the call is fully closed. `outcome` is then set to `transferred`, `callback_requested` or `call_completed`.',
      ].join('\n'),
      params: IdParams, response: { 200: CallDetail, ...errors(401, 404) },
    },
  }, async (req) => {
    const call = await d.ops.getCall(d.pool, req.params.id);
    if (!call) throw notFound('call');
    const [transcript, routingDecisions, followUps] = await Promise.all([
      d.ops.transcript(d.pool, call.id), d.ops.routingDecisions(d.pool, call.id), d.ops.followUps(d.pool, call.id),
    ]);
    return { ...call, transcript, routingDecisions, followUps };
  });

  app.get('/calls/:id/transcript', {
    schema: { tags: [TAGS.calls], summary: 'Transcript only', params: IdParams, response: { 200: z.array(TranscriptLine), ...errors(401, 404) } },
  }, async (req) => {
    if (!(await d.ops.getCall(d.pool, req.params.id))) throw notFound('call');
    return d.ops.transcript(d.pool, req.params.id);
  });

  app.get('/calls/:id/events', {
    schema: {
      tags: [TAGS.calls], summary: 'Audit trail of a call',
      description: 'Every state change in order: dispatch, status transitions, routing decisions, finalization.',
      params: IdParams, response: { 200: z.array(AuditEvent), ...errors(401, 404) },
    },
  }, async (req) => {
    if (!(await d.ops.getCall(d.pool, req.params.id))) throw notFound('call');
    return d.ops.auditEvents(d.pool, req.params.id);
  });

  app.post('/calls/:id/hangup', {
    schema: {
      tags: [TAGS.calls], summary: 'End a live call (step 10)',
      description: 'Asks Twilio to complete the call. Final status, transcript and outcome arrive through the normal webhooks a moment later.',
      params: IdParams,
      response: { 202: z.object({ status: z.literal('hangup_requested'), callSessionId: z.uuid() }), ...errors(401, 404, 409) },
    },
  }, async (req, reply) => {
    const call = await d.ops.getCall(d.pool, req.params.id);
    if (!call) throw notFound('call');
    if (!call.twilioCallSid || !LIVE.has(call.status)) throw new HttpError(409, 'call_not_live', `call is ${call.status}`);
    await d.telephony.hangup(call.twilioCallSid);
    return reply.code(202).send({ status: 'hangup_requested', callSessionId: call.id });
  });
};
