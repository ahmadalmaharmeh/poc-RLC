import { AudioLines, Check, Mars, Play, Plus, Search, Square, UserRoundPlus, Venus } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { AgentProfile, AgentProfileCreateBody, Gender, Voice } from '@/api/client';
import { useAgentProfiles, useSaveAgent, useVoices } from '@/api/queries';
import { Badge, Button, EmptyState, Field, Input, Segmented, Skeleton } from '@/components/ui/primitives';
import { Dialog } from '@/components/ui/overlay';
import { cn } from '@/lib/cn';
import { Callout, PromptPreview, TemplateEditor, templateError } from '../campaigns/editors';
import { useVoicePreview } from './use-voice-preview';

// ================================================================================================ model
/** One agent = all versions of one profile, newest first. */
export interface AgentFamily {
  profileId: string;
  latest: AgentProfile;
  versions: AgentProfile[];
}
export function agentFamilies(all: AgentProfile[]): AgentFamily[] {
  const by = new Map<string, AgentProfile[]>();
  for (const p of all) by.set(p.profileId, [...(by.get(p.profileId) ?? []), p]);
  return [...by].map(([profileId, vs]) => {
    const versions = [...vs].sort((a, b) => b.version - a.version);
    return { profileId, latest: versions[0]!, versions };
  }).sort((a, b) => b.latest.createdAt.localeCompare(a.latest.createdAt));
}

export const GENDER_LABEL: Record<Gender, string> = { male: 'Male', female: 'Female' };
export const voiceLabel = (voices: Voice[] | undefined, id: string) => {
  const v = voices?.find((x) => x.id === id);
  return v ? `${v.label} · ${v.accent}` : id;
};

/** Client mirror of the server's layering (identity -> persona -> campaign instructions); voice style and guardrails follow. */
export function composePreview(agent: Pick<AgentProfile, 'name' | 'gender' | 'systemPrompt'>, instructions: string) {
  const identity = `Your name is ${agent.name}. You are a ${agent.gender} AI assistant.`;
  return [identity, agent.systemPrompt.trim(), instructions.trim() ? `This campaign:\n${instructions.trim()}` : ''].filter(Boolean).join('\n\n');
}

// ================================================================================================ display
export function AgentAvatar({ name, gender, size = 'md' }: { name: string; gender: Gender; size?: 'sm' | 'md' | 'lg' }) {
  const initials = name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
  const GenderIcon = gender === 'female' ? Venus : Mars;
  return (
    <span className={cn('relative inline-flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent-soft-ink',
      size === 'sm' ? 'size-8 text-xs' : size === 'lg' ? 'size-14 text-lg' : 'size-10 text-sm')} aria-hidden>
      {initials}
      <span className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full bg-surface ring-1 ring-line">
        <GenderIcon className="size-2.5 text-ink-3" />
      </span>
    </span>
  );
}

/** Gender + voice as text (identity is never colour-only). */
export function AgentMeta({ agent, className }: { agent: Pick<AgentProfile, 'gender' | 'voiceId'>; className?: string }) {
  const voices = useVoices();
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-x-1.5 text-xs text-ink-3', className)}>
      <span>{GENDER_LABEL[agent.gender]}</span><span aria-hidden>·</span>
      <span className="inline-flex items-center gap-1"><AudioLines className="size-3" />{voiceLabel(voices.data, agent.voiceId)}</span>
    </span>
  );
}

/** Compact identity card: who calls. */
export function AgentSummary({ agent, newer, action }: { agent: AgentProfile; newer?: number; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line p-3">
      <AgentAvatar name={agent.name} gender={agent.gender} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-ink">{agent.name}</span>
          <Badge tone="neutral">v{agent.version}</Badge>
          {newer ? <Badge tone="warn">v{newer} available</Badge> : null}
        </div>
        <AgentMeta agent={agent} />
        {agent.description && <p className="mt-0.5 truncate text-xs text-ink-3">{agent.description}</p>}
      </div>
      {action}
    </div>
  );
}

