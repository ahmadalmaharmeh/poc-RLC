/**
 * Contract for the post-call workflows (bundled into the workflow sandbox: types and pure helpers only).
 * Both workflows are independent of leadCallWorkflow: they never change lead or queue state, so a failure here can
 * never affect dialling, and they can be re-run at any time.
 */

/** One archive workflow per Twilio recording: Twilio's duplicate callbacks start nothing new. */
export const recordingWorkflowId = (recordingSid: string) => `recording-${recordingSid}`;
/** One insights workflow per call at a time; a re-analysis reuses the id once the previous run closed. */
export const callInsightsWorkflowId = (callSessionId: string) => `call-insights-${callSessionId}`;

export interface ArchiveRecordingInput {
  recordingSid: string;
  callSessionId: string;
}
export interface CallInsightsInput {
  callSessionId: string;
  /** Re-analyse even if a completed result exists (operator "re-analyze", or a new prompt version). */
  force: boolean;
}

export interface PostCallResult {
  status: string;
  detail?: string | null;
}

export interface PostCallActivities {
  archiveRecording(p: { recordingSid: string }): Promise<{ status: string; key: string | null }>;
  markRecordingFailed(p: { recordingSid: string; reason: string }): Promise<void>;
  analyzeCall(p: { callSessionId: string; force: boolean }): Promise<{ status: string; reason?: string }>;
  markInsightsFailed(p: { callSessionId: string; reason: string }): Promise<void>;
}
