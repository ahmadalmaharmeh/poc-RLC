import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError, notFound } from '../errors.js';
import { TAGS } from '../openapi.js';
import type { OpsDeps } from '../ops-api.js';
import {
  EnqueueBody, EnqueueResult, IdParams, Lead, LeadCreate, LeadPatch, LeadQuery, QueueItem, QueueQuery, RequeueBody, StopBody, WorkflowView, errors,
} from '../schemas.js';

/** Leads and the scheduler queue (the batch path the worker dials). */
export const leadRoutes = (d: OpsDeps): FastifyPluginAsyncZod => async (app) => {
  app.get('/leads', {
    schema: { tags: [TAGS.leads], summary: 'List leads (newest first)', querystring: LeadQuery, response: { 200: z.array(Lead), ...errors(400, 401) } },
  }, async (req) => d.ops.listLeads(d.pool, req.query));

  app.get('/leads/:id', {
    schema: { tags: [TAGS.leads], summary: 'Get a lead', params: IdParams, response: { 200: Lead, ...errors(401, 404) } },
  }, async (req) => (await d.ops.getLead(d.pool, req.params.id)) ?? Promise.reject(notFound('lead')));

  app.post('/leads', {
    schema: {
      tags: [TAGS.leads], summary: 'Create a lead (step 7)',
      description: '**Use only a phone number you own or have consent to call.** `firstName` is how the AI greets the customer and confirms their identity. `rejectionReason` is spoken out loud, so write it in plain words.',
      body: LeadCreate, response: { 201: Lead, ...errors(400, 401) },
    },
  }, async (req, reply) => reply.code(201).send(await d.ops.createLead(d.pool, req.body)));

  app.patch('/leads/:id', {
    schema: {
      tags: [TAGS.leads], summary: 'Update a lead',
      description: 'Set `doNotCall: true` to stop all future calls to this lead (the scheduler and call-now both honour it).',
      params: IdParams, body: LeadPatch, response: { 200: Lead, ...errors(400, 401, 404) },
    },
  }, async (req) => (await d.ops.updateLead(d.pool, req.params.id, req.body)) ?? Promise.reject(notFound('lead')));

  // ---------------------------------------------------------------------------------------------- queue
  app.post('/campaigns/:id/queue', {
    schema: {
      tags: [TAGS.queue], summary: 'Queue leads for the worker (batch path)',
      description: [
        'Each queued lead gets a durable **Temporal workflow** (`lead-call-{queueItemId}`), which the worker (`npm run dev:worker`) runs:',
        '- It sleeps until `dueAt` and until the calling window opens in the lead\'s timezone.',
        '- It respects the campaign concurrency limit, dials, and waits for the call to finish.',
        '- It retries with the campaign backoff until `maxAttempts`.',
        '',
        'Timers survive restarts. Leads that are being dialled right now are skipped. Follow progress with `GET /v1/queue-items/{id}/workflow`.',
      ].join('\n'),
      params: IdParams, body: EnqueueBody, response: { 202: EnqueueResult, ...errors(400, 401, 404, 422) },
    },
  }, async (req, reply) => {
    const campaign = await d.ops.getCampaign(d.pool, req.params.id);
    if (!campaign) throw notFound('campaign');
    if (campaign.status !== 'active') throw new HttpError(422, 'campaign_not_active', `campaign is ${campaign.status}`);
    return reply.code(202).send(await d.campaigns.addLeads(campaign.id, req.body.leadIds, req.body.dueAt ? new Date(req.body.dueAt) : new Date()));
  });

  app.get('/queue-items', {
    schema: { tags: [TAGS.queue], summary: 'List queue items', querystring: QueueQuery, response: { 200: z.array(QueueItem), ...errors(400, 401) } },
  }, async (req) => d.ops.listQueueItems(d.pool, req.query));

  app.get('/queue-items/:id', {
    schema: { tags: [TAGS.queue], summary: 'Get a queue item', params: IdParams, response: { 200: QueueItem, ...errors(401, 404) } },
  }, async (req) => (await d.ops.getQueueItem(d.pool, req.params.id)) ?? Promise.reject(notFound('queue item')));

  app.post('/queue-items/:id/requeue', {
    schema: {
      tags: [TAGS.queue], summary: 'Put a queue item back in the queue',
      description: 'Makes a finished, exhausted or cancelled item dialable again at `dueAt` (default: now). Returns 409 while the item is being dialled.',
      params: IdParams, body: RequeueBody, response: { 200: QueueItem, ...errors(400, 401, 404, 409) },
    },
  }, async (req) => {
    if (!(await d.ops.getQueueItem(d.pool, req.params.id))) throw notFound('queue item');
    const item = await d.ops.requeue(d.pool, req.params.id, { dueAt: req.body.dueAt ? new Date(req.body.dueAt) : new Date(), resetAttempts: req.body.resetAttempts });
    if (!item) throw new HttpError(409, 'call_in_progress', 'the item is being dialled right now');
    await d.orchestrator.schedule([item.id]);
    return item;
  });

  app.get('/queue-items/:id/workflow', {
    schema: {
      tags: [TAGS.queue], summary: 'Live Temporal workflow of a queue item',
      description: 'The workflow state comes from a live query: `phase` (planning | waiting | dialling | in_call | resolving | done), what it is waiting for and until when, every attempt with its outcome, and the final result. `uiUrl` opens the full event history in the Temporal Web UI.',
      params: IdParams, response: { 200: WorkflowView, ...errors(401, 404) },
    },
  }, async (req) => {
    const view = await d.orchestrator.describe(req.params.id);
    if (!view) throw notFound('workflow for this queue item');
    return view;
  });

  app.post('/queue-items/:id/stop', {
    schema: {
      tags: [TAGS.queue], summary: 'Stop future attempts for a queue item',
      description: 'Signals the workflow to stop: no more waiting or retries. A call that is in progress right now is not hung up; use `POST /v1/calls/{id}/hangup` for that.',
      params: IdParams, body: StopBody,
      response: { 202: z.object({ stopped: z.literal(true), queueItemId: z.uuid() }), ...errors(400, 401, 404, 409) },
    },
  }, async (req, reply) => {
    if (!(await d.ops.getQueueItem(d.pool, req.params.id))) throw notFound('queue item');
    if (!(await d.orchestrator.stop(req.params.id, req.body.reason))) throw new HttpError(409, 'nothing_to_stop', 'no running workflow (or pending item) for this queue item');
    return reply.code(202).send({ stopped: true as const, queueItemId: req.params.id });
  });
};
