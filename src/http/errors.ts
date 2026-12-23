import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { DomainValidationError } from '../shared/errors.js';

/** An error with an HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

/** Postgres constraint errors are client errors, not 500s. */
const PG: Record<string, [number, string, string]> = {
  '23505': [409, 'conflict', 'A record with the same unique value already exists'],
  '23503': [422, 'reference_not_found', 'A referenced record does not exist'],
  '23514': [422, 'constraint_violation', 'A value is not allowed by a database constraint'],
  '22P02': [400, 'invalid_value', 'A value has an invalid format'],
};

/** One error shape for every endpoint: { error, message, details? }. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError & { code?: string; detail?: string; constraint?: string }, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'The request is invalid',
        details: err.validation.map((v) => ({ path: v.instancePath || '/', message: v.message })),
      });
    }
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) });
    }
    const domain: unknown = err;
    if (domain instanceof DomainValidationError) {
      return reply.code(422).send({ error: domain.code, message: domain.message, ...(domain.details !== undefined ? { details: domain.details } : {}) });
    }
    const pg = err.code ? PG[err.code] : undefined;
    if (pg) {
      return reply.code(pg[0]).send({ error: pg[1], message: pg[2], details: { constraint: err.constraint, detail: err.detail } });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error', message: 'Unexpected error; see server logs' });
  });
}
