import { BookOpen, Copy, MapPin, Megaphone, Pause, Phone, Play, Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { Campaign } from '@/api/client';
import { useCampaigns, useUpdateCampaign } from '@/api/queries';
import { PageBody, PageHeader } from '@/components/layout/AppShell';
import { Badge, Button, Card, EmptyState, ErrorState, Input, Segmented, Skeleton } from '@/components/ui/primitives';
import { DataTable, type Column } from '@/components/ui/table';
import { fmtDate, fmtInt } from '@/lib/format';
import { campaignTone, humanize } from '@/lib/labels';
import { StatTile } from '@/components/charts/charts';
import { queueSummary } from './campaign-utils';

type Filter = 'all' | 'active' | 'paused' | 'ended';

export function CampaignsPage() {
  const { data, isLoading, error, refetch } = useCampaigns();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const navigate = useNavigate();

  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data ?? []).filter((c) => {
      if (filter === 'active' && c.status !== 'active') return false;
      if (filter === 'paused' && c.status !== 'paused') return false;
      if (filter === 'ended' && !['completed', 'cancelled'].includes(c.status)) return false;
      return !term || c.name.toLowerCase().includes(term) || c.agentProfile.name.toLowerCase().includes(term);
    });
  }, [data, q, filter]);

  const totals = useMemo(() => {
    const all = (data ?? []).map(queueSummary);
    return {
      active: (data ?? []).filter((c) => c.status === 'active').length,
      leads: all.reduce((s, x) => s + x.total, 0),
      queued: all.reduce((s, x) => s + x.active, 0),
      live: all.reduce((s, x) => s + x.live, 0),
    };
  }, [data]);

  const columns: Column<Campaign>[] = [
    {
      key: 'name', header: 'Campaign', sort: (c) => c.name.toLowerCase(),
      cell: (c) => (
        <div className="min-w-40">
          <Link to={`/campaigns/${c.id}`} className="font-medium text-ink hover:underline" onClick={(e) => e.stopPropagation()}>{c.name}</Link>
          <p className="mt-0.5 truncate text-xs text-ink-3">{c.agentProfile.name} · v{c.agentProfile.version}</p>
        </div>
      ),
    },
    { key: 'status', header: 'Status', sort: (c) => c.status, cell: (c) => <Badge tone={campaignTone(c.status)} dot>{humanize(c.status)}</Badge> },
    {
      key: 'progress', header: 'Progress', sort: (c) => queueSummary(c).pct,
      cell: (c) => {
        const s = queueSummary(c);
        return (
          <div className="w-44">
            {s.total === 0 ? (
              <span className="text-xs text-ink-3">No leads yet</span>
            ) : (
              <>
                <div className="flex justify-between text-xs"><span className="text-ink-2">{fmtInt(s.done)} of {fmtInt(s.total)} done</span>{s.live > 0 && <Badge tone="accent" dot pulse>{s.live} live</Badge>}</div>
                <div className="mt-1.5 h-1.5 rounded-full bg-surface-3"><div className="h-1.5 rounded-full bg-accent" style={{ width: `${s.pct}%` }} /></div>
              </>
            )}
          </div>
        );
      },
    },
    {
      key: 'setup', header: 'Setup',
      cell: (c) => (
        <div className="flex flex-wrap gap-1.5">
          <Badge tone="neutral"><BookOpen className="size-3" />{c.knowledge.scope === 'selected' ? plural(c.knowledge.articles.length, 'answer') : 'Full library'}</Badge>
          <Badge tone="neutral">{c.callerId.mode === 'local_presence' ? <MapPin className="size-3" /> : <Phone className="size-3" />}{c.callerId.mode === 'local_presence' ? 'Local presence' : (c.callerId.phoneNumber?.label ?? 'Default number')}</Badge>
        </div>
      ),
    },
    { key: 'created', header: 'Created', sort: (c) => c.createdAt, align: 'right', cell: (c) => <span className="text-ink-3">{fmtDate(c.createdAt)}</span> },
    {
      key: 'actions', header: '', align: 'right',
      cell: (c) => (
        <div className="flex items-center justify-end gap-1">
          <StatusAction campaign={c} />
          <Button size="sm" variant="ghost" icon={<Copy className="size-3.5" />} title="Start a new campaign with the same setup" aria-label={`Duplicate ${c.name}`}
            onClick={(e) => { e.stopPropagation(); navigate(`/campaigns/new?from=${c.id}`); }}>Duplicate</Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Campaigns"
        description="Each campaign picks an AI agent, the answers it may give, a caller number and the leads to call."
        actions={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate('/campaigns/new')}>New campaign</Button>}
      />
      <PageBody className="space-y-5">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <StatTile label="Active campaigns" value={isLoading ? <Skeleton className="h-8 w-12" /> : fmtInt(totals.active)} />
          <StatTile label="Leads in campaigns" value={isLoading ? <Skeleton className="h-8 w-12" /> : fmtInt(totals.leads)} />
          <StatTile label="Scheduled to call" value={isLoading ? <Skeleton className="h-8 w-12" /> : fmtInt(totals.queued)} />
          <StatTile label="On a call now" value={isLoading ? <Skeleton className="h-8 w-12" /> : fmtInt(totals.live)} context={totals.live ? 'Refreshes automatically' : undefined} />
        </div>

        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-ink-3" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search campaigns or profiles" className="pl-9" aria-label="Search campaigns" />
            </div>
            <Segmented<Filter> value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }, { value: 'ended', label: 'Ended' }]} />
          </div>
          {error ? (
            <div className="p-4"><ErrorState error={error} onRetry={() => void refetch()} /></div>
          ) : isLoading ? (
            <div className="space-y-3 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : (
            <DataTable
              rows={rows}
              columns={columns}
              rowKey={(c) => c.id}
              onRowClick={(c) => navigate(`/campaigns/${c.id}`)}
              initialSort={{ key: 'created', dir: 'desc' }}
              empty={
                data?.length ? (
                  <EmptyState title="No campaigns match" description="Try another search or filter." />
                ) : (
                  <EmptyState icon={<Megaphone className="size-5" />} title="No campaigns yet" description="Create a campaign to choose a prompt, the answers the AI may give, the caller number and the leads to call."
                    action={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => navigate('/campaigns/new')}>New campaign</Button>} />
                )
              }
            />
          )}
        </Card>
      </PageBody>
    </>
  );
}

function StatusAction({ campaign }: { campaign: Campaign }) {
  const update = useUpdateCampaign(campaign.id);
  if (campaign.status !== 'active' && campaign.status !== 'paused') return null;
  const next = campaign.status === 'active' ? 'paused' : 'active';
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={next === 'paused' ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
      loading={update.isPending}
      onClick={(e) => {
        e.stopPropagation();
        update.mutate({ status: next }, {
          onSuccess: () => toast.success(next === 'paused' ? `${campaign.name} paused` : `${campaign.name} resumed`),
          onError: (err) => toast.error(err.message),
        });
      }}
    >
      {next === 'paused' ? 'Pause' : 'Resume'}
    </Button>
  );
}

function plural(n: number, word: string) {
  return `${fmtInt(n)} ${word}${n === 1 ? '' : 's'}`;
}