// ================================================================================================ voice
function VoicePicker({ gender, value, onChange, name }: { gender: Gender; value: string; onChange: (id: string) => void; name?: string }) {
  const voices = useVoices();
  const preview = useVoicePreview();
  const list = (voices.data ?? []).filter((v) => v.gender === gender);
  if (voices.isLoading) return <Skeleton className="h-16" />;
  return (
    <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Voice">
      {list.map((v) => {
        const sel = value === v.id;
        return (
          <div key={v.id} className={cn('flex items-center rounded-lg border transition', sel ? 'border-accent bg-accent-soft/50 ring-3 ring-[var(--ring)]' : 'border-line hover:border-line-strong')}>
            <button type="button" role="radio" aria-checked={sel} onClick={() => onChange(v.id)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2.5 pl-3 text-left">
              <AudioLines className={cn('size-4 shrink-0', sel ? 'text-accent' : 'text-ink-3')} />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{v.label}</span>
                <span className="block truncate text-xs text-ink-3">{v.accent}</span>
              </span>
              {sel && <Check className="size-4 shrink-0 text-accent" />}
            </button>
            <ListenButton voiceId={v.id} label={v.label} name={name} preview={preview} className="mx-2" />
          </div>
        );
      })}
    </div>
  );
}

/** Play / stop a voice sample. Pass a shared `preview` so only one sample plays at a time. */
export function ListenButton({ voiceId, label, name, source, preview, className }: { voiceId: string; label: string; name?: string; source?: string; preview: ReturnType<typeof useVoicePreview>; className?: string }) {
  const st = preview.status(voiceId, name, source);
  return (
    <Button size="sm" variant="ghost" className={className} loading={st === 'loading'}
      icon={st === 'playing' ? <Square className="size-3.5 fill-current" /> : st === 'loading' ? undefined : <Play className="size-3.5 fill-current" />}
      aria-label={st === 'playing' ? `Stop ${label}` : `Listen to ${label}`}
      onClick={() => (st === 'playing' ? preview.stop() : void preview.play(voiceId, name, source))}>
      {st === 'playing' ? 'Stop' : 'Listen'}
    </Button>
  );
}

// ================================================================================================ form
export interface AgentDraft { name: string; gender: Gender; voiceId: string; description: string; systemPrompt: string }
/** A sensible starting persona for a new agent: tone and manner only; goals belong in each campaign's instructions. */
export const DEFAULT_PERSONA = `You are a calm, friendly and professional assistant calling on behalf of the lending team.
You sound like an experienced customer-care specialist: warm, respectful and confident, never pushy or salesy.
You keep the conversation natural and focused on helping the customer, you listen carefully, and you acknowledge what they say before moving on.
If the customer is upset, you stay patient and empathetic, and you never argue.
You speak clearly and simply, avoid jargon, and always thank the customer for their time before ending the call.`;
const EMPTY: AgentDraft = { name: '', gender: 'male', voiceId: 'matthew', description: '', systemPrompt: DEFAULT_PERSONA };
const draftOf = (a: AgentProfile): AgentDraft => ({ name: a.name, gender: a.gender, voiceId: a.voiceId, description: a.description ?? '', systemPrompt: a.systemPrompt });
const sameDraft = (a: AgentDraft, b: AgentDraft) =>
  a.name.trim() === b.name.trim() && a.gender === b.gender && a.voiceId === b.voiceId && a.description.trim() === b.description.trim() && a.systemPrompt.trim() === b.systemPrompt.trim();

export function agentDraftError(d: AgentDraft): string | null {
  if (!d.name.trim()) return 'Give the agent a name.';
  return templateError(d.systemPrompt);
}

function AgentForm({ value, onChange }: { value: AgentDraft; onChange: (v: AgentDraft) => void }) {
  const voices = useVoices();
  const set = <K extends keyof AgentDraft>(k: K, v: AgentDraft[K]) => onChange({ ...value, [k]: v });
  const setGender = (gender: Gender) => {
    // Keep the voice only if it fits the new gender.
    const fits = voices.data?.some((v) => v.id === value.voiceId && v.gender === gender);
    onChange({ ...value, gender, voiceId: fits ? value.voiceId : (voices.data?.find((v) => v.gender === gender)?.id ?? value.voiceId) });
  };
  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
        <Field label="Name" hint="What the agent calls itself on the phone.">
          <Input value={value.name} maxLength={60} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Adam" autoFocus dir="auto" />
        </Field>
        <div>
          <span className="mb-1.5 block text-[13px] font-medium">Gender</span>
          <Segmented value={value.gender} onChange={setGender} options={[{ value: 'male', label: <span className="inline-flex items-center gap-1.5"><Mars className="size-3.5" />Male</span> }, { value: 'female', label: <span className="inline-flex items-center gap-1.5"><Venus className="size-3.5" />Female</span> }]} />
          <span className="mt-1 block text-xs text-ink-3">Sets the voices and how it refers to itself.</span>
        </div>
      </div>
      <div>
        <span className="mb-1.5 block text-[13px] font-medium">Voice</span>
        <VoicePicker gender={value.gender} value={value.voiceId} onChange={(id) => set('voiceId', id)} name={value.name} />
        <span className="mt-1 block text-xs text-ink-3">Listen plays a real greeting in that voice{value.name.trim() ? `, introducing itself as ${value.name.trim()}` : ''}. The first play of a voice takes a few seconds.</span>
      </div>
      <Field label="Description" optional hint="Internal note to tell agents apart, e.g. what it is best at.">
        <Input value={value.description} maxLength={200} onChange={(e) => set('description', e.target.value)} placeholder="e.g. Calm follow-up for declined applications" />
      </Field>
      <TemplateEditor label="Persona prompt" value={value.systemPrompt} onChange={(v) => set('systemPrompt', v)} agentName={value.name.trim() || 'Adam'} rows={9}
        previewTitle="Preview"
        placeholder="You are a calm, professional assistant calling on behalf of the lending team. You are warm but brief, and you never pressure the customer…"
        hint="Who the agent is and how it behaves. Keep campaign goals out: each campaign adds its own instructions." />
      <Callout>
        The agent's <b>name and gender</b> are added to the prompt for you. Each campaign adds <b>its own instructions</b>, and the system always adds the voice style and the safety rules.
      </Callout>
    </div>
  );
}

