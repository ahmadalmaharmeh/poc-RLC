import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import type { AppConfig } from '../config/env.js';
import { API_KEY_HEADER } from './auth.js';

export const TAGS = {
  system: 'System',
  agents: 'Agent profiles',
  campaigns: 'Campaigns',
  reports: 'Reports',
  numbers: 'Phone numbers',
  leads: 'Leads',
  queue: 'Call queue',
  calls: 'Calls',
  buyers: 'Buyers',
  rules: 'Routing rules',
  knowledge: 'Knowledge base',
  twilio: 'Twilio webhooks',
} as const;

 

/**
 * The zod transform emits an "<Name>Input" twin for every named schema. Our named schemas are all response DTOs,
 * so the twins are never referenced: drop them to keep the Schemas section readable.
 */
const withoutUnusedInputComponents: typeof jsonSchemaTransformObject = (input) => {
  const doc = jsonSchemaTransformObject(input) as { components?: { schemas?: Record<string, unknown> } };
  const schemas = doc.components?.schemas;
  // Repeat until stable: removing one twin can orphan another that only it referenced.
  for (let removed = true; schemas && removed; ) {
    removed = false;
    const text = JSON.stringify(doc);
    for (const name of Object.keys(schemas)) {
      if (name.endsWith('Input') && !text.includes(`"#/components/schemas/${name}"`)) {
        delete schemas[name];
        removed = true;
      }
    }
  }
  return doc as ReturnType<typeof jsonSchemaTransformObject>;
};

export async function registerOpenApi(app: FastifyInstance, cfg: AppConfig): Promise<void> {
  const servers = [{ url: cfg.PUBLIC_BASE_URL.replace(/\/$/, ''), description: 'Public URL (tunnel)' }];
  if (!cfg.PUBLIC_BASE_URL.includes(`localhost:${cfg.PORT}`)) servers.push({ url: `http://localhost:${cfg.PORT}`, description: 'Local' });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'AI Rejected Leads Calling: Ops API', version: '1.0.0' },
      servers,
      tags: [
        { name: TAGS.system, description: 'Liveness, readiness and runtime configuration.' },
        { name: TAGS.agents, description: 'Versioned persona prompts. Campaigns pin an exact version.' },
        { name: TAGS.campaigns, description: 'Campaign = persona + calling policy (calling window, attempts, concurrency, max call length).' },
        { name: TAGS.leads, description: 'Rejected leads to call. Use only numbers you own or have consent to call.' },
        { name: TAGS.queue, description: 'Scheduler queue: what the worker will dial, when, and with what outcome.' },
        { name: TAGS.calls, description: 'Place real calls and inspect them: status, transcript, collected data, routing and audit trail.' },
        { name: TAGS.buyers, description: 'Specialists or teams a live call can be transferred to. Includes live availability.' },
        { name: TAGS.rules, description: 'Ordered rules that decide transfer, callback or AI-handled. Lowest priority number wins.' },
        { name: TAGS.knowledge, description: 'Approved, versioned answers. The AI never answers policy questions from its own memory.' },
        { name: TAGS.twilio, description: 'Called **by Twilio only**. Each request must carry a valid `X-Twilio-Signature`, so calls from here are rejected with 403. They are listed for reference.' },
      ],
      components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: API_KEY_HEADER } } },
    },
    transform: jsonSchemaTransform,
    transformObject: withoutUnusedInputComponents, // schemas with .meta({ id }) become reusable components
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list', deepLinking: true, persistAuthorization: true, displayRequestDuration: true, tryItOutEnabled: true, defaultModelsExpandDepth: 0,
      // Serialised into the page as-is; `ui` is the SwaggerUIBundle instance in the initializer's scope.
      // Asks the server for the key and, if allowed (local request only), fills in "Authorize" automatically.
      onComplete: function prefillApiKey() {
        fetch('/docs/prefill', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            const key = (d as { apiKey?: string } | null)?.apiKey;
            // @ts-expect-error `ui` exists in the browser page scope, not here
            if (key) ui.preauthorizeApiKey('apiKey', key);
          })
          .catch(() => undefined);
      },
    },
  });

  // Hands the API key to the docs page ONLY for direct requests from this machine. Anything that came through the
  // tunnel (or any proxy) is refused, otherwise anyone with the public URL could place billed calls.
  app.get('/docs/prefill', { schema: { hide: true } }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!cfg.DOCS_PREFILL_API_KEY || !isDirectLocalRequest(req)) return reply.code(404).send({ error: 'not_found', message: 'not available' });
    return { apiKey: cfg.ADMIN_API_KEY };
  });
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'cf-connecting-ip', 'cf-ray'];

/** True only for a browser on this machine talking straight to the server (no tunnel, no proxy). */
export function isDirectLocalRequest(req: Pick<FastifyRequest, 'headers' | 'socket'>): boolean {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return false;
  if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) return false;
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}
