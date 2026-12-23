/**
 * Idempotently creates the S3 bucket and SQS queues (+ DLQs, redrive policy).
 * Works against local MinIO/ElasticMQ (set AWS_ENDPOINT_URL_S3 / AWS_ENDPOINT_URL_SQS) or real AWS. In production use IaC instead.
 */
import {
  CreateBucketCommand,
  PutBucketEncryptionCommand,
  PutPublicAccessBlockCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';

const region = process.env.AWS_REGION ?? 'us-east-1';
const bucket = process.env.S3_BUCKET ?? 'rlc-recordings';
const s3 = new S3Client({ region, forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL_S3) });
const sqs = new SQSClient({ region });

await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((e: { name?: string }) => {
  if (e.name !== 'BucketAlreadyOwnedByYou' && e.name !== 'BucketAlreadyExists') throw e;
});
// Hardening calls: mandatory on AWS, best-effort on local emulators that don't implement them.
const local = Boolean(process.env.AWS_ENDPOINT_URL_S3);
const hardening = async (name: string, p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (!local) throw e;
    console.warn(`(local) ${name} not supported by the emulator, skipped`);
  }
};
await hardening(
  'PutPublicAccessBlock',
  s3.send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
    }),
  ),
);
await hardening(
  'PutBucketEncryption',
  s3.send(
    new PutBucketEncryptionCommand({
      Bucket: bucket,
      ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
    }),
  ),
);
console.log(`S3 bucket ready: ${bucket}`);

async function ensureQueue(name: string, visibilityTimeout: string) {
  const dlq = await sqs.send(new CreateQueueCommand({ QueueName: `${name}-dlq`, Attributes: { MessageRetentionPeriod: '1209600' } }));
  const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl!, AttributeNames: ['QueueArn'] }))).Attributes!.QueueArn!;
  const main = await sqs.send(
    new CreateQueueCommand({
      QueueName: name,
      Attributes: {
        VisibilityTimeout: visibilityTimeout,
        ReceiveMessageWaitTimeSeconds: '20',
        RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: 5 }),
      },
    }),
  );
  return { url: main.QueueUrl!, dlq: dlq.QueueUrl! };
}

const analysis = await ensureQueue('rlc-analysis', '120');
const recording = await ensureQueue('rlc-recording', '180');
console.log(`ANALYSIS_QUEUE_URL=${analysis.url}`);
console.log(`RECORDING_QUEUE_URL=${recording.url}`);
console.log(`(DLQs: ${analysis.dlq}, ${recording.dlq})`);