/** Create an agent, or save the next version of `base`. */
export function AgentFormDialog({ base, onClose, onSaved }: { base?: AgentProfile; onClose: () => void; onSaved: (a: AgentProfile) => void }) {
  const initial = base ? draftOf(base) : EMPTY;
  const [d, setD] = useState<AgentDraft>(initial);
  const [tried, setTried] = useState(false);
  const save = useSaveAgent();
  const error = agentDraftError(d);
  const unchanged = !!base && sameDraft(d, initial);
  const submit = () => {
    setTried(true);
    if (error || unchanged) return;
    save.mutate(
      { profileId: base?.profileId, body: { name: d.name.trim(), gender: d.gender, voiceId: d.voiceId as NonNullable<AgentProfileCreateBody['voiceId']>, description: d.description.trim() || null, systemPrompt: d.systemPrompt.trim() } },
      { onSuccess: (a) => { toast.success(base ? `${a.name} v${a.version} saved` : `Agent ${a.name} created`); onSaved(a); }, onError: (e) => toast.error(e.message) },
    );
  };
  return (
    <Dialog open onClose={onClose} width="max-w-5xl"
      title={base ? `New version of ${base.name}` : 'New agent profile'}
      description={base ? `Starts from v${base.version}. Campaigns keep their current version until you switch them.` : 'Who calls: name, gender, voice and persona.'}
      footer={<>
        {tried && (error || unchanged) && <span className="mr-auto self-center text-xs text-warn">{error ?? 'Change something to save a new version.'}</span>}
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={save.isPending} onClick={submit}>{base ? 'Save version' : 'Create agent'}</Button>
      </>}>
      <AgentForm value={d} onChange={setD} />
    </Dialog>
  );
}

