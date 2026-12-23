import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { NodeHttp2Handler } from '@smithy/node-http-handler';
import type { AppConfig } from '../config/env.js';

export interface AwsClients {
  /** Converse API (post-call analysis). */
  bedrock: BedrockRuntimeClient;
  /** Dedicated HTTP/2 client for Nova Sonic bidirectional streaming. */
  bedrockStreaming: BedrockRuntimeClient;
  s3: S3Client;
  sqs: SQSClient;
}

export function createAwsClients(cfg: AppConfig): AwsClients {
  const region = cfg.AWS_REGION;
  return {
    bedrock: new BedrockRuntimeClient({ region, maxAttempts: 1 }), // retries are owned by the job queue, not the SDK
    bedrockStreaming: new BedrockRuntimeClient({
      region,
      requestHandler: new NodeHttp2Handler({
        requestTimeout: 15 * 60_000,
        sessionTimeout: 15 * 60_000,
        disableConcurrentStreams: false,
        maxConcurrentStreams: 20,
      }),
    }),
    // MinIO / custom endpoint: its own credentials, never the Bedrock ones. Real S3: the default credential chain.
    s3: new S3Client({
      region,
      forcePathStyle: cfg.S3_FORCE_PATH_STYLE,
      ...(cfg.S3_ENDPOINT ? { endpoint: cfg.S3_ENDPOINT } : {}),
      ...(cfg.S3_ACCESS_KEY_ID && cfg.S3_SECRET_ACCESS_KEY
        ? { credentials: { accessKeyId: cfg.S3_ACCESS_KEY_ID, secretAccessKey: cfg.S3_SECRET_ACCESS_KEY } }
        : {}),
    }),
    sqs: new SQSClient({ region }),
  };
}
