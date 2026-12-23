/**
 * Verifies S3 (streaming upload) and SQS (publish -> fail -> redelivery -> ack) against whatever endpoints the env points at.
 * Usage: npm run check:infra   (needs S3_BUCKET, ANALYSIS_QUEUE_URL, RECORDING_QUEUE_URL, AWS creds/endpoints)
 */
import { Readable } from 'node:stream';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SqsConsumer } from '../src/infra/queue/sqs-consumer.js';
import { SqsJobPublisher } from '../src/infra/queue/sqs-publisher.js';
import { S3ObjectStore } from '../src/infra/storage/object-store.js';
import { createLogger } from '../src/shared/logger.js';

const sqs = new SQSClient({ region: process.env.AWS_REGION ?? 'us-east-1' });
const s3 = new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1', forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL_S3) });
const log = createLogger('warn', 'production');
const url = process.env.ANALYSIS_QUEUE_URL!;

// S3 streaming upload (multipart path) round-trip
const store = new S3ObjectStore(s3, process.env.S3_BUCKET!);
await store.put('check/a.wav', Readable.from([Buffer.alloc(1000, 1), Buffer.alloc(1000, 2)]), 'audio/wav');
const got = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: 'check/a.wav' }));
console.log('s3 round-trip bytes:', (await got.Body!.transformToByteArray()).length);

// SQS: first delivery fails (must be redelivered), second succeeds (must be deleted)
const pub = new SqsJobPublisher(sqs, { ANALYSIS_QUEUE_URL: url, RECORDING_QUEUE_URL: process.env.RECORDING_QUEUE_URL! });
await pub.publish('analysis', { type: 'analysis', callSessionId: crypto.randomUUID(), analysisVersion: 1 });
const seen: number[] = [];
let timeout: NodeJS.Timeout;
await new Promise<void>((resolve) => {
  const c = new SqsConsumer(sqs, { name: 't', queueUrl: url, visibilityTimeout: 30 }, async (_b, ctx) => {
    seen.push(ctx.receiveCount);
    if (ctx.receiveCount === 1) throw new Error('boom');
    clearTimeout(timeout);
    void c.stop().then(resolve);
  }, log);
  c.start();
  timeout = setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 40_000);
});
console.log('receiveCounts seen:', seen);
process.exit(0);
