/** Error the caller may safely retry (throttling, timeouts, 5xx). */
export class RetryableError extends Error {
  override name = 'RetryableError';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** Error that will never succeed on retry (bad input, schema violations, missing data). */
export class NonRetryableError extends Error {
  override name = 'NonRetryableError';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

const TRANSIENT_AWS_CODES = new Set([
  'ThrottlingException',
  'TooManyRequestsException',
  'ServiceUnavailableException',
  'ModelTimeoutException',
  'ModelNotReadyException',
  'InternalServerException',
  'RequestTimeout',
  'RequestTimeoutException',
  'SlowDown',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);

export function isTransientError(err: unknown): boolean {
  if (err instanceof RetryableError) return true;
  if (err instanceof NonRetryableError) return false;
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number }; $retryable?: unknown };
  if (e?.name && TRANSIENT_AWS_CODES.has(e.name)) return true;
  if (e?.code && TRANSIENT_AWS_CODES.has(e.code)) return true;
  const status = e?.$metadata?.httpStatusCode;
  return status !== undefined && (status >= 500 || status === 429);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A business rule rejected the request (unknown reference, inactive number...). The HTTP layer maps it to 422. */
export class DomainValidationError extends Error {
  override name = 'DomainValidationError';
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
