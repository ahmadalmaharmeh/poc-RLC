import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Container } from './container.js';
import { registerErrorHandler } from './http/errors.js';
import { registerOpenApi, TAGS } from './http/openapi.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import { registerOpsApi } from './http/ops-api.js';
import { registerMediaRoutes } from './modules/recording/media.routes.js';
import { PlaybackLinkSigner } from './modules/recording/playback-link.js';
import { registerMediaGateway } from './modules/media/media-gateway.js';
import { registerTwilioWebhooks } from './modules/telephony/webhooks.routes.js';

/** Real-time process: Twilio webhooks + media websocket (latency-sensitive), plus the /v1 ops API and its Swagger docs. */
export async function buildApp(c: Container): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: c.logger as unknown as FastifyBaseLogger, trustProxy: true, bodyLimit: 64 * 1024 });
  await app.register(formbody);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  // Zod schemas validate requests and serialise responses; the same schemas generate the OpenAPI document.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandler(app);
  await registerOpenApi(app, c.cfg);

  const z200 = (shape: z.ZodRawShape) => ({ 200: z.object(shape) });
  const api = app.withTypeProvider<ZodTypeProvider>();
  api.get('/health', { schema: { tags: [TAGS.system], summary: 'Liveness (public)', response: z200({ status: z.literal('ok') }) } }, async () => ({ status: 'ok' as const }));
  api.get('/ready', {
    schema: { tags: [TAGS.system], summary: 'Readiness: database reachable (public)', response: { ...z200({ status: z.literal('ready') }), 503: z.object({ status: z.literal('db_unavailable') }) } },
  }, async (_req, reply) => {
    try {
      await c.pool.query('SELECT 1');
      return { status: 'ready' as const };
    } catch {
      return reply.code(503).send({ status: 'db_unavailable' as const });
    }
  });

  registerTwilioWebhooks(app, {
    cfg: c.cfg,
    pool: c.pool,
    sessions: c.sessions,
    statusService: c.statusService,
    routing: c.routing,
    recordings: c.recordings,
    publisher: c.publisher,
    postCall: c.postCall,
  });

  registerMediaGateway(app, {
    cfg: c.cfg,
    pool: c.pool,
    sessions: c.sessions,
    leads: c.leads,
    transcripts: c.transcripts,
    finalizer: c.finalizer,
    telephony: c.telephony,
    metrics: c.metrics,
    logger: c.logger,
    createNova: c.createNova,
    loadAgent: c.loadAgent,
    knowledge: c.knowledge,
    routing: c.routing,
  });

  const playbackSigner = new PlaybackLinkSigner(c.cfg.STREAM_TOKEN_SECRET, c.cfg.RECORDING_URL_TTL_SECONDS);
  await registerOpsApi(app, {
    cfg: c.cfg,
    agentProfiles: c.agentProfiles,
    voiceSampler: c.voiceSampler,
    pool: c.pool,
    logger: c.logger,
    queue: c.queue,
    leads: c.leads,
    orchestrator: c.orchestrator,
    telephony: c.telephony,
    knowledge: c.knowledge,
    routingRepo: c.routingRepo,
    phoneNumbers: c.phoneNumbers,
    callerIds: c.callerIds,
    recordings: c.recordings,
    insightsRepo: c.insightsRepo,
    postCall: c.postCall,
    store: c.store,
    signer: playbackSigner,
  });
  registerMediaRoutes(app, { pool: c.pool, recordings: c.recordings, store: c.store, signer: playbackSigner });

  await registerWebApp(app);
  return app;
}

/**
 * The operator UI (web/, built with `npm run web:build`) at /app, same origin as the API: no CORS, no second server.
 * Deep links (/app/campaigns/...) fall back to index.html so the client router can handle them.
 */
async function registerWebApp(app: FastifyInstance): Promise<void> {
  const root = path.resolve(process.cwd(), 'web/dist');
  if (!existsSync(path.join(root, 'index.html'))) {
    app.get('/app', { schema: { hide: true } }, async (_req, reply) =>
      reply.code(503).type('text/plain').send('UI not built. Run: npm run web:install && npm run web:build  (or npm run web:dev for development)'));
    return;
  }
  await app.register(fastifyStatic, { root, prefix: '/app/', redirect: true, index: ['index.html'], schemaHide: true });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && req.url.startsWith('/app/') && !path.extname(req.url.split('?')[0]!)) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'not_found', message: `Route ${req.method} ${req.url.split('?')[0]} not found` });
  });
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/app/'));
}
