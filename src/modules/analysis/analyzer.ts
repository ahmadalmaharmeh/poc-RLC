import type { TranscriptLine } from '../../domain/types.js';

export interface AnalysisInput {
  callSessionId: string;
  leadId: string;
  originalRejectionReason: string;
  rejectionCriteria: Record<string, unknown>;
  previouslyReported: Record<string, unknown>;
  toolRecordedInformation: Record<string, unknown>;
  transcript: TranscriptLine[];
}

/** Port: turns a finalized transcript into *unvalidated* structured output. Validation lives outside. */
export interface CallAnalyzer {
  readonly modelId: string;
  readonly promptVersion: string;
  analyze(input: AnalysisInput): Promise<unknown>;
}
