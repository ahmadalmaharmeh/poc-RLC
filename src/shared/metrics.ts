import type { Logger } from './logger.js';

/**
 * CloudWatch Embedded Metric Format: metrics are emitted as structured log lines and
 * extracted by CloudWatch automatically — no agent/SDK call on the hot path.
 */
export class Metrics {
  constructor(
    private readonly logger: Logger,
    private readonly namespace = 'RLC/Poc',
  ) {}

  count(name: string, value = 1, dimensions: Record<string, string> = {}): void {
    this.emit(name, value, 'Count', dimensions);
  }

  timing(name: string, ms: number, dimensions: Record<string, string> = {}): void {
    this.emit(name, ms, 'Milliseconds', dimensions);
  }

  private emit(name: string, value: number, unit: string, dimensions: Record<string, string>): void {
    this.logger.info({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: this.namespace,
            Dimensions: [Object.keys(dimensions)],
            Metrics: [{ Name: name, Unit: unit }],
          },
        ],
      },
      ...dimensions,
      [name]: value,
    });
  }
}
