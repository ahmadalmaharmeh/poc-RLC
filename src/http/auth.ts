import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const API_KEY_HEADER = 'x-api-key';
const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time API key check for the ops API (hashing first makes the comparison length-independent). */
export function apiKeyGuard(expected: string) {
  const want = digest(expected);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const got = req.headers[API_KEY_HEADER];
    if (typeof got !== 'string' || !timingSafeEqual(digest(got), want)) {
      return reply.code(401).send({ error: 'unauthorized', message: `Send a valid ${API_KEY_HEADER} header (ADMIN_API_KEY)` });
    }
  };
}
