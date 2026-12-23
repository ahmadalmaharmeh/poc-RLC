import type { AnalysisInput, CallAnalyzer } from './analyzer.js';
import type { CallAnalysis } from './schema.js';

/**
 * Offline heuristic analyzer (ANALYSIS_PROVIDER=mock) so the entire post-call pipeline —
 * SQS, idempotency, validation, rules, persistence — can be exercised without AWS credentials.
 * NOT for production decisions.
 */
export class MockAnalyzer implements CallAnalyzer {
  readonly modelId = 'mock-heuristic';
  readonly promptVersion = 'mock.v1';

  async analyze(input: AnalysisInput): Promise<CallAnalysis> {
    const user = input.transcript.filter((l) => l.speaker === 'USER');
    const all = user.map((l) => l.text).join(' ');
    const declined = /not interested|stop calling|don'?t call|no thanks/i.test(all);
    const incomeLine = user.find((l) => /\d[\d,]*/.test(l.text) && /income|salary|earn|make|month/i.test(l.text));
    const income = incomeLine ? Number(/\d[\d,]*/.exec(incomeLine.text)![0].replace(/,/g, '')) : null;
    const proof = /proof|certificate|payslip|pay slip|document|statement/i.test(all);

    return {
      call_outcome: declined ? 'not_interested' : income !== null ? 'requires_verification' : 'insufficient_information',
      customer_interested: !declined,
      extracted_information: { monthly_income: income, income_verified: false, proof_available: proof ? true : null },
      rejection_reason_resolved: false,
      missing_information: income !== null ? ['verified_income_document'] : ['monthly_income'],
      follow_up_required: !declined && income !== null,
      recommended_next_action: declined ? 'close_lead' : income !== null ? 'request_income_proof' : 'schedule_follow_up',
      evidence: incomeLine ? [{ field: 'monthly_income', quote: incomeLine.text }] : [],
      summary: declined ? 'Customer declined further contact.' : income !== null ? `Customer reports monthly income of ${income}.` : 'No income information provided.',
    };
  }
}
