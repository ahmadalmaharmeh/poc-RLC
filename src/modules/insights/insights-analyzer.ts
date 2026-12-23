import { ConverseCommand, type BedrockRuntimeClient, type ToolChoice } from '@aws-sdk/client-bedrock-runtime';
import type { DocumentType } from '@smithy/types';
import { NonRetryableError, RetryableError, isTransientError } from '../../shared/errors.js';
import type { CallInsights } from './insights.schema.js';
import { callInsightsJsonSchema } from './insights.schema.js';
import { INSIGHTS_PROMPT_VERSION, INSIGHTS_SYSTEM_PROMPT, INSIGHTS_TOOL_NAME, buildInsightsUserPrompt, type InsightsPromptInput } from './insights.prompts.js';

export interface InsightsResult {
  raw: unknown;
  usage: { inputTokens: number | null; outputTokens: number | null; latencyMs: number | null };
}

/** Port: transcript + context in, UNVALIDATED structured output out. Validation and persistence live in the service. */
export interface InsightsAnalyzer {
  readonly modelId: string;
  readonly promptVersion: string;
  analyze(input: InsightsPromptInput): Promise<InsightsResult>;
}

/**
 * Claude on Bedrock (Converse API). Structured output comes from a single tool whose input schema is generated from
 * the zod contract. Newer Claude models reject a forced tool choice: on that rejection we switch to `auto` (one tool,
 * explicit instruction) for the rest of the process, and the output is validated strictly either way.
 * No sampling parameters are sent: newer models reject them, and the schema + prompt carry the consistency.
 */
export class BedrockInsightsAnalyzer implements InsightsAnalyzer {
  readonly promptVersion = INSIGHTS_PROMPT_VERSION;
  private forcedToolSupported = true;

  constructor(
    private readonly client: BedrockRuntimeClient,
    readonly modelId: string,
    private readonly maxTokens = 4096,
  ) {}

  async analyze(input: InsightsPromptInput): Promise<InsightsResult> {
    try {
      return await this.call(input, this.forcedToolSupported ? { tool: { name: INSIGHTS_TOOL_NAME } } : { auto: {} });
    } catch (err) {
      if (this.forcedToolSupported && isToolChoiceRejection(err)) {
        this.forcedToolSupported = false;
        return this.call(input, { auto: {} });
      }
      throw classify(err);
    }
  }

  private async call(input: InsightsPromptInput, toolChoice: ToolChoice): Promise<InsightsResult> {
    const started = Date.now();
    const res = await this.client.send(
      new ConverseCommand({
        modelId: this.modelId,
        system: [{ text: INSIGHTS_SYSTEM_PROMPT }],
        messages: [{ role: 'user', content: [{ text: buildInsightsUserPrompt(input) }] }],
        inferenceConfig: { maxTokens: this.maxTokens },
        toolConfig: {
          tools: [{
            toolSpec: {
              name: INSIGHTS_TOOL_NAME,
              description: 'Submit the structured insights for this call. Call it exactly once.',
              inputSchema: { json: callInsightsJsonSchema as DocumentType },
            },
          }],
          toolChoice,
        },
      }),
    );
    const toolUse = res.output?.message?.content?.find((c) => c.toolUse?.name === INSIGHTS_TOOL_NAME)?.toolUse;
    if (!toolUse) {
      // max_tokens = the answer was cut off: retrying the same request will not help.
      if (res.stopReason === 'max_tokens') throw new NonRetryableError('insights output truncated (max_tokens)');
      throw new RetryableError(`model did not call ${INSIGHTS_TOOL_NAME} (stopReason=${res.stopReason})`);
    }
    return {
      raw: toolUse.input,
      usage: {
        inputTokens: res.usage?.inputTokens ?? null,
        outputTokens: res.usage?.outputTokens ?? null,
        latencyMs: res.metrics?.latencyMs ?? Date.now() - started,
      },
    };
  }
}

