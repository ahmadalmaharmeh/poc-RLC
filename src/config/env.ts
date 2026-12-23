import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z
  .object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_BASE_URL: z.url(),

  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),

  AWS_REGION: z.string().default('us-east-1'),
  /** Post-call path (recording -> S3, SQS, Claude analysis, qualification). Off: the PoC covers the real-time path only. */
  POST_CALL_ENABLED: bool.default(false),
  /** simulated: hangup/transfer are logged, never sent to Twilio. Used with `npm run simulate:call` (fake call SIDs). */
  TELEPHONY_MODE: z.enum(['twilio', 'simulated']).default('twilio'),
  S3_BUCKET: z.string().min(1).optional(),
  S3_FORCE_PATH_STYLE: bool.default(false),
  /** Custom S3 endpoint, e.g. MinIO at http://localhost:9000. Empty = real AWS S3. Implies path-style addressing. */
  S3_ENDPOINT: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  /** Storage credentials, separate from the AWS (Bedrock) ones. Empty = the default AWS credential chain. */
  S3_ACCESS_KEY_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  S3_SECRET_ACCESS_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /** Server-side encryption header on uploads (AES256). MinIO without a KMS rejects it: set false there. */
  S3_SSE: bool.default(true),

  /** Record calls (campaigns with recordCalls on) and archive the audio in S3/MinIO through a Temporal workflow. */
  RECORDING_ENABLED: bool.default(false),
  /** How long a signed playback link stays valid. */
  RECORDING_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  /** AI call summary + insights for every finalized call with a conversation (Claude via Bedrock, or mock). */
  CALL_INSIGHTS_ENABLED: bool.default(false),
  INSIGHTS_PROVIDER: z.enum(['bedrock', 'mock']).default('bedrock'),
  ANALYSIS_QUEUE_URL: z.string().min(1).optional(),
  RECORDING_QUEUE_URL: z.string().min(1).optional(),

  TWILIO_ACCOUNT_SID: z.string().startsWith('AC'),
  TWILIO_AUTH_TOKEN: z.string().min(1),
  TWILIO_API_KEY_SID: z.string().startsWith('SK'),
  TWILIO_API_KEY_SECRET: z.string().min(1),
  TWILIO_FROM_NUMBER: z.string().regex(/^\+[1-9]\d{6,14}$/, 'must be E.164'),
  STREAM_TOKEN_SECRET: z.string().min(16),
  /** Protects the /v1 ops API (sent as the x-api-key header). The API is internet-facing through PUBLIC_BASE_URL. */
  ADMIN_API_KEY: z.string().min(24, 'ADMIN_API_KEY must be at least 24 characters'),
  /** Swagger UI fills in the API key automatically, for browsers on this machine only (never through the tunnel). */
  DOCS_PREFILL_API_KEY: bool.default(true),

  NOVA_MODEL_ID: z.string().default('amazon.nova-2-sonic-v1:0'),
  NOVA_INPUT_SAMPLE_RATE: z.coerce.number().int().default(16000),
  NOVA_OUTPUT_SAMPLE_RATE: z.coerce.number().int().default(24000),
  NOVA_VOICE_ID: z.string().default('matthew'),
  NOVA_MAX_SESSION_SECONDS: z.coerce.number().int().positive().default(480),
  /** How fast Nova decides the customer finished speaking. HIGH = fastest replies (may cut off slow speakers). */
  NOVA_ENDPOINTING_SENSITIVITY: z.enum(['HIGH', 'MEDIUM', 'LOW']).default('MEDIUM'),
  /** Lower = more consistent, on-script phrasing. */
  NOVA_TEMPERATURE: z.coerce.number().min(0).max(1).default(0.4),
  NOVA_MAX_TOKENS: z.coerce.number().int().positive().default(1024),
  /** Silence after the assistant finishes a turn before it checks in ("are you still there?"), then before it ends the call. */
  SILENCE_NUDGE_SECONDS: z.coerce.number().int().positive().default(8),
  SILENCE_HANGUP_SECONDS: z.coerce.number().int().positive().default(10),
  /** Longest a tool may run before the model is told it took too long (Nova keeps talking meanwhile; it must still get an answer). */
  TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),

  ANALYSIS_PROVIDER: z.enum(['bedrock', 'mock']).default('bedrock'),
  CLAUDE_MODEL_ID: z.string().default('us.anthropic.claude-sonnet-4-5-20250929-v1:0'),
  ANALYSIS_MAX_ATTEMPTS: z.coerce.number().int().positive().default(4),

  /**
   * Who drives the call lifecycle (when to dial, retries, timeouts):
   *  temporal = durable Temporal workflow per lead (default), legacy = DB-polling scheduler in the worker.
   */
  ORCHESTRATOR: z.enum(['temporal', 'legacy']).default('temporal'),
  TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
  TEMPORAL_TASK_QUEUE: z.string().default('rlc-calls'),
  TEMPORAL_UI_URL: z.string().default('http://localhost:8233'),
  /** Worker hands every pending queue item to a workflow (at start + every minute). false = only API-started workflows run. */
  TEMPORAL_RECONCILE: bool.default(true),

  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  SCHEDULER_BATCH_SIZE: z.coerce.number().int().positive().default(5),
  QUEUE_LEASE_SECONDS: z.coerce.number().int().positive().default(120),
  FINALIZE_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(30),
  INSTANCE_ID: z.string().default(() => `${process.env.HOSTNAME ?? 'local'}-${process.pid}`),
})
  .superRefine((c, ctx) => {
    if (c.RECORDING_ENABLED && !c.S3_BUCKET) ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'required when RECORDING_ENABLED=true' });
    if (Boolean(c.S3_ACCESS_KEY_ID) !== Boolean(c.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({ code: 'custom', path: ['S3_SECRET_ACCESS_KEY'], message: 'set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither' });
    }
    if (!c.POST_CALL_ENABLED) return;
    for (const k of ['S3_BUCKET', 'ANALYSIS_QUEUE_URL', 'RECORDING_QUEUE_URL'] as const) {
      if (!c[k]) ctx.addIssue({ code: 'custom', path: [k], message: 'required when POST_CALL_ENABLED=true' });
    }
  });

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const cfg = parsed.data;
  // Custom S3 endpoints (LocalStack) need path-style addressing.
  if ((env.AWS_ENDPOINT_URL_S3 || cfg.S3_ENDPOINT) && !env.S3_FORCE_PATH_STYLE) cfg.S3_FORCE_PATH_STYLE = true;
  return cfg;
}
