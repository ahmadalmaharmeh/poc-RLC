import {
  AlertTriangle, ArrowDownRight, ArrowRight, ArrowUpRight, CheckCircle2, Circle, Lightbulb, ListChecks, Quote, RefreshCw, ShieldAlert, ShieldCheck, Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import type { Schemas } from '@/api/client';
import { useCallInsights, useReanalyzeCall } from '@/api/queries';
import { Badge, Button, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { fmtDateTime } from '@/lib/format';
import { humanize, type Tone } from '@/lib/labels';

type Insights = NonNullable<Schemas['CallInsights']['insights']>;

const SENTIMENT: Record<string, [string, Tone]> = {
  positive: ['Positive', 'good'], neutral: ['Neutral', 'neutral'], negative: ['Negative', 'bad'], mixed: ['Mixed', 'warn'],
};
export const sentimentLabel = (s: string | null | undefined) => (s ? SENTIMENT[s]?.[0] ?? humanize(s) : '—');
export const sentimentTone = (s: string | null | undefined): Tone => (s ? SENTIMENT[s]?.[1] ?? 'neutral' : 'neutral');

const OUTCOME_TONE: Record<string, Tone> = {
  transferred_to_specialist: 'good', callback_scheduled: 'accent', information_collected: 'accent', reconsideration_possible: 'good',
  not_interested: 'bad', do_not_call_requested: 'bad', needs_follow_up: 'warn', wrong_person: 'neutral', voicemail_or_no_conversation: 'neutral', other: 'neutral',
};
const HANDLING: Record<string, [string, Tone]> = { resolved: ['Resolved', 'good'], partially_resolved: ['Partly resolved', 'warn'], unresolved: ['Unresolved', 'bad'] };
const PRIORITY: Record<string, Tone> = { high: 'bad', medium: 'warn', low: 'neutral' };
const SEVERITY: Record<string, Tone> = { high: 'bad', medium: 'warn', low: 'neutral' };
const CRITERIA: Record<string, string> = {
  opening_and_identity: 'Opening & identity check',
  purpose_clarity: 'Purpose clarity',
  listening_and_empathy: 'Listening & empathy',
  objection_handling: 'Objection handling',
  accuracy_and_compliance: 'Accuracy & compliance',
  closing_and_next_steps: 'Closing & next steps',
};
const OWNER: Record<string, string> = { sales_team: 'Sales team', underwriting: 'Underwriting', specialist: 'Specialist', customer: 'Customer', ai_follow_up: 'AI follow-up' };

/** AI analysis of a finished call: what happened, how the customer felt, what to do next, how the agent did. */
export function CallInsightsPanel({ callId, finalized }: { callId: string; finalized: boolean }) {
  const { data, isLoading } = useCallInsights(callId);
  const reanalyze = useReanalyzeCall();
  const run = () => reanalyze.mutate(callId, { onSuccess: () => toast.success('Analysis started'), onError: (e) => toast.error(e.message) });

  if (isLoading || !data) return <Skeleton className="h-40" />;

  if (data.status === 'completed' && data.insights) {
    return <Completed data={data} insights={data.insights} onReanalyze={run} reanalyzing={reanalyze.isPending} />;
  }

  const shell = (icon: React.ReactNode, title: string, body: React.ReactNode, action?: React.ReactNode) => (
    <div className="flex items-start gap-3 rounded-xl border border-line bg-surface-2/60 px-4 py-3.5">
      <span className="mt-0.5 text-ink-3">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-ink">{title}</p>
        <div className="mt-0.5 text-[12.5px] text-ink-3 break-words">{body}</div>
      </div>
      {action}
    </div>
  );
  const analyzeBtn = (label: string) => data.insightsEnabled && finalized && (
    <Button size="sm" icon={<Sparkles className="size-3.5" />} loading={reanalyze.isPending} onClick={run}>{label}</Button>
  );

  switch (data.status) {
    case 'pending':
    case 'processing':
      return (
        <div className="overflow-hidden rounded-xl border border-accent/30 bg-accent-soft/40 px-4 py-3.5">
          <div className="flex items-center gap-2 text-[13px] font-medium text-accent-soft-ink">
            <Sparkles className="size-4 animate-pulse" />Analysing the call…
          </div>
          <p className="mt-1 text-[12.5px] text-ink-3">The AI is reading the transcript and checking every quote against it. This usually takes 10–30 seconds.</p>
          <div className="mt-3 space-y-2"><Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>
        </div>
      );
    case 'skipped':
      return shell(<Circle className="size-4" />, 'Nothing to analyse', data.skipReason === 'no_transcript' ? 'The call has no transcript.' : 'The customer did not really speak on this call (voicemail, silence or a hang-up).', analyzeBtn('Analyse anyway'));
    case 'failed':
      return shell(<AlertTriangle className="size-4 text-warn" />, 'The analysis failed', <span className="font-mono text-[11.5px]">{data.error ?? 'Unknown error'}</span>, analyzeBtn('Try again'));
    default:
      if (!data.insightsEnabled) return shell(<Sparkles className="size-4" />, 'AI call insights are off', 'Set CALL_INSIGHTS_ENABLED=true on the server to analyse calls automatically when they end.');
      if (!finalized) return shell(<Sparkles className="size-4" />, 'AI summary after the call', 'The call is analysed automatically as soon as it ends.');
      return shell(<Sparkles className="size-4" />, 'Not analysed yet', 'This call ended before AI insights were switched on.', analyzeBtn('Analyse now'));
  }
}

function Completed({ data, insights: i, onReanalyze, reanalyzing }: { data: Schemas['CallInsights']; insights: Insights; onReanalyze: () => void; reanalyzing: boolean }) {
  const trend = i.customer.sentiment_trend;
  const TrendIcon = trend === 'improving' ? ArrowUpRight : trend === 'declining' ? ArrowDownRight : ArrowRight;
  const unverified = data.validationFlags.filter((f) => f.startsWith('unverified_quote')).length;
  return (
    <div className="space-y-5">
      {/* Headline card */}
      <div className="rounded-xl border border-line bg-surface p-4 shadow-card">
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-soft-ink"><Sparkles className="size-4" /></span>
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-semibold leading-snug text-ink" dir="auto">{i.headline}</p>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-2" dir="auto">{i.summary}</p>
          </div>
        </div>
        <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
          <Badge tone={OUTCOME_TONE[i.outcome.result] ?? 'neutral'}>{humanize(i.outcome.result)}</Badge>
          <Badge tone={sentimentTone(i.customer.sentiment)}>
            {sentimentLabel(i.customer.sentiment)}<TrendIcon className="size-3" aria-label={`sentiment ${trend}`} />
          </Badge>
          <Badge tone="neutral">Interest: {humanize(i.customer.interest_level)}</Badge>
          {data.overallScore != null && <Badge tone={scoreTone(data.overallScore)}>Agent {data.overallScore.toFixed(1)}/5</Badge>}
        </div>
        {i.outcome.detail && <p className="mt-2 text-[12.5px] text-ink-3" dir="auto">{i.outcome.detail}</p>}
      </div>

      {i.key_points.length > 0 && (
        <Section title="Key points">
          <ul className="space-y-1.5">
            {i.key_points.map((p, n) => (
              <li key={n} className="flex gap-2 text-[13px] text-ink" dir="auto"><span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent" />{p}</li>
            ))}
          </ul>
        </Section>
      )}

      {i.next_actions.length > 0 && (
        <Section title="Next actions" icon={<ListChecks className="size-3.5" />}>
          <ul className="divide-y divide-line rounded-lg border border-line">
            {i.next_actions.map((a, n) => (
              <li key={n} className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-[13px]">
                <Badge tone={PRIORITY[a.priority] ?? 'neutral'}>{humanize(a.priority)}</Badge>
                <span className="min-w-0 flex-1 text-ink" dir="auto">{a.action}</span>
                <span className="text-xs text-ink-3">{OWNER[a.owner] ?? humanize(a.owner)}{a.due ? ` · ${a.due}` : ''}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {i.facts.length > 0 && (
        <Section title="What the customer said" hint="Each quote is checked word for word against the transcript.">
          <ul className="space-y-2">
            {i.facts.map((f, n) => (
              <li key={n} className="rounded-lg bg-surface-2 px-3 py-2 text-[13px]">
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span className="text-ink-3">{humanize(f.label)}</span>
                  <span className="font-medium text-ink" dir="auto">{f.value}</span>
                </div>
                <Evidence quote={f.quote} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {(i.customer_needs.length > 0 || i.objections.length > 0) && (
        <div className="grid gap-5 sm:grid-cols-2">
          {i.customer_needs.length > 0 && (
            <Section title="Customer needs">
              <ul className="space-y-1.5">
                {i.customer_needs.map((c, n) => (
                  <li key={n} className="flex gap-2 text-[13px]" dir="auto">
                    {c.addressed ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-good" aria-label="addressed" /> : <Circle className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-label="not addressed" />}
                    <span className={c.addressed ? 'text-ink' : 'text-ink-2'}>{c.need}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {i.objections.length > 0 && (
            <Section title="Objections">
              <ul className="space-y-2">
                {i.objections.map((o, n) => (
                  <li key={n} className="text-[13px]">
                    <div className="flex items-start justify-between gap-2"><span className="text-ink" dir="auto">{o.objection}</span><Badge tone={HANDLING[o.handling]?.[1] ?? 'neutral'}>{HANDLING[o.handling]?.[0] ?? humanize(o.handling)}</Badge></div>
                    <Evidence quote={o.quote} />
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      )}

      <Section title="Agent scorecard" hint="How the AI agent handled the call, 1 (poor) to 5 (excellent).">
        <ul className="space-y-2.5">
          {i.agent_scorecard.map((s) => (
            <li key={s.criterion} className="text-[13px]">
              <div className="flex items-center gap-3">
                <span className="w-44 shrink-0 text-ink-2">{CRITERIA[s.criterion] ?? humanize(s.criterion)}</span>
                <div className="flex flex-1 gap-1" role="img" aria-label={`${s.score} out of 5`}>
                  {[1, 2, 3, 4, 5].map((k) => (
                    <span key={k} className={cn('h-1.5 flex-1 rounded-full', k <= s.score ? barColor(s.score) : 'bg-surface-3')} />
                  ))}
                </div>
                <span className="w-7 text-right font-medium tabular-nums text-ink">{s.score}/5</span>
              </div>
              {s.note && <p className="mt-0.5 pl-0 text-[12px] text-ink-3 sm:pl-[11.75rem]" dir="auto">{s.note}</p>}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Compliance" icon={i.compliance_flags.length ? <ShieldAlert className="size-3.5" /> : <ShieldCheck className="size-3.5" />}>
        {i.compliance_flags.length === 0 ? (
          <p className="flex items-center gap-2 text-[13px] text-good"><ShieldCheck className="size-4" />No compliance issues found.</p>
        ) : (
          <ul className="space-y-2">
            {i.compliance_flags.map((c, n) => (
              <li key={n} className="rounded-lg border border-line px-3 py-2 text-[13px]">
                <div className="flex flex-wrap items-center gap-2"><Badge tone={SEVERITY[c.severity] ?? 'neutral'}>{humanize(c.severity)}</Badge><span className="font-medium text-ink">{humanize(c.type)}</span></div>
                <p className="mt-1 text-ink-2" dir="auto">{c.detail}</p>
                <Evidence quote={c.quote} />
              </li>
            ))}
          </ul>
        )}
      </Section>

      {i.coaching_tips.length > 0 && (
        <Section title="Coaching tips" icon={<Lightbulb className="size-3.5" />}>
          <ul className="space-y-1.5">
            {i.coaching_tips.map((t, n) => <li key={n} className="text-[13px] text-ink-2" dir="auto">{t}</li>)}
          </ul>
        </Section>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-3 text-[11.5px] text-ink-3">
        <span className={cn('inline-flex items-center gap-1', unverified ? 'text-warn' : '')}>
          {unverified ? <AlertTriangle className="size-3" /> : <CheckCircle2 className="size-3" />}
          {i.evidence.verified}/{i.evidence.checked} quotes verified{unverified ? ` · ${unverified} unverifiable quote${unverified > 1 ? 's' : ''} removed` : ''}
        </span>
        <span>{data.modelId}</span>
        <span>{data.promptVersion}</span>
        {data.analyzedAt && <span>{fmtDateTime(data.analyzedAt)}</span>}
        <Button size="sm" variant="ghost" className="ml-auto" icon={<RefreshCw className="size-3.5" />} loading={reanalyzing} onClick={onReanalyze}>Re-analyse</Button>
      </div>
    </div>
  );
}

function Section({ title, hint, icon, children }: { title: string; hint?: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section>
      <h5 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-ink-3">{icon}{title}</h5>
      {hint && <p className="-mt-1 mb-2 text-[12px] text-ink-3">{hint}</p>}
      {children}
    </section>
  );
}

function Evidence({ quote }: { quote: string | null }) {
  if (!quote) return null;
  return (
    <p className="mt-1.5 flex gap-1.5 text-[12.5px] italic text-ink-3" dir="auto">
      <Quote className="mt-0.5 size-3 shrink-0 not-italic" aria-hidden />“{quote}”
    </p>
  );
}

const scoreTone = (s: number): Tone => (s >= 4 ? 'good' : s >= 3 ? 'accent' : s >= 2 ? 'warn' : 'bad');
const barColor = (s: number) => (s >= 4 ? 'bg-good' : s >= 3 ? 'bg-accent' : s >= 2 ? 'bg-warn' : 'bg-bad');