function isToolChoiceRejection(err: unknown): boolean {
  const e = err as { name?: string; message?: string };
  return e?.name === 'ValidationException' && /tool_?choice|toolChoice/i.test(e.message ?? '');
}

/** Throttling / 5xx heal on their own; access, validation and model-not-found errors never will. */
function classify(err: unknown): Error {
  if (err instanceof RetryableError || err instanceof NonRetryableError) return err;
  const msg = (err as Error)?.message ?? String(err);
  return isTransientError(err) ? new RetryableError(msg, { cause: err }) : new NonRetryableError(msg, { cause: err });
}

/**
 * Offline analyzer (INSIGHTS_PROVIDER=mock): deterministic heuristics over the transcript so the whole pipeline
 * (workflow, validation, storage, UI) runs without Bedrock. Clearly labelled; never a production model.
 */
export class MockInsightsAnalyzer implements InsightsAnalyzer {
  readonly modelId = 'mock-heuristic';
  readonly promptVersion = 'mock.insights.v1';

  async analyze(input: InsightsPromptInput): Promise<InsightsResult> {
    const customer = input.transcript.filter((l) => l.speaker === 'CUSTOMER');
    const all = customer.map((l) => l.text).join(' ');
    const declined = /not interested|stop calling|don'?t call|no thanks/i.test(all);
    const incomeLine = customer.find((l) => /\d/.test(l.text) && /income|salary|earn|make|month/i.test(l.text));
    const transferred = input.routing.some((r) => r.status === 'connected' || r.action === 'transfer');
    const callback = input.routing.some((r) => r.action === 'callback');
    const name = input.lead.firstName ?? 'Customer';
    const result: CallInsights['outcome']['result'] =
      customer.length === 0 ? 'voicemail_or_no_conversation'
        : declined ? 'not_interested'
          : transferred ? 'transferred_to_specialist'
            : callback ? 'callback_scheduled'
              : incomeLine ? 'information_collected' : 'needs_follow_up';

    const insights: CallInsights = {
      headline: customer.length === 0 ? `No conversation with ${name}` : `${name}: ${result.replaceAll('_', ' ')}`,
      summary: customer.length === 0
        ? 'The call connected but the customer did not engage in a conversation. No information was collected.'
        : `The agent spoke with ${name} about the earlier application. ${incomeLine ? `The customer shared income details.` : 'The customer did not share income details.'} The call ended with outcome "${result.replaceAll('_', ' ')}".`,
      outcome: { result, detail: `Heuristic outcome from the transcript and routing (${input.routing.length} routing decision(s)).` },
      customer: {
        sentiment: declined ? 'negative' : customer.length ? 'neutral' : 'neutral',
        sentiment_trend: 'stable',
        interest_level: declined ? 'none' : customer.length ? 'medium' : 'unknown',
        sentiment_evidence: customer[0]?.text.slice(0, 120) ?? null,
      },
      key_points: customer.slice(0, 3).map((l) => l.text.slice(0, 200)),
      customer_needs: [],
      objections: declined ? [{ objection: 'Customer declined further contact', handling: 'unresolved', quote: customer.find((l) => /not interested|stop|don'?t call|no thanks/i.test(l.text))?.text.slice(0, 200) ?? null }] : [],
      facts: incomeLine ? [{ label: 'monthly_income', value: incomeLine.text.slice(0, 200), quote: incomeLine.text.slice(0, 200) }] : [],
      next_actions: declined ? [] : [{ action: transferred ? 'Specialist to follow up on the transferred call' : 'Review the call and follow up with the customer', owner: transferred ? 'specialist' : 'sales_team', priority: 'medium', due: null }],
      agent_scorecard: [
        { criterion: 'opening_and_identity', score: 4, note: 'Heuristic score (mock analyzer).' },
        { criterion: 'purpose_clarity', score: 4, note: 'Heuristic score (mock analyzer).' },
      ],
      compliance_flags: [],
      coaching_tips: [],
    };
    return { raw: insights, usage: { inputTokens: null, outputTokens: null, latencyMs: 0 } };
  }
}
