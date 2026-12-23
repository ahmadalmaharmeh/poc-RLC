import { Bot, Megaphone, Plus, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { AgentProfile } from '@/api/client';
import { useAgentProfiles, useCampaigns, useVoices } from '@/api/queries';
import { PageBody, PageHeader } from '@/components/layout/AppShell';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Input, Segmented, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { diffLines } from '@/lib/diff';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { campaignTone, humanize } from '@/lib/labels';
import { PromptPreview } from '../campaigns/editors';
import { AgentAvatar, AgentFormDialog, AgentMeta, GENDER_LABEL, ListenButton, agentFamilies, voiceLabel, type AgentFamily } from './agent-ui';
import { useVoicePreview } from './use-voice-preview';

type Usage = Map<string, { id: string; name: string; status: string }[]>;

export function AgentProfilesPage() {
  const profiles = useAgentProfiles();
  const campaigns = useCampaigns();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState('');
  const [dialog, setDialog] = useState<{ base?: AgentProfile } | null>(null);

  const families = useMemo(() => agentFamilies(profiles.data ?? []), [profiles.data]);
  const usage = useMemo<Usage>(() => {
    const m: Usage = new Map();
    for (const c of campaigns.data ?? []) m.set(c.agentProfileVersionId, [...(m.get(c.agentProfileVersionId) ?? []), { id: c.id, name: c.name, status: c.status }]);
    return m;
  }, [campaigns.data]);

  const term = q.trim().toLowerCase();
  const visible = families.filter((f) => !term || `${f.latest.name} ${f.latest.description ?? ''}`.toLowerCase().includes(term));
  const selectedId = params.get('agent') ?? visible[0]?.profileId ?? null;
  const selected = families.find((f) => f.profileId === selectedId) ?? null;
  const select = (profileId: string) => setParams((p) => { p.set('agent', profileId); p.delete('v'); return p; });
  const newAgent = () => setDialog({});

  return (
    <>
      <PageHeader
        title="Agent profiles"
        description="Who calls: each agent has a name, a gender, a voice and a persona. Campaigns choose an agent and add their own instructions."
        actions={<Button variant="primary" icon={<Plus className="size-4" />} onClick={newAgent}>New agent</Button>}
      />
      <PageBody>
        {profiles.error ? <ErrorState error={profiles.error} onRetry={() => void profiles.refetch()} /> : profiles.isLoading ? (
          <div className="grid gap-5 lg:grid-cols-[320px_1fr]"><Skeleton className="h-96 rounded-xl" /><Skeleton className="h-96 rounded-xl" /></div>
        ) : families.length === 0 ? (
          <Card><EmptyState icon={<Bot className="size-5" />} title="No agents yet" description="Create an agent, then choose it when you create a campaign."
            action={<Button variant="primary" icon={<Plus className="size-4" />} onClick={newAgent}>New agent</Button>} /></Card>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[320px_1fr]">
            <Card className="self-start overflow-hidden">
              <div className="border-b border-line p-3">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
                  <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search agents" className="pl-9" aria-label="Search agents" />
                </div>
              </div>
              <ul className="max-h-[70vh] overflow-auto py-1">
                {visible.length === 0 && <li className="px-4 py-6 text-center text-[13px] text-ink-3">No agent matches “{q}”.</li>}
                {visible.map((f) => {
                  const inUse = f.versions.reduce((s, v) => s + (usage.get(v.id)?.length ?? 0), 0);
                  return (
                    <li key={f.profileId}>
                      <button onClick={() => select(f.profileId)}
                        className={cn('flex w-full cursor-pointer items-center gap-3 border-l-2 px-4 py-3 text-left transition', f.profileId === selectedId ? 'border-accent bg-accent-soft/40' : 'border-transparent hover:bg-surface-2')}>
                        <AgentAvatar name={f.latest.name} gender={f.latest.gender} size="sm" />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2"><span className="truncate text-sm font-medium text-ink">{f.latest.name}</span><span className="text-xs text-ink-3">v{f.latest.version}</span></span>
                          <span className="block truncate text-xs text-ink-3">{f.latest.description || GENDER_LABEL[f.latest.gender]}</span>
                        </span>
                        {inUse > 0 && <Badge tone="accent">{inUse}</Badge>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Card>
            {selected && <AgentDetail key={selected.profileId} family={selected} usage={usage} onNewVersion={(base) => setDialog({ base })} />}
          </div>
        )}
      </PageBody>
      {dialog && <AgentFormDialog base={dialog.base} onClose={() => setDialog(null)} onSaved={(a) => { setDialog(null); select(a.profileId); }} />}
    </>
  );
}

function AgentDetail({ family, usage, onNewVersion }: { family: AgentFamily; usage: Usage; onNewVersion: (base: AgentProfile) => void }) {
  const [params, setParams] = useSearchParams();
  const voices = useVoices();
  const vParam = Number(params.get('v'));
  const current = family.versions.find((v) => v.version === vParam) ?? family.latest;
  const previous = family.versions.find((v) => v.version < current.version) ?? null;
  const [view, setView] = useState<'persona' | 'changes'>('persona');
  useEffect(() => { if (!previous) setView('persona'); }, [previous]);
  const usedBy = usage.get(current.id) ?? [];
  const setVersion = (v: number) => setParams((p) => { p.set('v', String(v)); return p; });
  const isLatest = current.id === family.latest.id;
  const preview = useVoicePreview();

  return (
    <div className="min-w-0 space-y-5">
      <Card>
        <div className="flex flex-wrap items-start gap-4 border-b border-line px-5 py-4">
          <AgentAvatar name={current.name} gender={current.gender} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{current.name}</h2>
              <Badge tone={isLatest ? 'good' : 'neutral'}>v{current.version}{isLatest ? ' · latest' : ''}</Badge>
            </div>
            <AgentMeta agent={current} className="mt-0.5 text-[13px]" />
            {current.description && <p className="mt-1 text-[13px] text-ink-2">{current.description}</p>}
          </div>
          <div className="flex gap-2">
            <ListenButton voiceId={current.voiceId} label={current.name} name={current.name} source={`agent:${current.id}`} preview={preview} />
            <Button icon={<Plus className="size-4" />} onClick={() => onNewVersion(family.latest)}>New version</Button>
          </div>
        </div>
        <div className="space-y-4 px-5 py-4">
          <dl className="grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-3">
            <div><dt className="text-ink-3">Gender</dt><dd>{GENDER_LABEL[current.gender]}</dd></div>
            <div><dt className="text-ink-3">Voice</dt><dd>{voiceLabel(voices.data, current.voiceId)}</dd></div>
            <div><dt className="text-ink-3">Saved</dt><dd>{fmtDateTime(current.createdAt)}</dd></div>
          </dl>
          {previous ? <Segmented value={view} onChange={setView} options={[{ value: 'persona', label: 'Persona prompt' }, { value: 'changes', label: `Changes from v${previous.version}` }]} />
            : <h3 className="text-[13px] font-medium">Persona prompt</h3>}
          {view === 'persona' ? <PromptPreview text={current.systemPrompt} agentName={current.name} /> : previous && <Changes before={previous} after={current} />}
          <p className="text-xs text-ink-3">Preview uses a sample lead. On every call the system adds the agent's name and gender, the campaign's instructions, the voice style and the safety rules.</p>
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Versions" description="Pick one to view or compare." />
          <ol className="max-h-80 overflow-auto py-1">
            {family.versions.map((v) => {
              const n = usage.get(v.id)?.length ?? 0;
              return (
                <li key={v.id}>
                  <button onClick={() => setVersion(v.version)} className={cn('flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-2.5 text-left text-[13px]', v.id === current.id ? 'bg-accent-soft/40' : 'hover:bg-surface-2')}>
                    <span className="flex min-w-0 items-center gap-2"><span className="font-medium text-ink">v{v.version}</span><span className="truncate text-ink-3">{v.name} · {fmtDate(v.createdAt)}</span></span>
                    {n > 0 ? <Badge tone="accent">{n} campaign{n > 1 ? 's' : ''}</Badge> : <span className="text-xs text-ink-3">unused</span>}
                  </button>
                </li>
              );
            })}
          </ol>
        </Card>
        <Card>
          <CardHeader title="Used by" description={`Campaigns on v${current.version}`} />
          {usedBy.length === 0 ? <EmptyState icon={<Megaphone className="size-5" />} title="No campaign uses this version" description="Choose it when creating a campaign, or switch a campaign to it from its Setup tab." className="py-8" /> : (
            <ul className="py-1">
              {usedBy.map((c) => (
                <li key={c.id}>
                  <Link to={`/campaigns/${c.id}?tab=setup`} className="flex items-center justify-between gap-3 px-5 py-2.5 text-[13px] hover:bg-surface-2">
                    <span className="font-medium text-ink">{c.name}</span><Badge tone={campaignTone(c.status)} dot>{humanize(c.status)}</Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

/** Identity changes as a list, then the persona as a line diff. */
function Changes({ before, after }: { before: AgentProfile; after: AgentProfile }) {
  const voices = useVoices();
  const fields: [string, string, string][] = [
    ['Name', before.name, after.name],
    ['Gender', GENDER_LABEL[before.gender], GENDER_LABEL[after.gender]],
    ['Voice', voiceLabel(voices.data, before.voiceId), voiceLabel(voices.data, after.voiceId)],
    ['Description', before.description ?? '—', after.description ?? '—'],
  ];
  const changed = fields.filter(([, a, b]) => a !== b);
  const lines = diffLines(before.systemPrompt, after.systemPrompt);
  const promptChanged = lines.some((l) => l.kind !== 'same');
  return (
    <div className="space-y-3">
      {changed.length > 0 && (
        <ul className="space-y-1 rounded-lg border border-line p-3 text-[13px]">
          {changed.map(([k, a, b]) => (
            <li key={k} className="flex flex-wrap gap-2"><span className="w-24 text-ink-3">{k}</span><span className="text-bad line-through decoration-1">{a}</span><span className="text-ink-3">→</span><span className="text-good">{b}</span></li>
          ))}
        </ul>
      )}
      <div className="max-h-[420px] overflow-auto rounded-lg border border-line font-mono text-[12.5px] leading-relaxed">
        {!promptChanged && <p className="p-3 text-ink-3">Persona prompt unchanged.</p>}
        {promptChanged && lines.map((l, i) => (
          <div key={i} dir="auto" className={cn('flex gap-2 px-3 whitespace-pre-wrap', l.kind === 'add' && 'bg-good-soft text-good', l.kind === 'del' && 'bg-bad-soft text-bad line-through decoration-1')}>
            <span className="w-3 shrink-0 select-none opacity-60">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
            <span>{l.text || ' '}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
