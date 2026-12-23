import { pino, type Logger } from 'pino';

export type { Logger };

export function createLogger(level: string, nodeEnv: string): Logger {
  return pino({
    level,
    base: undefined,
    redact: {
      paths: ['*.authToken', '*.apiKeySecret', 'headers.authorization', 'headers["x-twilio-signature"]', '*.phone', '*.phone_e164'],
      censor: '[redacted]',
    },
    ...(nodeEnv === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss.l' } } }
      : {}),
  });
}
