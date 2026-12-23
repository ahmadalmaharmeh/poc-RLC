import { ConverseCommand, type BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { DocumentType } from '@smithy/types';
import { NonRetryableError } from '../../shared/errors.js';
import type { AnalysisInput, CallAnalyzer } from './analyzer.js';
import { ANALYSIS_PROMPT_VERSION, ANALYSIS_SYSTEM_PROMPT, buildAnalysisUserPrompt } from './prompts.js';
import { callAnalysisJsonSchema } from './schema.js';

const TOOL_NAME = 'submit_call_analysis';

/**
 * Claude on Bedrock via the Converse API. Structured output is enforced by forcing a single tool call whose
 * input schema is generated from the zod contract — far more reliable than "reply in JSON" prompting.
 */
export class BedrockClaudeAnalyzer implements CallAnalyzer {
  readonly promptVersion = ANALYSIS_PROMPT_VERSION;

  constructor(
    private readonly client: BedrockRuntimeClient,
    readonly modelId: string,
  ) {}

  async analyze(input: AnalysisInput): Promise<unknown> {
    const res = await this.client.send(
      new ConverseCommand({
        modelId: this.modelId,
        system: [{ text: ANALYSIS_SYSTEM_PROMPT }],
        messages: [
          {
            role: 'user',
            content: [
              {
                text: buildAnalysisUserPrompt({
                  call_session_id: input.callSessionId,
                  lead_id: input.leadId,
                  original_rejection_reason: input.originalRejectionReason,
                  rejection_criteria: input.rejectionCriteria,
                  previously_reported: input.previouslyReported,
                  information_recorded_by_agent_tools: input.toolRecordedInformation,
                  transcript: input.transcript.map((l) => ({ speaker: l.speaker, text: l.text })),
                }),
              },
            ],
          },
        ],
        inferenceConfig: { maxTokens: 1500, temperature: 0 },
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: TOOL_NAME,
                description: 'Submit the structured analysis of the call.',
                inputSchema: { json: callAnalysisJsonSchema as DocumentType },
              },
            },
          ],
          toolChoice: { tool: { name: TOOL_NAME } },
        },
      }),
    );
    const toolUse = res.output?.message?.content?.find((c) => c.toolUse?.name === TOOL_NAME)?.toolUse;
    if (!toolUse) throw new NonRetryableError(`Claude did not call ${TOOL_NAME} (stopReason=${res.stopReason})`);
    return toolUse.input;
  }
}
