import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config/env.js';
import type { AnalysisJob, JobPublisher, RecordingJob } from './jobs.js';

export class SqsJobPublisher implements JobPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly cfg: Pick<AppConfig, 'ANALYSIS_QUEUE_URL' | 'RECORDING_QUEUE_URL'>,
  ) {}

  async publish(queue: 'analysis' | 'recording', job: AnalysisJob | RecordingJob): Promise<void> {
    const QueueUrl = queue === 'analysis' ? this.cfg.ANALYSIS_QUEUE_URL : this.cfg.RECORDING_QUEUE_URL;
    await this.sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify(job) }));
  }
}
