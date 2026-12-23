import { BookOpen, Check, CircleAlert, Info, MapPin, Phone, Plus, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import type { ArticleCreate, KnowledgeArticle, Lead, PhoneNumber } from '@/api/client';
import { useArticles, useLeadSearch, usePhoneNumbers, useSystemInfo } from '@/api/queries';
import { Badge, Button, EmptyState, Field, Input, Select, Skeleton, Switch, Textarea } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { humanize } from '@/lib/labels';
import { describeBackoff, type PolicyShape } from './campaign-utils';

// ================================================================================================ shared bits
export function ChoiceCard({ selected, onSelect, icon, title, description, children }: {
  selected: boolean; onSelect: () => void; icon: ReactNode; title: string; description: string; children?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'relative flex w-full cursor-pointer gap-3 rounded-xl border p-4 text-left transition',
        selected ? 'border-accent bg-accent-soft/50 ring-3 ring-[var(--ring)]' : 'border-line bg-surface hover:border-line-strong',
      )}
    >
      <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', selected ? 'bg-accent text-white' : 'bg-surface-2 text-ink-3')}>{icon}</span>
      <span className="min-w-0">
        <span className="block font-medium text-ink">{title}</span>
        <span className="mt-0.5 block text-[13px] text-ink-3">{description}</span>
        {children}
      </span>
      {selected && <Check className="absolute top-3 right-3 size-4 text-accent" />}
    </button>
  );
}

export function Callout({ tone = 'info', children }: { tone?: 'info' | 'warn'; children: ReactNode }) {
  return (
    <div className={cn('flex gap-2.5 rounded-lg px-3.5 py-2.5 text-[13px]', tone === 'warn' ? 'bg-warn-soft text-warn' : 'bg-accent-soft text-accent-soft-ink')}>
      {tone === 'warn' ? <CircleAlert className="mt-0.5 size-4 shrink-0" /> : <Info className="mt-0.5 size-4 shrink-0" />}
      <div>{children}</div>
    </div>
  );
}

const hours = Array.from({ length: 25 }, (_, h) => h);
const hh = (h: number) => (h === 24 ? '24:00 (midnight)' : `${String(h).padStart(2, '0')}:00`);
const BACKOFF_PRESETS: { label: string; value: number[] }[] = [
  { label: 'Standard: 30m → 4h → 1d', value: [30, 240, 1440] },
  { label: 'Fast: 15m → 1h → 3h', value: [15, 60, 180] },
  { label: 'Gentle: 4h → 1d → 2d', value: [240, 1440, 2880] },
  { label: 'Daily: 1d', value: [1440] },
];

// ================================================================================================ policy
export function PolicyEditor({ value, onChange }: { value: PolicyShape; onChange: (p: PolicyShape) => void }) {
  const set = <K extends keyof PolicyShape>(k: K, v: PolicyShape[K]) => onChange({ ...value, [k]: v });
  const presetKey = BACKOFF_PRESETS.find((p) => p.value.join() === value.retryBackoffMinutes.join())?.label ?? 'custom';
  const windowInvalid = value.callingWindow.endHour <= value.callingWindow.startHour;
  return (
    <div className="grid gap-5 sm:grid-cols-2">
      <Field label="Calling window" hint="In each lead's own timezone. Calls never start outside it." error={windowInvalid ? 'The window must end after it starts.' : null}>
        <div className="flex items-center gap-2">
          <Select value={value.callingWindow.startHour} onChange={(e) => set('callingWindow', { ...value.callingWindow, startHour: Number(e.target.value) })} aria-label="Window start">
            {hours.slice(0, 24).map((h) => <option key={h} value={h}>{hh(h)}</option>)}
          </Select>
          <span className="text-ink-3">to</span>
          <Select value={value.callingWindow.endHour} onChange={(e) => set('callingWindow', { ...value.callingWindow, endHour: Number(e.target.value) })} aria-label="Window end">
            {hours.slice(1).map((h) => <option key={h} value={h}>{hh(h)}</option>)}
          </Select>
        </div>
      </Field>
      <Field label="Attempts per lead" hint="Unanswered calls are retried until this many attempts.">
        <Select value={value.maxAttempts} onChange={(e) => set('maxAttempts', Number(e.target.value))}>
          {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n} {n === 1 ? 'attempt' : 'attempts'}</option>)}
        </Select>
      </Field>
      <Field label="Retry spacing" hint={`Wait between attempts: ${describeBackoff(value.retryBackoffMinutes)}. The last gap repeats.`}>
        <Select value={presetKey} onChange={(e) => { const p = BACKOFF_PRESETS.find((x) => x.label === e.target.value); if (p) set('retryBackoffMinutes', p.value); }}>
          {BACKOFF_PRESETS.map((p) => <option key={p.label} value={p.label}>{p.label}</option>)}
          {presetKey === 'custom' && <option value="custom">Custom: {describeBackoff(value.retryBackoffMinutes)}</option>}
        </Select>
      </Field>
      <Field label="Calls at the same time" hint="Upper limit of simultaneous calls in this campaign.">
        <Select value={value.maxConcurrentCalls} onChange={(e) => set('maxConcurrentCalls', Number(e.target.value))}>
          {[1, 2, 3, 5, 10, 20].map((n) => <option key={n} value={n}>{n}</option>)}
        </Select>
      </Field>
      <Field label="Maximum call length" hint="The AI wraps up politely before this limit.">
        <Select value={value.maxCallSeconds} onChange={(e) => set('maxCallSeconds', Number(e.target.value))}>
          {[120, 180, 300, 480].map((s) => <option key={s} value={s}>{s / 60} minutes</option>)}
        </Select>
      </Field>
      <Field label="Record calls" hint="Keeps the audio of every answered call so it can be played back from the call details. Tell customers the call may be recorded where the law requires it." className="sm:col-span-2">
        <Switch checked={value.recordCalls !== false} onChange={(v) => set('recordCalls', v)} label={value.recordCalls !== false ? 'Recording on' : 'Recording off'} />
      </Field>
    </div>
  );
}

