import { loadConfig } from './config/env.js';
import { hydrateEnvFromSecretsManager } from './config/secrets.js';

await hydrateEnvFromSecretsManager();
const cfg = loadConfig();

const { buildContainer } = await import('./container.js');
const { buildApp } = await import('./app.js');
const { migrate } = await import('./db/migrate.js');

const container = buildContainer(cfg);
await migrate(container.pool);
const app = await buildApp(container);

const shutdown = async (signal: string) => {
  container.logger.info({ signal }, 'shutting down api');
  await app.close(); // stops accepting; open media sockets close and their runtimes finalize
  await container.orchestrator.close();
  await container.pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
