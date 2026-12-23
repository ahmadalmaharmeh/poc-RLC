/**
 * Writes the ops API's OpenAPI document to web/openapi.json without a database, Twilio or AWS
 * (nothing connects until a request is served). The web app's types are generated from it:
 *   npm run api:types
 */
import { writeFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { buildContainer } from '../src/container.js';
import { createLogger } from '../src/shared/logger.js';

const cfg = loadConfig({
  DATABASE_URL: 'postgres://export:export@127.0.0.1:1/none', PUBLIC_BASE_URL: 'https://example.invalid', TWILIO_ACCOUNT_SID: 'AC0', TWILIO_AUTH_TOKEN: 'x',
  TWILIO_API_KEY_SID: 'SK0', TWILIO_API_KEY_SECRET: 'x', TWILIO_FROM_NUMBER: '+15005550006', STREAM_TOKEN_SECRET: '0123456789abcdef',
  ADMIN_API_KEY: 'export-only-key-0123456789abcdef', ORCHESTRATOR: 'legacy', LOG_LEVEL: 'fatal',
});
const c = buildContainer(cfg, { logger: createLogger('fatal', 'production') });
const app = await buildApp(c);
await app.ready();
writeFileSync(new URL('../web/openapi.json', import.meta.url), `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
await c.pool.end();
console.log('wrote web/openapi.json');
