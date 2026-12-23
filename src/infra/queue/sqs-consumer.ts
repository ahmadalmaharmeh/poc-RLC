import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from '../../shared/logger.js';
import { backoffSeconds, sleep } from '../../shared/retry.js';

export interface MessageContext {
  receiveCount: number;
}

/**
 * Long-polling SQS consumer with bounded concurrency.
 *  - handler resolves  -> message deleted (success OR a non-retryable failure the handler already recorded)
 *  - handler throws    -> message kept; visibility extended with exponential backoff + jitter;
 *                         after maxReceiveCount (queue redrive policy) SQS moves it to the DLQ.
 */
export class SqsConsumer {
  private abort = new AbortController();
  private inflight = new Set<Promise<void>>();
  private loop: Promise<void> | null = null;

  constructor(
    private readonly sqs: SQSClient,
    private readonly opts: { name: string; queueUrl: string; concurrency?: number; visibilityTimeout?: number },
    private readonly handler: (body: string, ctx: MessageContext) => Promise<void>,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.abort = new AbortController();
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.loop;
    await Promise.allSettled([...this.inflight]);
  }

  private async run(): Promise<void> {
    const concurrency = this.opts.concurrency ?? 4;
    const log = this.logger.child({ consumer: this.opts.name });
    while (!this.abort.signal.aborted) {
      try {
        const free = concurrency - this.inflight.size;
        if (free <= 0) {
          await Promise.race(this.inflight);
          continue;
        }
        const res = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.opts.queueUrl,
            MaxNumberOfMessages: Math.min(10, free),
            WaitTimeSeconds: 20,
            VisibilityTimeout: this.opts.visibilityTimeout ?? 120,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
          { abortSignal: this.abort.signal },
        );
        for (const msg of res.Messages ?? []) {
          const p = this.process(msg, log).finally(() => this.inflight.delete(p));
          this.inflight.add(p);
        }
      } catch (err) {
        if (this.abort.signal.aborted) break;
        log.error({ err }, 'receive failed; backing off');
        await sleep(2000);
      }
    }
  }

  private async process(msg: Message, log: Logger): Promise<void> {
    const receiveCount = Number(msg.Attributes?.ApproximateReceiveCount ?? 1);
    try {
      await this.handler(msg.Body ?? '', { receiveCount });
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.opts.queueUrl, ReceiptHandle: msg.ReceiptHandle! }));
    } catch (err) {
      const delay = backoffSeconds(receiveCount);
      log.warn({ err, receiveCount, retryInSeconds: delay }, 'message failed; will be redelivered');
      await this.sqs
        .send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.opts.queueUrl,
            ReceiptHandle: msg.ReceiptHandle!,
            VisibilityTimeout: delay,
          }),
        )
        .catch(() => undefined);
    }
  }
}
