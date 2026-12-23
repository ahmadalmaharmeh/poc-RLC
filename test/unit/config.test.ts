import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';

const base = {
  PUBLIC_BASE_URL: 'https://x.example', DATABASE_URL: 'postgres://u:p@h/d',
  TWILIO_ACCOUNT_SID: 'ACxxxxxxxx', TWILIO_AUTH_TOKEN: 't', TWILIO_API_KEY_SID: 'SKxxxxxxxx', TWILIO_API_KEY_SECRET: 's',
  TWILIO_FROM_NUMBER: '+15005550006', STREAM_TOKEN_SECRET: '0123456789abcdef', ADMIN_API_KEY: 'test-admin-key-0123456789abcdef',
};

describe('config', () => {
  it('real-time-only needs no S3/SQS/Claude settings', () => {
    const c = loadConfig(base);
    expect(c.POST_CALL_ENABLED).toBe(false);
    expect(c.S3_BUCKET).toBeUndefined();
  });
  it('post-call mode requires bucket and both queues', () => {
    expect(() => loadConfig({ ...base, POST_CALL_ENABLED: 'true' })).toThrow(/S3_BUCKET[\s\S]*ANALYSIS_QUEUE_URL[\s\S]*RECORDING_QUEUE_URL/);
    expect(loadConfig({ ...base, POST_CALL_ENABLED: 'true', S3_BUCKET: 'b', ANALYSIS_QUEUE_URL: 'a', RECORDING_QUEUE_URL: 'r' }).POST_CALL_ENABLED).toBe(true);
  });
  it('rejects a non-E.164 caller id and a short stream secret', () => {
    expect(() => loadConfig({ ...base, TWILIO_FROM_NUMBER: '0791234567' })).toThrow(/E\.164/);
    expect(() => loadConfig({ ...base, STREAM_TOKEN_SECRET: 'short' })).toThrow();
  });
});
