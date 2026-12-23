import type { CallInsights, VerifiedInsights } from './insights.schema.js';

/** Lower-case, unify quotes/dashes, drop punctuation, collapse whitespace: tolerant of formatting, strict on words. */
export function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’‛`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface EvidenceResult {
  insights: VerifiedInsights;
  flags: string[];
}

/**
 * Hallucination guard: every quote must appear in the transcript (after normalisation). A quote that does not is
 * removed (set to null) and flagged, so the UI never shows invented "evidence". Facts keep their value but lose the quote.
 */
export function validateEvidence(raw: CallInsights, transcript: string[]): EvidenceResult {
  const haystack = transcript.map(normalizeForMatch);
  const flags: string[] = [];
  let checked = 0;
  let verified = 0;

  const check = (q: string | null, where: string): string | null => {
    if (q == null || q.trim() === '') return null;
    checked++;
    const n = normalizeForMatch(q);
    if (n.length >= 3 && haystack.some((h) => h.includes(n))) {
      verified++;
      return q;
    }
    flags.push(`unverified_quote:${where}`);
    return null;
  };

  const insights: VerifiedInsights = {
    ...raw,
    customer: { ...raw.customer, sentiment_evidence: check(raw.customer.sentiment_evidence, 'customer.sentiment_evidence') },
    objections: raw.objections.map((o, i) => ({ ...o, quote: check(o.quote, `objections.${i}`) })),
    facts: raw.facts.map((f, i) => ({ ...f, quote: check(f.quote, `facts.${i}`) })),
    compliance_flags: raw.compliance_flags.map((c, i) => ({ ...c, quote: check(c.quote, `compliance_flags.${i}`) })),
    evidence: { checked: 0, verified: 0 },
  };
  // A compliance flag must be backed by evidence; without a verified quote it is downgraded, never silently kept as "high".
  insights.compliance_flags = insights.compliance_flags.map((c) => (c.quote == null && c.severity === 'high' ? { ...c, severity: 'medium' as const } : c));
  // One entry per criterion (the model may repeat one): keep the first.
  const seen = new Set<string>();
  insights.agent_scorecard = raw.agent_scorecard.filter((s) => (seen.has(s.criterion) ? (flags.push(`duplicate_criterion:${s.criterion}`), false) : seen.add(s.criterion)));
  insights.evidence = { checked, verified };
  return { insights, flags };
}

/** Deterministic overall score (mean of the criteria, 1 decimal): computed here, never trusted from the model. */
export function overallScore(i: Pick<CallInsights, 'agent_scorecard'>): number | null {
  if (i.agent_scorecard.length === 0) return null;
  const mean = i.agent_scorecard.reduce((s, c) => s + c.score, 0) / i.agent_scorecard.length;
  return Math.round(mean * 10) / 10;
}
