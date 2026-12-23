import { z } from 'zod';

/** Twilio Media Streams websocket messages (the subset we use). */
export const twilioMessageSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('connected') }).passthrough(),
  z.object({
    event: z.literal('start'),
    start: z.object({
      streamSid: z.string(),
      callSid: z.string(),
      customParameters: z.record(z.string(), z.string()).default({}),
    }),
  }),
  z.object({ event: z.literal('media'), media: z.object({ track: z.string().optional(), payload: z.string() }) }),
  z.object({ event: z.literal('mark'), mark: z.object({ name: z.string() }) }),
  z.object({ event: z.literal('dtmf') }).passthrough(),
  z.object({ event: z.literal('stop') }).passthrough(),
]);
export type TwilioMessage = z.infer<typeof twilioMessageSchema>;
