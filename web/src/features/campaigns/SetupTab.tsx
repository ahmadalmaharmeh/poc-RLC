import { BookOpen, Bot, FileText, MapPin, Pencil, Phone, Settings2, Users } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import type { Campaign, CampaignPatchBody } from '@/api/client';
import { useAgentProfiles, useArticles, useSystemInfo, useUpdateCampaign } from '@/api/queries';
import { Badge, Button, Card, CardHeader } from '@/components/ui/primitives';
import { humanize } from '@/lib/labels';
import { asPolicy, describeBackoff, describeWindow, type PolicyShape } from './campaign-utils';
import { AgentPicker, AgentSummary, agentFamilies } from '../agents/agent-ui';
import { BuyerNamesEditor, buyerNamesBody, type BuyerNamesDraft, Callout, CallerIdEditor, KnowledgeEditor, PolicyEditor, PromptPreview, TemplateEditor, templateError, type CallerIdDraft, type KnowledgeDraft } from './editors';

type Section = 'policy' | 'agent' | 'instructions' | 'buyers' | 'knowledge' | 'caller' | null;

/** Read-only setup with in-place editing per section. Changes apply from the next call. */
export function SetupTab({ campaign: c }: { campaign: Campaign }) {
  const [editing, setEditing] = useState<Section>(null);
  const update = useUpdateCampaign(c.id);
  const save = (body: CampaignPatchBody, what: string) =>
    update.mutate(body, { onSuccess: () => { toast.success(`${what} updated`, { description: 'Applies from the next call.' }); setEditing(null); }, onError: (e) => toast.error(e.message) });
  return (
    <div className="space-y-5">
      <PolicySection c={c} editing={editing === 'policy'} onEdit={() => setEditing('policy')} onCancel={() => setEditing(null)} saving={update.isPending} onSave={(policy) => save({ policy }, 'Calling rules')} />
      <AgentSection c={c} editing={editing === 'agent'} onEdit={() => setEditing('agent')} onCancel={() => setEditing(null)} saving={update.isPending}
        onSave={(agentProfileVersionId) => save({ agentProfileVersionId }, 'Agent')} />
      <InstructionsSection c={c} editing={editing === 'instructions'} onEdit={() => setEditing('instructions')} onCancel={() => setEditing(null)} saving={update.isPending}
        onSave={(text) => save({ instructions: text.trim() || null }, 'Campaign instructions')} />
      <BuyerNamesSection c={c} editing={editing === 'buyers'} onEdit={() => setEditing('buyers')} onCancel={() => setEditing(null)} saving={update.isPending}
        onSave={(buyerNames) => save({ buyerNames }, 'Buyer names')} />
      <KnowledgeSection c={c} editing={editing === 'knowledge'} onEdit={() => setEditing('knowledge')} onCancel={() => setEditing(null)} saving={update.isPending} onSave={(k) => save({ knowledge: k }, 'Knowledge')} />
      <CallerSection c={c} editing={editing === 'caller'} onEdit={() => setEditing('caller')} onCancel={() => setEditing(null)} saving={update.isPending} onSave={(callerId) => save({ callerId }, 'Caller ID')} />
    </div>
  );
}

interface SectionProps<T> { c: Campaign; editing: boolean; onEdit: () => void; onCancel: () => void; onSave: (v: T) => void; saving: boolean }

function Shell({ title, icon, editing, onEdit, onCancel, onSave, saving, canSave = true, description, children }: {
  title: string; icon: ReactNode; editing: boolean; onEdit: () => void; onCancel: () => void; onSave: () => void; saving: boolean; canSave?: boolean; description?: string; children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><span className="text-ink-3">{icon}</span>{title}</span>} description={description}
        actions={editing ? <><Button size="sm" onClick={onCancel}>Cancel</Button><Button size="sm" variant="primary" loading={saving} disabled={!canSave} onClick={onSave}>Save</Button></>
          : <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={onEdit}>Edit</Button>} />
      <div className="px-5 py-4">{children}</div>
    </Card>
  );
}