// ================================================================================================ prompt templates
/** Mirrors the server's placeholders (src/modules/nova/prompt-builder.ts); unknown ones are rejected by the API. */
export const PLACEHOLDERS = [
  { token: '{{first_name}}', label: 'First name', sample: 'Sam' },
  { token: '{{rejection_reason}}', label: 'Rejection reason', sample: 'the reported monthly income was below the requirement' },
  { token: '{{agent_name}}', label: 'Agent name', sample: 'Adam' },
] as const;
const KNOWN = new Set<string>(PLACEHOLDERS.map((p) => p.token.slice(2, -2)));
export const unknownPlaceholders = (t: string) => [...new Set([...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!))].filter((k) => !KNOWN.has(k));
export const renderSample = (t: string, agentName = 'Adam') =>
  t.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => (k === 'agent_name' ? agentName : (PLACEHOLDERS.find((p) => p.token === `{{${k}}}`)?.sample ?? '')));
export const PROMPT_MIN = 20;

/** Problem with a template (null = ok): mirrors the API's validation so saving never surprises. */
export function templateError(text: string, min = PROMPT_MIN): string | null {
  if (text.trim().length < min) return `Write at least ${min} characters.`;
  const bad = unknownPlaceholders(text);
  return bad.length ? `Unknown placeholder ${bad.map((b) => `{{${b}}}`).join(', ')}. Use the buttons below the editor.` : null;
}

/** A prompt template with placeholder chips and a live preview rendered with a sample lead. */
export function TemplateEditor({ label, value, onChange, placeholder, rows = 11, agentName, previewTitle = 'Preview with a sample lead', hint }: {
  label: ReactNode; value: string; onChange: (v: string) => void; placeholder: string; rows?: number; agentName?: string; previewTitle?: string; hint?: ReactNode;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const bad = unknownPlaceholders(value);
  const insert = (token: string) => {
    const el = ref.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + token + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  };
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-3">
          <span className="text-[13px] font-medium">{label}</span>
          <span className={cn('text-xs tabular', value.length > 8000 ? 'text-bad' : 'text-ink-3')}>{value.length} / 8000</span>
        </div>
        <Textarea ref={ref} rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} dir="auto"
          className={cn('font-mono text-[13px]', bad.length > 0 && 'border-warn')} style={{ height: `calc(${rows} * 1.625em + 18px)` }} />
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-ink-3">Insert:</span>
          {PLACEHOLDERS.map((p) => (
            <button key={p.token} type="button" title={p.label} onClick={() => insert(p.token)} className="cursor-pointer rounded-md border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11.5px] text-ink-2 hover:border-accent hover:text-accent">
              {p.token}
            </button>
          ))}
        </div>
        {bad.length > 0 ? <p className="mt-1.5 text-xs text-warn">Unknown placeholder {bad.map((b) => `{{${b}}}`).join(', ')}: it would be read as empty.</p>
          : hint ? <p className="mt-1.5 text-xs text-ink-3">{hint}</p> : null}
      </div>
      <div>
        <span className="mb-1.5 block text-[13px] font-medium">{previewTitle}</span>
        <PromptPreview text={value} agentName={agentName} rows={rows} />
      </div>
    </div>
  );
}

