import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '../../db/pool.js';
import { parseRange, type ObjectStore } from '../../infra/storage/object-store.js';
import type { PlaybackLinkSigner } from './playback-link.js';
import type { RecordingRepository } from './recording.repository.js';

export interface MediaDeps {
  pool: Pool;
  recordings: RecordingRepository;
  store: ObjectStore | null;
  signer: PlaybackLinkSigner;
}

const params = z.object({ id: z.uuid() });
const query = z.object({ exp: z.coerce.number().int().positive(), sig: z.string().min(10).max(100), dl: z.literal('1').optional() });

/**
 * Streams an archived recording from the bucket. Authorised by a signed, expiring link (see PlaybackLinkSigner),
 * not the API key, so a plain <audio src> can play it. Supports HTTP Range requests: seeking does not download the file.
 * Hidden from the OpenAPI document; links come from GET /v1/calls/{id}/recording.
 */
export function registerMediaRoutes(app: FastifyInstance, d: MediaDeps): void {
  app.get('/media/recordings/:id', { schema: { hide: true } }, async (req, reply) => {
    const p = params.safeParse(req.params);
    const q = query.safeParse(req.query);
    if (!p.success || !q.success) return reply.code(400).send({ error: 'bad_request' });

    const verdict = d.signer.verify(p.data.id, q.data.exp, q.data.sig, q.data.dl === '1');
    if (verdict !== 'ok') return reply.code(403).send({ error: verdict === 'expired' ? 'link_expired' : 'invalid_signature' });
    if (!d.store) return reply.code(503).send({ error: 'recording_storage_disabled' });

    const rec = await d.recordings.getById(d.pool, p.data.id);
    if (!rec || rec.status !== 'stored' || !rec.key) return reply.code(404).send({ error: 'recording_not_available' });

    const head = await d.store.head(rec.key);
    if (!head) return reply.code(404).send({ error: 'recording_not_available' });

    const rangeHeader = req.headers.range;
    let range: { start: number; end: number } | null = null;
    if (typeof rangeHeader === 'string') {
      range = parseRange(rangeHeader, head.size);
      if (!range) return reply.code(416).header('Content-Range', `bytes */${head.size}`).send();
    }

    const obj = await d.store.get(rec.key, range ? `bytes=${range.start}-${range.end}` : undefined);
    if (!obj) return reply.code(404).send({ error: 'recording_not_available' });

    const filename = `call-${rec.callSessionId}.wav`;
    reply
      .header('Content-Type', rec.contentType ?? obj.contentType)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', String(obj.contentLength))
      // The link is the credential: never let a shared cache keep the audio, never leak the link as a referrer.
      .header('Cache-Control', 'private, max-age=300')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${q.data.dl === '1' ? 'attachment' : 'inline'}; filename="${filename}"`);
    if (range) reply.code(206).header('Content-Range', obj.contentRange ?? `bytes ${range.start}-${range.end}/${head.size}`);
    return reply.send(obj.body);
  });
}