function PolicySection(p: SectionProps<PolicyShape>) {
  const policy = asPolicy(p.c.policy);
  const [draft, setDraft] = useState(policy);
  const rows: [string, string][] = [
    ['Calling window', `${describeWindow(policy.callingWindow)} in each lead's timezone`],
    ['Attempts per lead', `${policy.maxAttempts}, spaced ${describeBackoff(policy.retryBackoffMinutes)}`],
    ['Calls at the same time', String(policy.maxConcurrentCalls)],
    ['Maximum call length', `${Math.round(policy.maxCallSeconds / 60)} minutes`],
    ['Call recording', policy.recordCalls === false ? 'Off' : 'On'],
  ];
  return (
    <Shell title="Calling rules" icon={<Settings2 className="size-4" />} {...p} onEdit={() => { setDraft(policy); p.onEdit(); }} onSave={() => p.onSave(draft)}
      canSave={draft.callingWindow.endHour > draft.callingWindow.startHour}>
      {p.editing ? <PolicyEditor value={draft} onChange={setDraft} /> : (
        <dl className="grid gap-x-8 gap-y-2 text-[13px] sm:grid-cols-2">{rows.map(([k, v]) => <div key={k} className="flex gap-3"><dt className="w-44 shrink-0 text-ink-3">{k}</dt><dd>{v}</dd></div>)}</dl>
      )}
    </Shell>
  );
}

function AgentSection(p: SectionProps<string>) {
  const profiles = useAgentProfiles();
  const current = profiles.data?.find((x) => x.id === p.c.agentProfileVersionId) ?? null;
  const latest = current ? agentFamilies(profiles.data ?? []).find((f) => f.profileId === current.profileId)?.latest : undefined;
  const [draft, setDraft] = useState(p.c.agentProfileVersionId);
  const newer = latest && latest.version > p.c.agentProfile.version ? latest : undefined;
  return (
    <Shell title="Agent" icon={<Bot className="size-4" />} {...p} canSave={!!draft && draft !== p.c.agentProfileVersionId}
      description={p.editing ? 'Who calls. Calls in progress keep their agent.' : undefined}
      onEdit={() => { setDraft(p.c.agentProfileVersionId); p.onEdit(); }} onSave={() => p.onSave(draft)}>
      {p.editing ? <AgentPicker value={draft} onChange={setDraft} /> : current ? (
        <AgentSummary agent={current} newer={newer?.version}
          action={newer && <Button size="sm" loading={p.saving} onClick={() => p.onSave(newer.id)}>Switch to v{newer.version}</Button>} />
      ) : <Badge tone="neutral">{p.c.agentProfile.name} · v{p.c.agentProfile.version}</Badge>}
    </Shell>
  );
}

function InstructionsSection(p: SectionProps<string>) {
  const [draft, setDraft] = useState(p.c.instructions ?? '');
  const error = draft.trim() ? templateError(draft) : null;
  return (
    <Shell title="Campaign instructions" icon={<FileText className="size-4" />} {...p} canSave={!error && draft.trim() !== (p.c.instructions ?? '').trim()}
      description={p.editing ? 'Only this campaign uses them; the agent profile does not change.' : undefined}
      onEdit={() => { setDraft(p.c.instructions ?? ''); p.onEdit(); }} onSave={() => p.onSave(draft)}>
      {p.editing ? (
        <TemplateEditor label="Instructions" value={draft} onChange={setDraft} agentName={p.c.agentProfile.name} rows={8}
          placeholder="The goal, what to ask and what to offer in this campaign's calls…" hint={error ?? undefined} />
      ) : p.c.instructions ? <PromptPreview text={p.c.instructions} agentName={p.c.agentProfile.name} /> : (
        <Callout tone="warn">No campaign instructions. The agent follows only its persona. Add instructions so it knows what these calls are about.</Callout>
      )}
    </Shell>
  );
}

