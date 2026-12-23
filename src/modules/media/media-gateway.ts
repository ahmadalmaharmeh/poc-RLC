import type { FastifyInstance } from 'fastify';
import { twilioMessageSchema } from './twilio-messages.js';
import { CallRuntime, type RuntimeDeps } from './call-runtime.js';

/**
 * WebSocket endpoint Twilio connects to (TwiML <Connect><Stream>). Thin by design:
 * parse -> hand to CallRuntime. Parse errors are dropped, never allowed to kill the call.
 */
export function registerMediaGateway(app: FastifyInstance, deps: RuntimeDeps): void {
  app.get('/twilio/media', { websocket: true, schema: { hide: true } }, (socket) => {
    const runtime = new CallRuntime(
      deps,
      (msg) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
      () => socket.close(),
    );

    // Serialise per-socket handling so `start` always completes before the first `media`.
    let chain: Promise<void> = Promise.resolve();
    socket.on('message', (data: Buffer) => {
      chain = chain.then(async () => {
        const parsed = twilioMessageSchema.safeParse(safeJson(data.toString()));
        if (!parsed.success) {
          deps.logger.debug({ issues: parsed.error.issues.length }, 'ignored unparseable twilio message');
          return;
        }
        await runtime.onTwilioMessage(parsed.data);
      });
    });
    socket.on('close', () => {
      chain = chain.then(() => runtime.onSocketClosed());
    });
    socket.on('error', (err: Error) => deps.logger.warn({ err }, 'media socket error'));
  });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
