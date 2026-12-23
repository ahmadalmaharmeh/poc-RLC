import { z } from 'zod';

export const analysisJobSchema = z.object({
  type: z.literal('analysis'),
  callSessionId: z.uuid(),
  analysisVersion: z.number().int().positive(),
});
export type AnalysisJob = z.infer<typeof analysisJobSchema>;

export const recordingJobSchema = z.object({
  type: z.literal('recording'),
  callSessionId: z.uuid(),
  recordingSid: z.string().min(1),
});
export type RecordingJob = z.infer<typeof recordingJobSchema>;

/** Used when the post-call path is disabled: any attempt to publish is a programming error. */
export const disabledPublisher: JobPublisher = {
  async publish() {
    throw new Error('post-call path is disabled (POST_CALL_ENABLED=false)');
  },
};

/** Publishing port; SQS in production, an in-memory fake in tests. */
export interface JobPublisher {
  publish(queue: 'analysis' | 'recording', job: AnalysisJob | RecordingJob): Promise<void>;
}