// ================================================================================================ picker (campaigns)
/**
 * Choose who calls. Shows each agent's latest version; a campaign pinned to an older version shows it, with the newer one offered.
 * value: an agent profile VERSION id.
 */
export function AgentPicker({ value, onChange }: { value: string; onChange: (versionId: string) => void }) {
  const profiles = useAgentProfiles();
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const preview = useVoicePreview();
  const families = useMemo(() => agentFamilies(profiles.data ?? []), [profiles.data]);
  const selected = profiles.data?.find((p) => p.id === value) ?? null;
  const term = q.trim().toLowerCase();
  const visible = families.filter((f) => !term || `${f.latest.name} ${f.latest.description ?? ''}`.toLowerCase().includes(term));

  if (profiles.isLoading) return <Skeleton className="h-40" />;
  return (
    <div className="space-y-3">
      {families.length > 4 && (
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search agents" className="pl-9" aria-label="Search agents" />
        </div>
      )}
      {families.length === 0 && <EmptyState icon={<UserRoundPlus className="size-5" />} title="No agents yet" description="Create the first one: it takes a minute." className="py-6" />}
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Agent">
        {visible.map((f) => {
          const isSel = selected?.profileId === f.profileId;
          const shown = isSel && selected ? selected : f.latest;
          return (
            <div key={f.profileId} className={cn('relative flex items-start rounded-xl border transition',
              isSel ? 'border-accent bg-accent-soft/50 ring-3 ring-[var(--ring)]' : 'border-line bg-surface hover:border-line-strong')}>
              <button type="button" role="radio" aria-checked={isSel} onClick={() => onChange(isSel ? value : f.latest.id)}
                className="flex min-w-0 flex-1 cursor-pointer gap-3 p-3.5 text-left">
                <AgentAvatar name={shown.name} gender={shown.gender} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2"><span className="truncate font-medium text-ink">{shown.name}</span><span className="text-xs text-ink-3">v{shown.version}</span>{isSel && <Check className="size-4 text-accent" />}</span>
                  <AgentMeta agent={shown} />
                  {shown.description && <span className="mt-0.5 block truncate text-xs text-ink-3">{shown.description}</span>}
                </span>
              </button>
              <ListenButton voiceId={shown.voiceId} label={shown.name} name={shown.name} source={`agent:${shown.id}`} preview={preview} className="mt-3 mr-2" />
            </div>
          );
        })}
        <button type="button" onClick={() => setCreating(true)}
          className="flex min-h-[74px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong text-[13px] font-medium text-ink-2 transition hover:border-accent hover:text-accent">
          <Plus className="size-4" />New agent
        </button>
      </div>

      {selected && !selected.latest && (
        <Callout tone="warn">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            This campaign uses {selected.name} v{selected.version}; a newer version exists.
            <button type="button" className="cursor-pointer font-medium underline underline-offset-2"
              onClick={() => { const f = families.find((x) => x.profileId === selected.profileId); if (f) onChange(f.latest.id); }}>
              Use the latest version
            </button>
          </span>
        </Callout>
      )}
      {selected && (
        <details className="group rounded-lg border border-line">
          <summary className="cursor-pointer list-none px-3.5 py-2.5 text-[13px] font-medium text-ink-2 select-none group-open:border-b group-open:border-line">
            <span className="group-open:hidden">Show {selected.name}'s persona</span><span className="hidden group-open:inline">Hide {selected.name}'s persona</span>
          </summary>
          <div className="p-3"><PromptPreview text={selected.systemPrompt} agentName={selected.name} /></div>
        </details>
      )}
      {creating && <AgentFormDialog onClose={() => setCreating(false)} onSaved={(a) => { setCreating(false); onChange(a.id); }} />}
    </div>
  );
}
