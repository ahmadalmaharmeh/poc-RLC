import { ArrowLeft, ArrowRight, BookOpen, Bot, CalendarClock, Check, Copy, FastForward, History, Phone, Rocket, Settings2, SlidersHorizontal, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { ApiError, type Campaign, type CampaignCreateBody, type KnowledgeArticle } from '@/api/client';
import { useAgentProfiles, useArticles, useBuyers, useCampaign, useCreateCampaign, usePhoneNumbers, useSystemInfo } from '@/api/queries';
import { PageBody, PageHeader } from '@/components/layout/AppShell';
import { Badge, Button, Card, Field, Input, Kbd, Segmented, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { fmtRelative } from '@/lib/format';
import { humanize } from '@/lib/labels';
import { asPolicy, describeBackoff, describeWindow, type PolicyShape } from './campaign-utils';
import { AgentPicker, AgentSummary, agentFamilies, composePreview } from '../agents/agent-ui';
import {
  BuyerNamesEditor, Callout, CallerIdEditor, KnowledgeEditor, LeadPicker, PolicyEditor, PromptPreview, TemplateEditor, buyerNamesBody, templateError,
  type BuyerNamesDraft, type BuyerRow, type CallerIdDraft, type KnowledgeDraft,
} from './editors';

type StepId = 'basics' | 'agent' | 'knowledge' | 'caller' | 'leads' | 'review';
const STEPS: { id: StepId; title: string; hint: string; icon: typeof Bot; optional?: boolean }[] = [
  { id: 'basics', title: 'Basics', hint: 'Name and when to call', icon: Settings2 },
  { id: 'agent', title: 'Agent & instructions', hint: 'Who calls, and about what', icon: Bot },
  { id: 'knowledge', title: 'Knowledge', hint: 'Default: the whole library', icon: BookOpen, optional: true },
  { id: 'caller', title: 'Caller ID', hint: 'Default: platform number', icon: Phone, optional: true },
  { id: 'leads', title: 'Leads', hint: 'Can be added later', icon: Users, optional: true },
  { id: 'review', title: 'Review', hint: 'Check and create', icon: Rocket },
];
const REQUIRED: StepId[] = ['basics', 'agent'];
const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

interface Draft {
  name: string;
  policy: PolicyShape;
  agentVersionId: string;
  instructions: string;
  buyerNames: BuyerNamesDraft;
  knowledge: KnowledgeDraft;
  callerId: CallerIdDraft;
  leadIds: string[];
  start: 'now' | 'later';
  startAt: string;
}

const DEFAULT_POLICY: PolicyShape = { maxAttempts: 3, retryBackoffMinutes: [30, 240, 1440], maxConcurrentCalls: 2, callingWindow: { startHour: 9, endHour: 20 }, maxCallSeconds: 300, recordCalls: true };
const emptyDraft = (): Draft => ({
  name: '', policy: DEFAULT_POLICY, agentVersionId: '', instructions: DEFAULT_INSTRUCTIONS, buyerNames: {},
  knowledge: { scope: 'all', articleIds: [], newArticles: [] }, callerId: { mode: 'fixed', phoneNumberId: null }, leadIds: [], start: 'now', startAt: '',
});

// ------------------------------------------------------------------------------------------------ draft persistence
/** The wizard keeps an unfinished campaign in this browser, so leaving the page never loses work. */
const DRAFT_KEY = 'rlc:campaign-draft:v1';
interface SavedDraft { draft: Draft; step: StepId; savedAt: string }
const loadSaved = (): SavedDraft | null => {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null') as SavedDraft | null; } catch { return null; }
};
const clearSaved = () => localStorage.removeItem(DRAFT_KEY);
const isDirty = (d: Draft) => JSON.stringify(d) !== JSON.stringify({ ...emptyDraft(), agentVersionId: d.agentVersionId });

/** Problems that block leaving a step (null = ok). Validation mirrors the API, so a submit never surprises. */
function stepError(step: StepId, d: Draft): string | null {
  switch (step) {
    case 'basics':
      if (!d.name.trim()) return 'Give the campaign a name.';
      if (d.policy.callingWindow.endHour <= d.policy.callingWindow.startHour) return 'The calling window must end after it starts.';
      if (d.start === 'later' && (!d.startAt || new Date(d.startAt) <= new Date())) return 'Pick a start time in the future.';
      return null;
    case 'agent':
      if (!d.agentVersionId) return 'Choose the agent who will make the calls.';
      if (templateError(d.instructions)) return `Campaign instructions: ${templateError(d.instructions)}`;
      return Object.values(d.buyerNames).some((n) => !n.trim()) ? 'A buyer name cannot be empty. Reset it to use the default.' : null;
    case 'knowledge':
      return d.knowledge.scope === 'selected' && d.knowledge.articleIds.length + d.knowledge.newArticles.length === 0 ? 'Choose at least one answer, or use the whole library.' : null;
    default:
      return null;
  }
}

/** /campaigns/new?from=<id> starts from a copy of an existing campaign (everything but its leads). */
export function CampaignCreatePage() {
  const [params] = useSearchParams();
  const fromId = params.get('from');
  const source = useCampaign(fromId ?? '', { live: false });
  const sourceOwn = useArticles(fromId ?? undefined);
  if (fromId) {
    if (source.isLoading || sourceOwn.isLoading) return <><PageHeader title="New campaign" /><PageBody><Skeleton className="h-96 rounded-xl" /></PageBody></>;
    if (source.data) return <Wizard key={fromId} initial={draftFromCampaign(source.data, sourceOwn.data ?? [])} copiedFrom={source.data.name} />;
  }
  return <Wizard key="new" />;
}

function draftFromCampaign(c: Campaign, own: KnowledgeArticle[]): Draft {
  const ownIds = new Set(own.map((a) => a.id));
  return {
    ...emptyDraft(),
    name: `${c.name} (copy)`,
    policy: asPolicy(c.policy),
    agentVersionId: c.agentProfileVersionId,
    instructions: c.instructions ?? '',
    buyerNames: Object.fromEntries(c.buyers.filter((b) => b.custom).map((b) => [b.id, b.displayName])),
    // Shared library answers are re-pinned; the source campaign's private answers are copied as new ones.
    knowledge: {
      scope: c.knowledge.scope,
      articleIds: c.knowledge.articles.filter((a) => !ownIds.has(a.id) && a.approved).map((a) => a.id),
      newArticles: own.filter((a) => a.approved).map((a) => ({ topic: a.topic, title: a.title, keywords: a.keywords, answer: a.answer, approved: true })) as KnowledgeDraft['newArticles'],
    },
    callerId: { mode: c.callerId.mode, phoneNumberId: c.callerId.phoneNumber?.id ?? null },
  };
}

function Wizard({ initial, copiedFrom }: { initial?: Draft; copiedFrom?: string }) {
  const navigate = useNavigate();
  const create = useCreateCampaign();
  const buyerRows = useBuyerRows();
  const isCopy = initial !== undefined;
  const [saved] = useState(() => (isCopy ? null : loadSaved()));
  const [resumeOffer, setResumeOffer] = useState(saved !== null && isDirty(saved.draft));
  const [step, setStep] = useState<StepId>('basics');
  const [visited, setVisited] = useState<Set<StepId>>(new Set(['basics']));
  const [showErrors, setShowErrors] = useState(false);
  const [d, setD] = useState<Draft>(() => initial ?? emptyDraft());
  const patch = useCallback((p: Partial<Draft>) => setD((x) => ({ ...x, ...p })), []);
  const idx = STEPS.findIndex((s) => s.id === step);
  const error = stepError(step, d);
  const requiredOk = REQUIRED.every((s) => !stepError(s, d));
  const created = useRef(false);

  // Autosave (debounced) while the operator works; offered back on the next visit.
  // A duplicate is not autosaved: it can be re-opened from its source and must not replace a real draft.
  useEffect(() => {
    if (isCopy || resumeOffer || created.current || !isDirty(d)) return;
    const t = setTimeout(() => localStorage.setItem(DRAFT_KEY, JSON.stringify({ draft: d, step, savedAt: new Date().toISOString() } satisfies SavedDraft)), 400);
    return () => clearTimeout(t);
  }, [d, step, resumeOffer, isCopy]);

  const go = useCallback((to: StepId) => {
    // Moving forward requires every step before the target to be valid.
    const targetIdx = STEPS.findIndex((s) => s.id === to);
    const blocking = STEPS.slice(0, targetIdx).find((s) => stepError(s.id, d));
    if (targetIdx > idx && blocking) {
      setShowErrors(true);
      setStep(blocking.id);
      return;
    }
    setShowErrors(false);
    setVisited((v) => new Set([...v, ...STEPS.slice(0, targetIdx + 1).map((s) => s.id)]));
    setStep(to);
    window.scrollTo({ top: 0 });
  }, [d, idx]);

  const submit = () => {
    const body: CampaignCreateBody = {
      name: d.name.trim(),
      createdBy: 'console',
      policy: d.policy,
      agentProfileVersionId: d.agentVersionId,
      instructions: d.instructions.trim(),
      knowledge: { scope: d.knowledge.scope, articleIds: d.knowledge.articleIds, newArticles: d.knowledge.newArticles },
      callerId: d.callerId,
      buyerNames: buyerNamesBody(d.buyerNames, buyerRows.rows),
      leadIds: d.leadIds,
      ...(d.start === 'later' && d.startAt ? { startAt: new Date(d.startAt).toISOString() } : {}),
    } as CampaignCreateBody;
    create.mutate(body, {
      onSuccess: (c) => {
        created.current = true;
        clearSaved();
        toast.success(`Campaign “${c.name}” created`, { description: c.leads.enqueued ? `${c.leads.enqueued} lead(s) scheduled to call.` : 'Add leads any time from the campaign page.' });
        navigate(`/campaigns/${c.id}`);
      },
    });
  };

  const next = useCallback(() => {
    if (step === 'review') return submit();
    if (error) return setShowErrors(true);
    go(STEPS[idx + 1]!.id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, error, idx, go, d]);

  // Ctrl/⌘ + Enter: continue (or create on the review step).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !create.isPending) { e.preventDefault(); next(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, create.isPending]);

  const cancel = () => {
    if (!isCopy && isDirty(d) && !created.current) toast('Draft saved', { description: 'Open New campaign to continue where you left off.' });
    navigate('/campaigns');
  };

  return (
    <>
      <PageHeader
        breadcrumb={<Link to="/campaigns" className="hover:text-ink">Campaigns</Link>}
        title={copiedFrom ? 'Duplicate campaign' : 'New campaign'}
        description={copiedFrom
          ? <>Starting from <b className="font-medium text-ink-2">{copiedFrom}</b>: everything is copied except its leads. Change what you need.</>
          : 'Only a name and an agent are required; everything else has sensible defaults. Nothing is created until you confirm.'}
      />
      <PageBody>
        {resumeOffer && saved && (
          <div className="mb-5 flex flex-col items-start gap-3 rounded-xl sm:flex-row sm:items-center border border-accent/30 bg-accent-soft/60 px-4 py-3 text-[13px]">
            <History className="hidden size-4 shrink-0 text-accent sm:block" />
            <span className="flex-1 text-ink-2">
              You have an unfinished campaign{saved.draft.name.trim() ? <> “<b className="font-medium text-ink">{saved.draft.name.trim()}</b>”</> : ''} from {fmtRelative(saved.savedAt)}.
            </span>
            <div className="flex gap-2">
            <Button size="sm" onClick={() => { clearSaved(); setResumeOffer(false); }}>Start fresh</Button>
            <Button size="sm" variant="primary" onClick={() => { setD(saved.draft); setResumeOffer(false); setVisited(new Set(STEPS.slice(0, STEPS.findIndex((s) => s.id === saved.step) + 1).map((s) => s.id))); setStep(saved.step); }}>
              Resume
            </Button>
            </div>
          </div>
        )}
        <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
          {/* Mobile: compact progress */}
          <div className="lg:hidden">
            <div className="mb-1.5 flex items-center justify-between text-xs text-ink-3">
              <span>Step {idx + 1} of {STEPS.length}{STEPS[idx]!.optional ? ' · optional' : ''}</span>
              {requiredOk && step !== 'review' && <button className="cursor-pointer font-medium text-accent" onClick={() => go('review')}>Skip to review</button>}
            </div>
            <div className="flex gap-1" aria-hidden>
              {STEPS.map((s, i) => <span key={s.id} className={cn('h-1.5 flex-1 rounded-full', i <= idx ? 'bg-accent' : 'bg-surface-3')} />)}
            </div>
          </div>

          <nav aria-label="Steps" className="hidden lg:sticky lg:top-6 lg:block lg:self-start">
            <ol className="space-y-1">
              {STEPS.map((s, i) => {
                const done = visited.has(s.id) && s.id !== step && !stepError(s.id, d) && (i < idx || s.optional);
                const current = s.id === step;
                const reachable = visited.has(s.id) || i <= idx + 1 || (requiredOk && (s.optional || s.id === 'review'));
                return (
                  <li key={s.id}>
                    <button type="button" disabled={!reachable} onClick={() => go(s.id)} aria-current={current ? 'step' : undefined}
                      className={cn('flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-left transition disabled:cursor-default disabled:opacity-50', current ? 'bg-surface shadow-card ring-1 ring-line' : 'hover:bg-surface')}>
                      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                        current ? 'bg-accent text-white' : done ? 'bg-good-soft text-good' : 'bg-surface-3 text-ink-3')}>
                        {done ? <Check className="size-3.5" /> : i + 1}
                      </span>
                      <span className="min-w-0">
                        <span className={cn('flex items-center gap-1.5 text-sm font-medium', current ? 'text-ink' : 'text-ink-2')}>
                          {s.title}{s.optional && <span className="text-[11px] font-normal text-ink-3">optional</span>}
                        </span>
                        <span className="block truncate text-xs text-ink-3">{s.hint}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <p className="mt-4 px-3 text-xs text-ink-3"><Kbd>{MOD_KEY}</Kbd> + <Kbd>Enter</Kbd> to continue</p>
          </nav>

          <div className="min-w-0 space-y-4">
            <Card className="animate-in" key={step}>
              <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-4 sm:px-6">
                <div>
                  <p className="text-xs font-medium text-ink-3">Step {idx + 1} of {STEPS.length}{STEPS[idx]!.optional ? ' · optional' : ''}</p>
                  <h2 className="mt-0.5 text-lg font-semibold">{STEPS[idx]!.title}</h2>
                </div>
                {copiedFrom && <Badge tone="accent"><Copy className="size-3" />Copy</Badge>}
              </div>
              <div className="px-4 py-5 sm:px-6">
                {step === 'basics' && <BasicsStep d={d} patch={patch} />}
                {step === 'agent' && <AgentStep d={d} patch={patch} />}
                {step === 'knowledge' && <KnowledgeEditor value={d.knowledge} onChange={(knowledge) => patch({ knowledge })} />}
                {step === 'caller' && <CallerIdEditor value={d.callerId} onChange={(callerId) => patch({ callerId })} />}
                {step === 'leads' && <LeadPicker value={d.leadIds} onChange={(leadIds) => patch({ leadIds })} />}
                {step === 'review' && <ReviewStep d={d} onEdit={go} />}
              </div>
            </Card>

            {showErrors && error && <Callout tone="warn">{error}</Callout>}
            {create.error && (
              <Callout tone="warn">
                <b>Could not create the campaign.</b> {create.error.message}
                {create.error instanceof ApiError && create.error.details != null && <pre className="mt-1 text-xs whitespace-pre-wrap opacity-80">{JSON.stringify(create.error.details)}</pre>}
              </Callout>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button icon={<ArrowLeft className="size-4" />} onClick={() => (idx === 0 ? cancel() : go(STEPS[idx - 1]!.id))}>
                {idx === 0 ? 'Cancel' : 'Back'}
              </Button>
              <div className="flex items-center gap-2">
                {step !== 'review' && requiredOk && idx >= 1 && (
                  <Button variant="ghost" icon={<FastForward className="size-4" />} onClick={() => go('review')} className="hidden sm:inline-flex">Skip to review</Button>
                )}
                {step === 'review' ? (
                  <Button variant="primary" icon={<Rocket className="size-4" />} loading={create.isPending} onClick={submit}>
                    {d.leadIds.length ? `Create and schedule ${d.leadIds.length} lead${d.leadIds.length > 1 ? 's' : ''}` : 'Create campaign'}
                  </Button>
                ) : (
                  <Button variant="primary" onClick={next}>
                    Continue <ArrowRight className="size-4" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </PageBody>
    </>
  );
}

function BasicsStep({ d, patch }: { d: Draft; patch: (p: Partial<Draft>) => void }) {
  const p = d.policy;
  const custom = !samePolicy(p, DEFAULT_POLICY);
  const [open, setOpen] = useState(custom);
  return (
    <div className="space-y-6">
      <Field label="Campaign name" hint="Shown in lists and reports.">
        <Input autoFocus value={d.name} maxLength={120} onChange={(e) => patch({ name: e.target.value })} placeholder="e.g. Income re-check · December" />
      </Field>
      <div>
        <div className="mb-2 flex items-center justify-between gap-3">
          <span className="text-[13px] font-medium">Calling rules</span>
          {custom && <Button size="sm" variant="ghost" onClick={() => patch({ policy: DEFAULT_POLICY })}>Reset to defaults</Button>}
        </div>
        {open ? <PolicyEditor value={p} onChange={(policy) => patch({ policy })} /> : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
            <span>{describeWindow(p.callingWindow)} <span className="text-ink-3">lead's time</span></span>
            <span>{p.maxAttempts} attempts <span className="text-ink-3">({describeBackoff(p.retryBackoffMinutes)})</span></span>
            <span>{p.maxConcurrentCalls} at a time</span>
            <span>{p.maxCallSeconds / 60} min max</span>
            <Button size="sm" className="ml-auto" icon={<SlidersHorizontal className="size-3.5" />} onClick={() => setOpen(true)}>Customize</Button>
          </div>
        )}
      </div>
      <Field label="When to start calling" hint="Leads are called inside the calling window, starting from this time.">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented value={d.start} onChange={(start) => patch({ start })} options={[{ value: 'now', label: 'As soon as possible' }, { value: 'later', label: 'Schedule' }]} />
          {d.start === 'later' && <Input type="datetime-local" className="w-60" value={d.startAt} onChange={(e) => patch({ startAt: e.target.value })} />}
        </div>
      </Field>
    </div>
  );
}

/** Starting instructions for a new campaign (the standard income re-check flow). Fully editable. */
export const DEFAULT_INSTRUCTIONS = `Context: {{first_name}}'s loan application was not approved because {{rejection_reason}}.
Goal of this call, in this order:
1. Confirm you are speaking with {{first_name}} before saying anything about the application.
2. Briefly explain that you are calling about their recent application and the reason it was not approved.
3. Ask whether their monthly income has changed since they applied.
4. If it has, ask for the new monthly amount and repeat it back to confirm it.
5. Ask whether they can provide proof of income, such as a recent payslip or bank statement.
6. Answer their questions using approved answers only, and offer to connect them to a specialist if they want to reapply or appeal.
7. Close politely and thank them for their time.`;

/** Active buyers as editable rows (default name = the buyer's display name). */
function useBuyerRows(): { rows: BuyerRow[]; loading: boolean } {
  const buyers = useBuyers();
  const rows = useMemo(() => (buyers.data ?? []).filter((b) => b.active).map((b) => ({ id: b.id, name: b.name, defaultDisplayName: b.displayName })), [buyers.data]);
  return { rows, loading: buyers.isLoading };
}

function AgentStep({ d, patch }: { d: Draft; patch: (p: Partial<Draft>) => void }) {
  const profiles = useAgentProfiles();
  const buyers = useBuyerRows();
  const agent = profiles.data?.find((x) => x.id === d.agentVersionId) ?? null;
  // Pre-select the most recently updated agent, so the common case is one click.
  useEffect(() => {
    if (!d.agentVersionId && profiles.data?.length) patch({ agentVersionId: agentFamilies(profiles.data)[0]!.latest.id });
  }, [profiles.data, d.agentVersionId, patch]);
  return (
    <div className="space-y-7">
      <section>
        <h3 className="text-[13px] font-semibold">Who calls</h3>
        <p className="mb-3 text-xs text-ink-3">The agent's name, gender, voice and persona come from its profile.</p>
        <AgentPicker value={d.agentVersionId} onChange={(agentVersionId) => patch({ agentVersionId })} />
      </section>
      <section className="border-t border-line pt-6">
        <h3 className="text-[13px] font-semibold">Campaign instructions</h3>
        <p className="mb-3 text-xs text-ink-3">What this campaign's calls are about: the goal, what to ask, what to offer. Only this campaign uses them; the agent profile does not change.</p>
        <TemplateEditor label="Instructions" value={d.instructions} onChange={(instructions) => patch({ instructions })} agentName={agent?.name} placeholder="The goal, what to ask and what to offer in this campaign's calls…" rows={8} />
      </section>
      <section className="border-t border-line pt-6">
        <h3 className="text-[13px] font-semibold">Buyer names</h3>
        <p className="mb-3 text-xs text-ink-3">What the agent calls each buyer when it transfers a call. Buyers and routing stay the same; change a name only if this campaign should say it differently.</p>
        <BuyerNamesEditor value={d.buyerNames} onChange={(buyerNames) => patch({ buyerNames })} buyers={buyers.rows} loading={buyers.loading} />
      </section>
      {agent && (
        <details className="group rounded-lg border border-line">
          <summary className="cursor-pointer list-none px-3.5 py-2.5 text-[13px] font-medium text-ink-2 select-none group-open:border-b group-open:border-line">
            <span className="group-open:hidden">Show the full prompt the AI receives</span><span className="hidden group-open:inline">Hide the full prompt</span>
          </summary>
          <div className="space-y-2 p-3">
            <PromptPreview text={composePreview(agent, d.instructions)} agentName={agent.name} />
            <p className="text-xs text-ink-3">Then the system adds the voice style (short turns, one question at a time) and the safety rules (identity check first, no promises, approved answers only).</p>
          </div>
        </details>
      )}
    </div>
  );
}

function ReviewStep({ d, onEdit }: { d: Draft; onEdit: (s: StepId) => void }) {
  const profiles = useAgentProfiles();
  const numbers = usePhoneNumbers();
  const sys = useSystemInfo();
  const agent = profiles.data?.find((x) => x.id === d.agentVersionId) ?? null;
  const number = d.callerId.phoneNumberId ? numbers.data?.find((n) => n.id === d.callerId.phoneNumberId) : null;
  const p = d.policy;
  const startLabel = useMemo(() => (d.start === 'now' ? 'As soon as possible' : new Date(d.startAt).toLocaleString()), [d.start, d.startAt]);
  return (
    <div className="space-y-4">
      {sys.data?.telephonyMode === 'twilio' && d.leadIds.length > 0 && (
        <Callout tone="warn">Telephony is <b>live</b>: creating this campaign schedules <b>real phone calls</b> to {d.leadIds.length} lead(s) inside the calling window.</Callout>
      )}
      <Section title="Basics" icon={<Settings2 className="size-4" />} onEdit={() => onEdit('basics')}>
        <Facts rows={[
          ['Name', d.name],
          ['Calling window', `${describeWindow(p.callingWindow)} (lead's timezone)`],
          ['Attempts', `${p.maxAttempts}, spaced ${describeBackoff(p.retryBackoffMinutes)}`],
          ['Simultaneous calls', String(p.maxConcurrentCalls)],
          ['Max call length', `${p.maxCallSeconds / 60} minutes`],
          ['Call recording', p.recordCalls === false ? 'Off' : 'On'],
          ['Start', startLabel],
        ]} />
      </Section>
      <Section title="Agent & instructions" icon={<Bot className="size-4" />} onEdit={() => onEdit('agent')}>
        <div className="space-y-3">
          {agent ? <AgentSummary agent={agent} /> : <p className="text-[13px] text-warn">No agent chosen.</p>}
          <PromptPreview text={d.instructions} agentName={agent?.name} />
        </div>
      </Section>
      <Section title="Buyer names" icon={<Users className="size-4" />} onEdit={() => onEdit('agent')}>
        <BuyerNamesSummary draft={d.buyerNames} />
      </Section>
      <Section title="Knowledge" icon={<BookOpen className="size-4" />} onEdit={() => onEdit('knowledge')}>
        <p className="text-[13px] text-ink-2">
          {d.knowledge.scope === 'all'
            ? 'The AI may use the whole approved library.'
            : `The AI may use only ${count(d.knowledge.articleIds.length + d.knowledge.newArticles.length, 'selected answer')}.`}
          {d.knowledge.newArticles.length > 0 && ` Includes ${count(d.knowledge.newArticles.length, 'new answer')} written for this campaign.`}
        </p>
        {d.knowledge.newArticles.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5">{d.knowledge.newArticles.map((a, i) => <Badge key={i} tone="good">{a.title} · {humanize(a.topic)}</Badge>)}</ul>
        )}
      </Section>
      <Section title="Caller ID" icon={<Phone className="size-4" />} onEdit={() => onEdit('caller')}>
        <p className="text-[13px] text-ink-2">
          {d.callerId.mode === 'local_presence' ? 'Local number per lead, falling back to ' : 'Every call from '}
          {number
            ? <><span className="font-mono">{number.e164}</span> ({number.label})</>
            : sys.data?.twilioFromNumber ? <><span className="font-mono">{sys.data.twilioFromNumber}</span> (platform default)</> : 'the platform default number'}
        </p>
      </Section>
      <Section title="Leads" icon={<Users className="size-4" />} onEdit={() => onEdit('leads')}>
        <p className="text-[13px] text-ink-2">{d.leadIds.length ? <><b>{d.leadIds.length}</b> lead(s) will be scheduled.</> : 'No leads yet. You can add them later from the campaign page.'}</p>
      </Section>
      <p className="flex items-center gap-2 text-xs text-ink-3"><CalendarClock className="size-3.5" />Everything is created in one step. If anything is invalid, nothing is created.</p>
    </div>
  );
}

function BuyerNamesSummary({ draft }: { draft: BuyerNamesDraft }) {
  const { rows } = useBuyerRows();
  const custom = buyerNamesBody(draft, rows);
  if (!custom.length) return <p className="text-[13px] text-ink-2">Default names for all {rows.length} buyer{rows.length === 1 ? '' : 's'}.</p>;
  return (
    <ul className="space-y-1 text-[13px]">
      {custom.map((c) => {
        const b = rows.find((r) => r.id === c.buyerId)!;
        return <li key={c.buyerId} className="flex flex-wrap gap-2"><span className="font-mono text-ink-3">{b.name}</span><span className="text-ink-3 line-through decoration-1">{b.defaultDisplayName}</span><span className="text-ink-3">→</span><span className="font-medium text-ink">{c.displayName}</span></li>;
      })}
      <li className="text-xs text-ink-3">Other buyers keep their default names.</li>
    </ul>
  );
}

function Section({ title, icon, onEdit, children, badge }: { title: string; icon: ReactNode; onEdit: () => void; children: ReactNode; badge?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line p-4">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 font-medium"><span className="text-ink-3">{icon}</span>{title}{badge}</div>
        <Button size="sm" variant="ghost" onClick={onEdit}>Edit</Button>
      </div>
      {children}
    </div>
  );
}

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-2">
      {rows.map(([k, v]) => (
        <div key={k} className="flex gap-2"><dt className="w-36 shrink-0 text-ink-3">{k}</dt><dd className="text-ink">{v}</dd></div>
      ))}
    </dl>
  );
}

function count(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function samePolicy(a: PolicyShape, b: PolicyShape) {
  return a.maxAttempts === b.maxAttempts && a.maxConcurrentCalls === b.maxConcurrentCalls && a.maxCallSeconds === b.maxCallSeconds
    && a.callingWindow.startHour === b.callingWindow.startHour && a.callingWindow.endHour === b.callingWindow.endHour
    && a.retryBackoffMinutes.join() === b.retryBackoffMinutes.join() && (a.recordCalls !== false) === (b.recordCalls !== false);
}