/** rows: match a side-by-side editor's height; otherwise grows up to a cap. */
export function PromptPreview({ text, agentName, rows, empty = 'The text appears here as the AI will read it.' }: { text: string; agentName?: string; rows?: number; empty?: string }) {
  return (
    <div dir="auto" style={rows ? { height: `calc(${rows} * 1.625em + 18px)` } : undefined}
      className={cn('overflow-auto rounded-lg border border-line bg-surface-2 px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-ink-2', !rows && 'max-h-96 min-h-12')}>
      {text.trim() ? renderSample(text, agentName) : <span className="text-ink-3">{empty}</span>}
    </div>
  );
}

// ================================================================================================ buyer names
/** buyerId -> spoken name. A buyer missing from the map uses its default name. */
export type BuyerNamesDraft = Record<string, string>;
export interface BuyerRow { id: string; name: string; defaultDisplayName: string }

/** Only the names that differ from the default are sent (the API ignores the rest anyway). */
export const buyerNamesBody = (draft: BuyerNamesDraft, buyers: BuyerRow[]) =>
  buyers.filter((b) => draft[b.id] !== undefined && draft[b.id]!.trim() && draft[b.id]!.trim() !== b.defaultDisplayName).map((b) => ({ buyerId: b.id, displayName: draft[b.id]!.trim() }));
export const buyerNamesError = (draft: BuyerNamesDraft, buyers: BuyerRow[]) =>
  buyers.some((b) => draft[b.id] !== undefined && !draft[b.id]!.trim()) ? 'A buyer name cannot be empty. Reset it to use the default.' : null;

/**
 * What the AI calls each buyer when it transfers a call. Buyers and routing are fixed; only the spoken name changes,
 * and each field starts with the buyer's default name.
 */