function BuyerNamesSection(p: SectionProps<{ buyerId: string; displayName: string }[]>) {
  const rows = p.c.buyers.map((b) => ({ id: b.id, name: b.name, defaultDisplayName: b.defaultDisplayName }));
  const initial = (): BuyerNamesDraft => Object.fromEntries(p.c.buyers.filter((b) => b.custom).map((b) => [b.id, b.displayName]));
  const [draft, setDraft] = useState<BuyerNamesDraft>(initial);
  const body = buyerNamesBody(draft, rows);
  const changed = JSON.stringify(body) !== JSON.stringify(buyerNamesBody(initial(), rows));
  const valid = !Object.values(draft).some((n) => !n.trim());
  return (
    <Shell title="Buyer names" icon={<Users className="size-4" />} {...p} canSave={valid && changed}
      description={p.editing ? 'What the agent calls each buyer when it transfers a call. Routing does not change.' : undefined}
      onEdit={() => { setDraft(initial()); p.onEdit(); }} onSave={() => p.onSave(body)}>
      {p.editing ? <BuyerNamesEditor value={draft} onChange={setDraft} buyers={rows} /> : p.c.buyers.length === 0 ? (
        <p className="text-[13px] text-ink-3">No active buyers.</p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2">
          {p.c.buyers.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2 text-[13px]">
              <span className="min-w-0"><span className="block truncate text-ink">{b.displayName}</span><span className="block truncate font-mono text-xs text-ink-3">{b.name}</span></span>
              {b.custom ? <Badge tone="accent">Custom</Badge> : <span className="text-xs text-ink-3">Default</span>}
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
}

function KnowledgeSection(p: SectionProps<KnowledgeDraft>) {
  const own = useArticles(p.c.id);
  const [draft, setDraft] = useState<KnowledgeDraft>({ scope: 'all', articleIds: [], newArticles: [] });
  const k = p.c.knowledge;
  const valid = draft.scope === 'all' || draft.articleIds.length + draft.newArticles.length > 0;
  return (
    <Shell title="Knowledge" icon={<BookOpen className="size-4" />} {...p} canSave={valid}
      onEdit={() => { setDraft({ scope: k.scope, articleIds: k.articles.map((a) => a.id), newArticles: [] }); p.onEdit(); }} onSave={() => p.onSave(draft)}>
      {p.editing ? <KnowledgeEditor value={draft} onChange={setDraft} ownArticles={own.data ?? []} /> : (
        <div className="space-y-3">
          <p className="text-[13px] text-ink-2">{k.scope === 'all' ? 'Answers from the whole approved library (plus this campaign\'s own answers).' : 'The AI answers only from the answers below. Anything else goes to a specialist.'}</p>
          {k.articles.length > 0 && (
            <ul className="grid gap-2 sm:grid-cols-2">
              {k.articles.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-[13px]">
                  <span className="truncate">{a.title}</span>
                  <span className="flex shrink-0 gap-1.5"><Badge tone="neutral">{humanize(a.topic)} · v{a.version}</Badge>{!a.approved && <Badge tone="warn">Withdrawn</Badge>}</span>
                </li>
              ))}
            </ul>
          )}
          {k.articles.some((a) => !a.approved) && <Callout tone="warn">A withdrawn answer is never used, even when selected.</Callout>}
        </div>
      )}
    </Shell>
  );
}

function CallerSection(p: SectionProps<CallerIdDraft>) {
  const sys = useSystemInfo();
  const cid = p.c.callerId;
  const [draft, setDraft] = useState<CallerIdDraft>({ mode: cid.mode, phoneNumberId: cid.phoneNumber?.id ?? null });
  return (
    <Shell title="Caller ID" icon={<Phone className="size-4" />} {...p} onEdit={() => { setDraft({ mode: cid.mode, phoneNumberId: cid.phoneNumber?.id ?? null }); p.onEdit(); }} onSave={() => p.onSave(draft)}>
      {p.editing ? <CallerIdEditor value={draft} onChange={setDraft} /> : (
        <div className="flex flex-wrap items-center gap-3 text-[13px]">
          <Badge tone="accent">{cid.mode === 'local_presence' ? <><MapPin className="size-3" />Local number per lead</> : <><Phone className="size-3" />One number</>}</Badge>
          <span className="text-ink-2">{cid.mode === 'local_presence' ? 'Fallback:' : 'From:'}</span>
          <span className="font-mono">{cid.phoneNumber ? `${cid.phoneNumber.e164} · ${cid.phoneNumber.label}` : `${sys.data?.twilioFromNumber ?? ''} · platform default`}</span>
          {cid.phoneNumber && !cid.phoneNumber.active && <Badge tone="warn">Inactive: platform default is used</Badge>}
        </div>
      )}
    </Shell>
  );
}
