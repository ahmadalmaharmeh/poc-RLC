import { MapPin, UserPlus, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useAddLeads, useCallerPreview, useCampaignReport, useQueue, useSystemInfo } from '@/api/queries';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Mono, Skeleton } from '@/components/ui/primitives';
import { Dialog } from '@/components/ui/overlay';
import { DataTable } from '@/components/ui/table';
import { fmtDateTime, fmtRelative } from '@/lib/format';
import { CALLER_SOURCE, outcomeLabel, outcomeTone, queueLabel, queueTone } from '@/lib/labels';
import { Callout, LeadPicker } from './editors';

export function LeadsTab({ campaignId, campaignActive, onOpenCall }: { campaignId: string; campaignActive: boolean; onOpenCall: (id: string) => void }) {
  const report = useCampaignReport(campaignId, { timeZone: 'UTC' });
  const queue = useQueue(campaignId);
  const [adding, setAdding] = useState(false);
  const leads = report.data?.leads ?? [];
  const leadIds = useMemo(() => leads.map((l) => l.leadId).slice(0, 200), [leads]);
  const preview = useCallerPreview(campaignId, leadIds);
  const queueByLead = useMemo(() => new Map((queue.data ?? []).map((q) => [q.leadId, q])), [queue.data]);
  const callerByLead = useMemo(() => new Map((preview.data ?? []).map((p) => [p.leadId, p])), [preview.data]);

  if (report.error) return <ErrorState error={report.error} onRetry={() => void report.refetch()} />;
  return (
    <>
      <Card>
        <CardHeader
          title="Leads in this campaign"
          description="Queue state, attempts, and the number each lead will see when called."
          actions={<Button variant="primary" icon={<UserPlus className="size-4" />} onClick={() => setAdding(true)} disabled={!campaignActive} title={campaignActive ? undefined : 'Resume the campaign to add leads'}>Add leads</Button>}
        />
        {report.isLoading ? <div className="space-y-3 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div> : (
          <DataTable
            rows={leads}
            rowKey={(l) => l.leadId}
            onRowClick={(l) => l.lastCallId && onOpenCall(l.lastCallId)}
            initialSort={{ key: 'name', dir: 'asc' }}
            empty={<EmptyState icon={<Users className="size-5" />} title="No leads yet" description="Add leads to start calling them inside the calling window."
              action={campaignActive && <Button variant="primary" icon={<UserPlus className="size-4" />} onClick={() => setAdding(true)}>Add leads</Button>} />}
            columns={[
              { key: 'name', header: 'Lead', sort: (l) => l.name.toLowerCase(), cell: (l) => <div><p className="font-medium text-ink">{l.name}</p><Mono className="text-ink-3">{l.phone}</Mono></div> },
              { key: 'status', header: 'Status', sort: (l) => l.queueStatus, cell: (l) => <Badge tone={queueTone(l.queueStatus)}>{queueLabel(l.queueStatus)}</Badge> },
              { key: 'attempts', header: 'Attempts', align: 'right', sort: (l) => l.attempts, cell: (l) => l.attempts },
              { key: 'next', header: 'Next attempt', sort: (l) => queueByLead.get(l.leadId)?.nextAttemptAt ?? null, cell: (l) => {
                const q = queueByLead.get(l.leadId);
                return q && q.status === 'pending' ? <span title={fmtDateTime(q.nextAttemptAt)} className="text-ink-2">{fmtRelative(q.nextAttemptAt)}</span> : <span className="text-ink-3">—</span>;
              } },
              { key: 'outcome', header: 'Last outcome', sort: (l) => l.lastOutcome, cell: (l) => (l.lastOutcome ? <Badge tone={outcomeTone(l.lastOutcome)} dot>{outcomeLabel(l.lastOutcome)}</Badge> : <span className="text-ink-3">Not called</span>) },
              { key: 'caller', header: 'Calls from', cell: (l) => {
                const p = callerByLead.get(l.leadId);
                if (!p) return preview.isLoading ? <Skeleton className="h-4 w-28" /> : <span className="text-ink-3">—</span>;
                return <span className="inline-flex items-center gap-1.5" title={CALLER_SOURCE[p.source]}><Mono className="text-ink">{p.from}</Mono>{p.source === 'region' && <MapPin className="size-3.5 text-ink-3" />}</span>;
              } },
            ]}
          />
        )}
      </Card>
      <AddLeadsDialog open={adding} onClose={() => setAdding(false)} campaignId={campaignId} existing={new Set(leads.map((l) => l.leadId))} />
    </>
  );
}

function AddLeadsDialog({ open, onClose, campaignId, existing }: { open: boolean; onClose: () => void; campaignId: string; existing: Set<string> }) {
  const [ids, setIds] = useState<string[]>([]);
  const add = useAddLeads(campaignId);
  const sys = useSystemInfo();
  const fresh = ids.filter((id) => !existing.has(id));
  return (
    <Dialog open={open} onClose={onClose} width="max-w-4xl" title="Add leads" description="They are scheduled immediately and called inside the campaign's calling window."
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!ids.length} loading={add.isPending} onClick={() => add.mutate({ leadIds: ids }, {
          onSuccess: (r) => { toast.success(`${r.enqueued} lead(s) scheduled`, { description: r.skippedBusy ? `${r.skippedBusy} skipped: on a call right now.` : undefined }); setIds([]); onClose(); },
          onError: (e) => toast.error(e.message),
        })}>Schedule {ids.length || ''} lead{ids.length === 1 ? '' : 's'}</Button>
      </>}>
      <div className="space-y-3">
        {sys.data?.telephonyMode === 'twilio' && <Callout tone="warn">Telephony is <b>live</b>: these leads will receive <b>real phone calls</b>.</Callout>}
        {ids.length > fresh.length && <Callout>{ids.length - fresh.length} selected lead(s) are already in this campaign; they will be scheduled again.</Callout>}
        <LeadPicker value={ids} onChange={setIds} />
      </div>
    </Dialog>
  );
}