export function BuyerNamesEditor({ value, onChange, buyers, loading }: { value: BuyerNamesDraft; onChange: (v: BuyerNamesDraft) => void; buyers: BuyerRow[]; loading?: boolean }) {
  if (loading) return <Skeleton className="h-32" />;
  if (!buyers.length) return <p className="text-[13px] text-ink-3">No active buyers. Calls that need a person end with a callback.</p>;
  const set = (id: string, v: string) => onChange({ ...value, [id]: v });
  const reset = (id: string) => { const next = { ...value }; delete next[id]; onChange(next); };
  return (
    <div className="divide-y divide-line rounded-lg border border-line">
      {buyers.map((b) => {
        const current = value[b.id] ?? b.defaultDisplayName;
        const custom = current.trim() !== b.defaultDisplayName;
        const empty = !current.trim();
        return (
          <div key={b.id} className="grid gap-x-4 gap-y-1.5 px-3.5 py-3 sm:grid-cols-[200px_1fr]">
            <div className="min-w-0 pt-1.5">
              <p className="truncate font-mono text-[12.5px] text-ink">{b.name}</p>
              <p className="truncate text-xs text-ink-3">Default: {b.defaultDisplayName}</p>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Input value={current} maxLength={120} onChange={(e) => set(b.id, e.target.value)} aria-label={`Spoken name for ${b.name}`} className={cn(empty && 'border-warn')} dir="auto" />
                {custom && <Button size="sm" variant="ghost" onClick={() => reset(b.id)}>Reset</Button>}
              </div>
              <p className="mt-1 text-xs text-ink-3">
                {empty ? <span className="text-warn">Empty: reset to use the default.</span> : <>“I'm connecting you to <span className="text-ink-2">{current.trim()}</span> now.”</>}
                {custom && !empty && <Badge tone="accent" className="ml-2">Custom</Badge>}
              </p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ================================================================================================ knowledge
export interface KnowledgeDraft {
  scope: 'all' | 'selected';
  articleIds: string[];
  newArticles: ArticleCreate[];
}

/** ownArticles: answers already written for this campaign (editing an existing campaign); selectable like library ones. */
export function KnowledgeEditor({ value, onChange, ownArticles = [] }: { value: KnowledgeDraft; onChange: (v: KnowledgeDraft) => void; ownArticles?: KnowledgeArticle[] }) {
  const library = useArticles();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const toggle = (id: string) =>
    onChange({ ...value, articleIds: value.articleIds.includes(id) ? value.articleIds.filter((x) => x !== id) : [...value.articleIds, id] });
  const articles = [...ownArticles, ...(library.data ?? [])].filter((a) => a.approved && (!q.trim() || `${a.title} ${a.topic} ${a.answer}`.toLowerCase().includes(q.trim().toLowerCase())));
  const selectedCount = value.articleIds.length + value.newArticles.length;

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup">
        <ChoiceCard selected={value.scope === 'selected'} onSelect={() => onChange({ ...value, scope: 'selected' })} icon={<ShieldCheck className="size-4" />}
          title="Only the answers I choose" description="The AI answers only from this campaign's selection. Anything else goes to a specialist." />
        <ChoiceCard selected={value.scope === 'all'} onSelect={() => onChange({ ...value, scope: 'all' })} icon={<BookOpen className="size-4" />}
          title="The whole approved library" description="Every approved answer, kept up to date as the library changes." />
      </div>

      {value.scope === 'selected' && selectedCount === 0 && <Callout tone="warn">Choose at least one answer or write a new one.</Callout>}

      <div>
        <div className="mb-2 flex items-center justify-between gap-3">
          <p className="text-[13px] font-medium">
            Approved answers {value.scope === 'all' && <span className="font-normal text-ink-3">(optional: pin specific versions)</span>}
          </p>
          <div className="relative w-64">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search answers" className="h-9 pl-9" aria-label="Search answers" />
          </div>
        </div>
        {library.isLoading ? <Skeleton className="h-32" /> : articles.length === 0 ? (
          <EmptyState title="No approved answers in the library" description="Write one below; it will belong to this campaign." className="rounded-xl border border-dashed border-line py-8" />
        ) : (
          <ul className="grid gap-2 lg:grid-cols-2">
            {articles.map((a) => {
              const on = value.articleIds.includes(a.id);
              return (
                <li key={a.id}>
                  <button type="button" onClick={() => toggle(a.id)} aria-pressed={on}
                    className={cn('flex w-full cursor-pointer gap-3 rounded-xl border p-3 text-left transition', on ? 'border-accent bg-accent-soft/40' : 'border-line hover:border-line-strong')}>
                    <span className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border', on ? 'border-accent bg-accent text-white' : 'border-line-strong')}>{on && <Check className="size-3" />}</span>
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-ink">{a.title}</span>
                        <Badge tone="neutral" className="shrink-0">{humanize(a.topic)} · v{a.version}</Badge>
                        {a.campaignId && <Badge tone="accent" className="shrink-0">This campaign</Badge>}
                      </span>
                      <span className="mt-1 line-clamp-2 block text-xs text-ink-3">{a.answer}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {value.newArticles.length > 0 && (
        <div>
          <p className="mb-2 text-[13px] font-medium">New answers for this campaign</p>
          <ul className="space-y-2">
            {value.newArticles.map((a, i) => (
              <li key={i} className="flex items-start justify-between gap-3 rounded-xl border border-accent/40 bg-accent-soft/30 p-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2"><span className="text-[13px] font-medium">{a.title}</span><Badge tone="accent">{humanize(a.topic)}</Badge><Badge tone="good">New</Badge></div>
                  <p className="mt-1 text-xs text-ink-2">{a.answer}</p>
                </div>
                <Button size="sm" variant="ghost" aria-label="Remove answer" onClick={() => onChange({ ...value, newArticles: value.newArticles.filter((_, j) => j !== i) })}><Trash2 className="size-4" /></Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {adding ? (
        <NewArticleForm onCancel={() => setAdding(false)} onAdd={(a) => { onChange({ ...value, newArticles: [...value.newArticles, a] }); setAdding(false); }} />
      ) : (
        <Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>Write a new answer for this campaign</Button>
      )}
      <p className="text-xs text-ink-3">New answers belong to this campaign only. They never change what other campaigns say.</p>
    </div>
  );
}

function NewArticleForm({ onAdd, onCancel }: { onAdd: (a: ArticleCreate) => void; onCancel: () => void }) {
  const sys = useSystemInfo();
  const topics = sys.data?.knowledgeTopics ?? [];
  const [topic, setTopic] = useState('');
  const [title, setTitle] = useState('');
  const [answer, setAnswer] = useState('');
  const [keywords, setKeywords] = useState('');
  const ok = topic && title.trim() && answer.trim();
  return (
    <div className="space-y-4 rounded-xl border border-line bg-surface-2/60 p-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Topic" hint="What the customer is asking about.">
          <Select value={topic} onChange={(e) => setTopic(e.target.value)}>
            <option value="" disabled>Choose a topic</option>
            {topics.map((t) => <option key={t} value={t}>{humanize(t)}</option>)}
          </Select>
        </Field>
        <Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Review time for this campaign" maxLength={200} /></Field>
      </div>
      <Field label="Answer" hint="What the AI may say, in plain spoken words. Placeholders like {{required_monthly_income}} are filled from the lead.">
        <Textarea rows={3} value={answer} onChange={(e) => setAnswer(e.target.value)} maxLength={2000} placeholder="Once we receive your documents, a review usually takes two to three business days." />
      </Field>
      <Field label="Keywords" optional hint="Comma separated. Help match questions phrased differently.">
        <Input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="how long, days, when" />
      </Field>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!ok} onClick={() => onAdd({
          topic: topic as ArticleCreate['topic'], title: title.trim(), answer: answer.trim(), approved: true,
          keywords: keywords.split(',').map((k) => k.trim()).filter((k) => k.length >= 2).slice(0, 30),
        })}>Add answer</Button>
      </div>
    </div>
  );
}

// ================================================================================================ caller ID
export interface CallerIdDraft {
  mode: 'fixed' | 'local_presence';
  phoneNumberId: string | null;
}
const isTollFree = (e164: string) => /^\+18(00|33|44|55|66|77|88)/.test(e164);

export function CallerIdEditor({ value, onChange }: { value: CallerIdDraft; onChange: (v: CallerIdDraft) => void }) {
  const numbers = usePhoneNumbers();
  const sys = useSystemInfo();
  const [q, setQ] = useState('');
  const active = (numbers.data ?? []).filter((n) => n.active);
  const withRegion = active.filter((n) => n.region).length;
  const list = active.filter((n) => !q.trim() || `${n.e164} ${n.label} ${n.region ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup">
        <ChoiceCard selected={value.mode === 'fixed'} onSelect={() => onChange({ ...value, mode: 'fixed' })} icon={<Phone className="size-4" />}
          title="One number for every lead" description="Every call comes from the number you pick below." />
        <ChoiceCard selected={value.mode === 'local_presence'} onSelect={() => onChange({ ...value, mode: 'local_presence' })} icon={<MapPin className="size-4" />}
          title="Local number per lead" description="Each lead sees a number from their own region, which raises answer rates." />
      </div>

      {value.mode === 'local_presence' && (
        <Callout>
          For each lead the system picks, in order: a number in the lead's <b>region</b> → the closest <b>area code</b> → a number in the same <b>country</b> → the
          number below → the platform default. It never uses a number from another country.
          {withRegion === 0 && <span className="mt-1 block font-medium">None of your numbers has a region yet, so matching uses area codes only.</span>}
        </Callout>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between gap-3">
          <p className="text-[13px] font-medium">{value.mode === 'fixed' ? 'Number to call from' : 'Fallback number'} <span className="font-normal text-ink-3">({active.length} available)</span></p>
          <div className="relative w-64">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number, label, region" className="h-9 pl-9" aria-label="Search numbers" />
          </div>
        </div>
        <div className="max-h-72 overflow-auto rounded-xl border border-line">
          <NumberRow selected={value.phoneNumberId === null} onSelect={() => onChange({ ...value, phoneNumberId: null })}
            e164={sys.data?.twilioFromNumber ?? 'TWILIO_FROM_NUMBER'} label="Platform default" note="From the server configuration" />
          {numbers.isLoading ? <div className="p-3"><Skeleton className="h-8" /></div> : list.map((n) => (
            <NumberRow key={n.id} selected={value.phoneNumberId === n.id} onSelect={() => onChange({ ...value, phoneNumberId: n.id })} e164={n.e164} label={n.label} number={n} />
          ))}
        </div>
      </div>
    </div>
  );
}

function NumberRow({ selected, onSelect, e164, label, note, number }: { selected: boolean; onSelect: () => void; e164: string; label: string; note?: string; number?: PhoneNumber }) {
  return (
    <button type="button" onClick={onSelect} role="radio" aria-checked={selected}
      className={cn('flex w-full cursor-pointer items-center gap-3 border-b border-line px-3.5 py-2.5 text-left last:border-b-0', selected ? 'bg-accent-soft/50' : 'hover:bg-surface-2')}>
      <span className={cn('flex size-4 shrink-0 items-center justify-center rounded-full border', selected ? 'border-accent' : 'border-line-strong')}>{selected && <span className="size-2 rounded-full bg-accent" />}</span>
      <span className="font-mono text-[13px] text-ink">{e164}</span>
      <span className="truncate text-[13px] text-ink-3">{label}</span>
      <span className="ml-auto flex shrink-0 gap-1.5">
        {note && <span className="text-xs text-ink-3">{note}</span>}
        {number?.region && <Badge tone="neutral"><MapPin className="size-3" />{number.region}</Badge>}
        {number && isTollFree(number.e164) && <Badge tone="neutral">Toll-free</Badge>}
        {number?.label.includes('verified caller ID') && <Badge tone="accent">Verified</Badge>}
      </span>
    </button>
  );
}

// ================================================================================================ leads
export function LeadPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState('');
  const leads = useLeadSearch(q);
  const known = useRef(new Map<string, Lead>());
  for (const l of leads.data ?? []) known.current.set(l.id, l);
  const visible = leads.data ?? [];
  const selectable = visible.filter((l) => !l.doNotCall);
  const allOn = selectable.length > 0 && selectable.every((l) => value.includes(l.id));
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-80">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or phone" className="pl-9" aria-label="Search leads" />
        </div>
        <div className="flex items-center gap-3 text-[13px]">
          <span className="text-ink-2"><b className="text-ink tabular">{value.length}</b> selected</span>
          {value.length > 0 && <Button size="sm" variant="ghost" onClick={() => onChange([])}>Clear</Button>}
        </div>
      </div>
      <div className="max-h-96 overflow-auto rounded-xl border border-line">
        <table className="w-full text-[13px]">
          <thead className="sticky top-0 z-10 bg-surface-2">
            <tr className="text-left text-xs text-ink-3">
              <th className="w-10 px-3 py-2">
                <input type="checkbox" aria-label="Select all visible" checked={allOn} onChange={() => onChange(allOn ? value.filter((id) => !selectable.some((l) => l.id === id)) : [...new Set([...value, ...selectable.map((l) => l.id)])])} className="size-4 cursor-pointer accent-[var(--accent)]" />
              </th>
              <th className="px-3 py-2 font-medium">Lead</th>
              <th className="px-3 py-2 font-medium">Phone</th>
              <th className="px-3 py-2 font-medium">Region</th>
              <th className="px-3 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {leads.isLoading ? (
              <tr><td colSpan={5} className="p-3"><Skeleton className="h-8" /></td></tr>
            ) : visible.length === 0 ? (
              <tr><td colSpan={5} className="px-3 py-8 text-center text-ink-3">No leads found.</td></tr>
            ) : visible.map((l) => {
              const on = value.includes(l.id);
              return (
                <tr key={l.id} onClick={() => !l.doNotCall && toggle(l.id)} className={cn('border-t border-line', l.doNotCall ? 'opacity-55' : 'cursor-pointer hover:bg-surface-2', on && 'bg-accent-soft/40')}>
                  <td className="px-3 py-2"><input type="checkbox" checked={on} disabled={l.doNotCall} onChange={() => toggle(l.id)} onClick={(e) => e.stopPropagation()} aria-label={`Select ${l.firstName}`} className="size-4 cursor-pointer accent-[var(--accent)]" /></td>
                  <td className="px-3 py-2"><span className="font-medium text-ink">{l.fullName}</span>{l.doNotCall && <Badge tone="bad" className="ml-2">Do not call</Badge>}</td>
                  <td className="px-3 py-2 font-mono text-ink-2">{l.phoneE164}</td>
                  <td className="px-3 py-2 text-ink-2">{[l.region, l.country].filter(Boolean).join(', ') || <span className="text-ink-3">—</span>}</td>
                  <td className="max-w-64 truncate px-3 py-2 text-ink-3">{l.rejectionReason}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((id) => {
            const l = known.current.get(id);
            return (
              <span key={id} className="inline-flex items-center gap-1 rounded-full bg-accent-soft py-0.5 pr-1 pl-2.5 text-xs text-accent-soft-ink">
                {l ? l.fullName : id.slice(0, 8)}
                <button type="button" onClick={() => toggle(id)} className="cursor-pointer rounded-full px-1 hover:bg-accent/15" aria-label="Remove">×</button>
              </span>
            );
          })}
        </div>
      )}
      <p className="text-xs text-ink-3">Use only numbers you own or have consent to call. Do-not-call leads cannot be selected.</p>
    </div>
  );
}
