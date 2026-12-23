import { Headphones, PhoneCall, Sparkles } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CallSummary } from '@/api/client';
import { useCampaignCalls } from '@/api/queries';
import { Badge, Card, EmptyState, ErrorState, Segmented, Skeleton } from '@/components/ui/primitives';
import { DataTable } from '@/components/ui/table';
import { fmtDateTime, fmtDuration, fmtMoney } from '@/lib/format';
import { callStatusLabel, callStatusTone, isLiveCall } from '@/lib/labels';
import { sentimentLabel, sentimentTone } from './CallInsightsPanel';

type F = 'all' | 'live' | 'answered' | 'missed';

export function CallsTab({ campaignId, onOpenCall }: { campaignId: string; onOpenCall: (id: string) => void }) {
  const { data, isLoading, error, refetch } = useCampaignCalls(campaignId);
  const [f, setF] = useState<F>('all');
  const rows = useMemo(() => (data ?? []).filter((c) =>
    f === 'all' ? true : f === 'live' ? isLiveCall(c.status) : f === 'answered' ? c.startedAt !== null || c.status === 'completed' : ['no_answer', 'busy', 'failed', 'cancelled'].includes(c.status)), [data, f]);
  const liveCount = (data ?? []).filter((c) => isLiveCall(c.status)).length;

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <Segmented<F> value={f} onChange={setF} options={[
          { value: 'all', label: `All${data ? ` (${data.length})` : ''}` },
          { value: 'live', label: `Live${liveCount ? ` (${liveCount})` : ''}` },
          { value: 'answered', label: 'Answered' },
          { value: 'missed', label: 'Not answered' },
        ]} />
        <span className="text-xs text-ink-3">Newest 200 · refreshes every 10 seconds</span>
      </div>
      {isLoading ? <div className="space-y-3 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</div> : (
        <DataTable<CallSummary>
          rows={rows}
          rowKey={(c) => c.id}
          onRowClick={(c) => onOpenCall(c.id)}
          initialSort={{ key: 'time', dir: 'desc' }}
          empty={<EmptyState icon={<PhoneCall className="size-5" />} title="No calls here" description="Calls appear as soon as they are placed." />}
          columns={[
            { key: 'time', header: 'Time', sort: (c) => c.createdAt, cell: (c) => <span className="text-ink">{fmtDateTime(c.createdAt)}</span> },
            { key: 'lead', header: 'Lead', sort: (c) => c.leadName ?? '', cell: (c) => <span className="font-medium text-ink">{c.leadName ?? '—'}</span> },
            { key: 'status', header: 'Status', sort: (c) => c.status, cell: (c) => <Badge tone={callStatusTone(c.status)} dot pulse={isLiveCall(c.status)}>{callStatusLabel(c.status)}</Badge> },
            { key: 'attempt', header: 'Attempt', align: 'right', sort: (c) => c.attemptNumber, cell: (c) => c.attemptNumber },
            {
              key: 'duration', header: 'Duration', align: 'right', sort: (c) => c.durationSeconds,
              cell: (c) => (
                <span className="inline-flex items-center gap-1.5">
                  {c.recordingStatus === 'stored' && <Headphones className="size-3.5 text-ink-3" aria-label="Recording available" />}
                  {fmtDuration(c.durationSeconds)}
                </span>
              ),
            },
            { key: 'ai', header: 'AI summary', sort: (c) => c.insights?.agentScore ?? -1, cell: (c) => <InsightCell c={c} /> },
            { key: 'collected', header: 'Recorded', cell: (c) => <Collected info={c.collectedInformation} /> },
          ]}
        />
      )}
    </Card>
  );
}

function InsightCell({ c }: { c: CallSummary }) {
  const i = c.insights;
  if (!i) return <span className="text-ink-3">—</span>;
  if (i.status === 'pending' || i.status === 'processing') return <span className="inline-flex items-center gap-1 text-xs text-ink-3"><Sparkles className="size-3 animate-pulse" />Analysing…</span>;
  if (i.status !== 'completed') return <span className="text-xs text-ink-3">{i.status === 'skipped' ? 'No conversation' : 'Failed'}</span>;
  return (
    <div className="flex max-w-72 flex-col gap-1">
      <div className="flex items-center gap-1">
        <Badge tone={sentimentTone(i.sentiment)}>{sentimentLabel(i.sentiment)}</Badge>
        {i.agentScore != null && <Badge tone="neutral">{i.agentScore.toFixed(1)}/5</Badge>}
      </div>
      {i.headline && <span className="truncate text-xs text-ink-3" title={i.headline}>{i.headline}</span>}
    </div>
  );
}

function Collected({ info }: { info: Record<string, unknown> }) {
  const chips: string[] = [];
  if (typeof info['monthly_income'] === 'number') chips.push(`Income ${fmtMoney(info['monthly_income'] as number)}${info['income_confirmed'] === true ? ' ✓' : ''}`);
  if (info['proof_available'] === true) chips.push('Proof');
  if (info['callback_requested'] === true) chips.push('Callback');
  if (info['identity_confirmed'] === false) chips.push('Wrong person');
  if (!chips.length) return <span className="text-ink-3">—</span>;
  return <div className="flex flex-wrap gap-1">{chips.map((c) => <Badge key={c} tone="neutral">{c}</Badge>)}</div>;
}
