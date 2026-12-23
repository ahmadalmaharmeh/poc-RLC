import { BookOpen, Copy, MapPin, Pause, Phone, Play, UserRound } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { useCampaign, useUpdateCampaign } from '@/api/queries';
import { PageBody, PageHeader } from '@/components/layout/AppShell';
import { Badge, Button, EmptyState, ErrorState, Skeleton } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/overlay';
import { Tabs } from '@/components/ui/tabs';
import { fmtDate } from '@/lib/format';
import { campaignTone, humanize } from '@/lib/labels';
import { CallDrawer } from './CallDrawer';
import { CallsTab } from './CallsTab';
import { queueSummary } from './campaign-utils';
import { LeadsTab } from './LeadsTab';
import { ReportTab } from './ReportTab';
import { SetupTab } from './SetupTab';

type Tab = 'report' | 'calls' | 'leads' | 'setup';

export function CampaignDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'report';
  const callId = params.get('call');
  const { data: c, isLoading, error, refetch } = useCampaign(id);
  const update = useUpdateCampaign(id);
  const [confirmPause, setConfirmPause] = useState(false);

  const setTab = (t: Tab) => setParams((p) => { p.set('tab', t); p.delete('call'); return p; });
  const openCall = (cid: string) => setParams((p) => { p.set('call', cid); return p; });
  const closeCall = () => setParams((p) => { p.delete('call'); return p; });

  if (error) return <PageBody><ErrorState error={error} onRetry={() => void refetch()} /></PageBody>;
  if (isLoading || !c) {
    return <PageBody className="space-y-4"><Skeleton className="h-10 w-80" /><Skeleton className="h-6 w-96" /><Skeleton className="h-96" /></PageBody>;
  }
  if (!c) return <EmptyState title="Campaign not found" />;

  const q = queueSummary(c);
  const setStatus = (status: 'active' | 'paused') =>
    update.mutate({ status }, { onSuccess: () => { toast.success(status === 'paused' ? 'Campaign paused' : 'Campaign resumed'); setConfirmPause(false); }, onError: (e) => toast.error(e.message) });

  return (
    <>
      <PageHeader
        breadcrumb={<Link to="/campaigns" className="hover:text-ink">Campaigns</Link>}
        title={c.name}
        meta={<><Badge tone={campaignTone(c.status)} dot>{humanize(c.status)}</Badge>{q.live > 0 && <Badge tone="accent" dot pulse>{q.live} on a call</Badge>}</>}
        description={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5"><UserRound className="size-3.5" />{c.agentProfile.name} · v{c.agentProfile.version}</span>
            <span className="inline-flex items-center gap-1.5"><BookOpen className="size-3.5" />{c.knowledge.scope === 'selected' ? `${c.knowledge.articles.length} selected answers` : 'Full library'}</span>
            <span className="inline-flex items-center gap-1.5">{c.callerId.mode === 'local_presence' ? <MapPin className="size-3.5" /> : <Phone className="size-3.5" />}{c.callerId.mode === 'local_presence' ? 'Local presence' : (c.callerId.phoneNumber?.e164 ?? 'Default number')}</span>
            <span>Created {fmtDate(c.createdAt)}</span>
          </span>
        }
        actions={
          <>
            <Button variant="ghost" icon={<Copy className="size-4" />} title="Start a new campaign with the same setup" onClick={() => navigate(`/campaigns/new?from=${c.id}`)}>Duplicate</Button>
            {c.status === 'active' ? <Button icon={<Pause className="size-4" />} onClick={() => setConfirmPause(true)}>Pause</Button>
              : c.status === 'paused' ? <Button variant="primary" icon={<Play className="size-4" />} loading={update.isPending} onClick={() => setStatus('active')}>Resume</Button> : null}
          </>
        }
      />
      <div className="border-b border-line bg-surface">
        <div className="mx-auto max-w-7xl overflow-x-auto px-4 sm:px-8">
          <Tabs<Tab> value={tab} onChange={setTab} className="border-b-0" tabs={[
            { value: 'report', label: 'Report' },
            { value: 'calls', label: 'Calls' },
            { value: 'leads', label: 'Leads', count: q.total },
            { value: 'setup', label: 'Setup' },
          ]} />
        </div>
      </div>
      <PageBody>
        {tab === 'report' && <ReportTab campaignId={c.id} campaignName={c.name} onOpenCall={openCall} />}
        {tab === 'calls' && <CallsTab campaignId={c.id} onOpenCall={openCall} />}
        {tab === 'leads' && <LeadsTab campaignId={c.id} campaignActive={c.status === 'active'} onOpenCall={openCall} />}
        {tab === 'setup' && <SetupTab campaign={c} />}
      </PageBody>
      <CallDrawer callId={callId} onClose={closeCall} />
      <ConfirmDialog open={confirmPause} onClose={() => setConfirmPause(false)} onConfirm={() => setStatus('paused')} loading={update.isPending}
        title="Pause this campaign?" confirmLabel="Pause campaign"
        body={<>No new calls are placed while it is paused. Calls already in progress are not interrupted. {q.active > 0 && <>{q.active} lead(s) stay scheduled and continue when you resume.</>}</>} />
    </>
  );
}
