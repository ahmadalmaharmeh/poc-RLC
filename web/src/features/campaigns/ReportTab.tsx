import { Clock, Download, PhoneIncoming, RefreshCw, ShieldCheck, Split, Target, UserCheck, Users, Wallet } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CampaignReport } from '@/api/client';
import { useCampaignReport, type ReportRange } from '@/api/queries';
import { BarList, ChartCard, ColumnChart, Funnel, MiniTable, StatTile, TrendChart, type Series } from '@/components/charts/charts';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton } from '@/components/ui/primitives';
import { DataTable } from '@/components/ui/table';
import { cn } from '@/lib/cn';
import { downloadCsv } from '@/lib/csv';
import { browserTimeZone, fmtDateTime, fmtDuration, fmtHour, fmtInt, fmtMoney, fmtPct, fmtRelative } from '@/lib/format';
import { humanize, outcomeHelp, outcomeLabel, outcomeTone, queueLabel, queueTone } from '@/lib/labels';

type Preset = 'all' | 'today' | '7d' | '30d';
const PRESETS: { value: Preset; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'all', label: 'All time' },
];

function rangeFor(p: Preset, timeZone: string): ReportRange {
  if (p === 'all') return { timeZone };
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (p === '7d') start.setDate(start.getDate() - 6);
  if (p === '30d') start.setDate(start.getDate() - 29);
  return { from: start.toISOString(), timeZone };
}

const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });

export function ReportTab({ campaignId, campaignName, onOpenCall }: { campaignId: string; campaignName: string; onOpenCall: (id: string) => void }) {
  const [preset, setPreset] = useState<Preset>('all');
  const timeZone = useMemo(browserTimeZone, []);
  const range = useMemo(() => rangeFor(preset, timeZone), [preset, timeZone]);
  const { data: r, isLoading, error, refetch, isFetching, dataUpdatedAt } = useCampaignReport(campaignId, range);

  return (
    <div className="space-y-5">
      {/* Filters: one row, above everything they scope. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Segmented value={preset} onChange={setPreset} options={PRESETS} />
          <span className="text-xs text-ink-3">Times in {timeZone}</span>
        </div>
        <div className="flex items-center gap-2 text-xs text-ink-3">
          {dataUpdatedAt > 0 && <span>Updated {fmtRelative(new Date(dataUpdatedAt).toISOString())}</span>}
          <Button size="sm" variant="ghost" onClick={() => void refetch()} aria-label="Refresh" loading={isFetching}>{!isFetching && <RefreshCw className="size-3.5" />}</Button>
          {r && <Button size="sm" icon={<Download className="size-3.5" />} onClick={() => exportLeads(r, campaignName)}>Export CSV</Button>}
        </div>
      </div>

      {error ? <ErrorState error={error} onRetry={() => void refetch()} /> : isLoading || !r ? <ReportSkeleton /> : (
        <div className={cn('space-y-5 transition-opacity', isFetching && 'opacity-70')}>
          {r.kpis.callsTotal === 0 ? (
            <Card>
              <EmptyState icon={<PhoneIncoming className="size-5" />} title={preset === 'all' ? 'No calls yet' : 'No calls in this period'}
                description={r.kpis.leadsTotal ? `${r.kpis.leadsTotal} lead(s) are in this campaign. Calls appear here as soon as they are placed.` : 'Add leads to start calling.'} />
            </Card>
          ) : <ReportBody r={r} onOpenCall={onOpenCall} />}
        </div>
      )}
    </div>
  );
}

function ReportBody({ r, onOpenCall }: { r: CampaignReport; onOpenCall: (id: string) => void }) {
  const k = r.kpis;
  const trendSeries: Series[] = [
    { key: 'calls', label: 'Calls', slot: 1 },
    { key: 'answered', label: 'Answered', slot: 2 },
    { key: 'transferred', label: 'Transferred', slot: 3 },
  ];
  const hourSeries: Series[] = [{ key: 'calls', label: 'Calls', slot: 1 }, { key: 'answered', label: 'Answered', slot: 2 }];
  const activeHours = r.hourly.filter((h) => h.calls > 0);
  const hourly = activeHours.length ? r.hourly.slice(Math.min(...activeHours.map((h) => h.hour)), Math.max(...activeHours.map((h) => h.hour)) + 1) : r.hourly;
  const totalOutcomes = r.outcomes.reduce((s, o) => s + o.count, 0);

  return (
    <>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile label="Answer rate" icon={<PhoneIncoming className="size-4" />} value={fmtPct(k.answerRate)} context={`${fmtInt(k.callsAnswered)} of ${fmtInt(k.callsTotal - k.callsInProgress)} calls answered`} />
        <StatTile label="Right person reached" icon={<UserCheck className="size-4" />} value={fmtPct(k.rightPartyRate)} context={`${fmtInt(k.rightPartyContacts)} confirmed conversations`} />
        <StatTile label="Transfers connected" icon={<Split className="size-4" />} value={`${fmtInt(k.transfersConnected)} / ${fmtInt(k.transfersAttempted)}`} context={k.transfersAttempted ? `${fmtPct(k.transferConnectRate)} connect rate` : 'No transfers attempted'} />
        <StatTile label="Avg talk time" icon={<Clock className="size-4" />} value={fmtDuration(k.avgTalkSeconds)} context={`Median ${fmtDuration(k.medianTalkSeconds)} · ${fmtDuration(k.totalTalkSeconds)} total`} />
        <StatTile label="Leads reached" icon={<Users className="size-4" />} value={`${fmtInt(k.leadsReached)} / ${fmtInt(k.leadsTotal)}`} context={`${fmtInt(k.leadsDialled)} dialled at least once`} />
        <StatTile label="Income collected" icon={<Wallet className="size-4" />} value={fmtInt(k.incomeCollected)} context={`${fmtInt(k.incomeConfirmed)} confirmed · avg ${fmtMoney(k.avgStatedIncome)}`} />
        <StatTile label="Meet the requirement" icon={<Target className="size-4" />} value={fmtInt(k.meetsRequirement)} context="Stated income ≥ required income" />
        <StatTile label="Proof available" icon={<ShieldCheck className="size-4" />} value={fmtInt(k.proofAvailable)} context={`${fmtInt(k.callbacks)} callback(s) requested`} />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <ChartCard title="Lead funnel" subtitle="Distinct leads reaching each stage; % = conversion from the stage above"
          table={<MiniTable head={['Stage', 'Leads', 'From previous']} rows={r.funnel.map((f, i) => [f.stage, f.count, i ? fmtPct(r.funnel[i - 1]!.count ? Math.round((f.count / r.funnel[i - 1]!.count) * 1000) / 10 : null) : '—'])} />}>
          <Funnel stages={r.funnel} />
        </ChartCard>
        <ChartCard title="Call outcomes" subtitle="One business result per call"
          table={<MiniTable head={['Outcome', 'Calls', 'Share']} rows={r.outcomes.map((o) => [outcomeLabel(o.outcome), o.count, fmtPct(Math.round((o.count / totalOutcomes) * 1000) / 10)])} />}>
          <BarList total={totalOutcomes} items={[...r.outcomes].sort((a, b) => b.count - a.count).map((o) => ({
            key: o.outcome, value: o.count, hint: outcomeHelp(o.outcome),
            label: <span className="inline-flex items-center gap-2"><Badge tone={outcomeTone(o.outcome)} dot>{outcomeLabel(o.outcome)}</Badge></span>,
          }))} />
        </ChartCard>
      </div>

      <ChartCard title="Calls over time" subtitle="Per day" legend={trendSeries}
        table={<MiniTable head={['Day', 'Calls', 'Answered', 'Transferred']} rows={r.daily.map((d) => [dayLabel(d.date), d.calls, d.answered, d.transferred])} />}>
        {r.daily.length > 14 ? <TrendChart data={r.daily} x="date" series={trendSeries} xFormatter={dayLabel} /> : <ColumnChart data={r.daily} x="date" series={trendSeries} xFormatter={dayLabel} height={200} />}
      </ChartCard>

      <div className="grid gap-5 lg:grid-cols-2">
        <ChartCard title="Best time to call" subtitle="Calls and answers by hour of day" legend={hourSeries}
          table={<MiniTable head={['Hour', 'Calls', 'Answered', 'Answer rate']} rows={r.hourly.filter((h) => h.calls).map((h) => [fmtHour(h.hour), h.calls, h.answered, fmtPct(Math.round((h.answered / h.calls) * 1000) / 10)])} />}>
          <ColumnChart data={hourly} x="hour" series={hourSeries} xFormatter={(h) => fmtHour(Number(h))} />
        </ChartCard>
        <ChartCard title="Talk time" subtitle="Answered calls by duration"
          table={<MiniTable head={['Duration', 'Calls']} rows={r.durations.map((d) => [d.bucket, d.count])} />}>
          <ColumnChart data={r.durations} x="bucket" series={[{ key: 'count', label: 'Calls', slot: 1 }]} />
        </ChartCard>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <ChartCard title="Why customers were routed" subtitle="What customers asked for when the AI involved a specialist"
          table={<MiniTable head={['Intent', 'Requests']} rows={r.routing.intents.map((i) => [humanize(i.intent), i.count])} />}>
          <BarList items={r.routing.intents.map((i) => ({ key: i.intent, label: humanize(i.intent), value: i.count }))} emptyLabel="No routing requests yet" />
          {r.routing.buyers.length > 0 && (
            <div className="mt-5">
              <p className="mb-2 text-xs font-medium text-ink-3">Specialists</p>
              <MiniTable head={['Specialist', 'Transfers', 'Connected', 'Connect rate']} rows={r.routing.buyers.map((b) => [humanize(b.buyer), b.attempted, b.connected, fmtPct(b.attempted ? Math.round((b.connected / b.attempted) * 1000) / 10 : null)])} />
            </div>
          )}
        </ChartCard>
        <ChartCard title="Caller ID performance" subtitle="Answer rate by the number leads saw"
          table={<MiniTable head={['Number', 'Calls', 'Answered', 'Answer rate']} rows={r.callerIds.map((c) => [c.number, c.calls, c.answered, fmtPct(c.answerRate)])} />}>
          <BarList max={100} formatValue={(n) => `${n}%`} items={r.callerIds.map((c) => ({
            key: c.number, value: c.answerRate ?? 0,
            label: <span className="font-mono">{c.number}</span>,
            secondary: <span className="ml-1.5 text-ink-3">{c.answered}/{c.calls}</span>,
          }))} />
        </ChartCard>
      </div>

      <Card>
        <CardHeader title="Results by lead" description="Latest state of every lead in this campaign. Click a row to open its last call." />
        <DataTable
          rows={r.leads}
          rowKey={(l) => l.leadId}
          onRowClick={(l) => l.lastCallId && onOpenCall(l.lastCallId)}
          initialSort={{ key: 'last', dir: 'desc' }}
          maxHeight="560px"
          dense
          empty={<EmptyState title="No leads in this campaign" />}
          columns={[
            { key: 'name', header: 'Lead', sort: (l) => l.name.toLowerCase(), cell: (l) => <div><p className="font-medium text-ink">{l.name}</p><p className="font-mono text-xs text-ink-3">{l.phone}</p></div> },
            { key: 'queue', header: 'Status', sort: (l) => l.queueStatus, cell: (l) => <Badge tone={queueTone(l.queueStatus)}>{queueLabel(l.queueStatus)}</Badge> },
            { key: 'outcome', header: 'Last outcome', sort: (l) => l.lastOutcome, cell: (l) => (l.lastOutcome ? <Badge tone={outcomeTone(l.lastOutcome)} dot>{outcomeLabel(l.lastOutcome)}</Badge> : <span className="text-ink-3">Not called</span>) },
            { key: 'calls', header: 'Calls', align: 'right', sort: (l) => l.calls, cell: (l) => l.calls },
            { key: 'income', header: 'Stated / required', align: 'right', sort: (l) => l.statedIncome, cell: (l) => (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-ink">{fmtMoney(l.statedIncome)}</span><span className="text-ink-3">/ {fmtMoney(l.requiredIncome)}</span>
                {l.meetsRequirement === true && <Badge tone="good">Meets</Badge>}
                {l.meetsRequirement === false && <Badge tone="neutral">Below</Badge>}
              </span>
            ) },
            { key: 'last', header: 'Last call', align: 'right', sort: (l) => l.lastCallAt, cell: (l) => <span className="text-ink-3">{fmtDateTime(l.lastCallAt)}</span> },
          ]}
        />
      </Card>
    </>
  );
}

function exportLeads(r: CampaignReport, name: string) {
  downloadCsv(`${name.replace(/[^\w-]+/g, '_')}-results-${new Date().toISOString().slice(0, 10)}.csv`,
    ['Lead', 'Phone', 'Queue status', 'Attempts', 'Calls', 'Last outcome', 'Last call (UTC)', 'Reported income', 'Stated income', 'Required income', 'Meets requirement', 'Transferred'],
    r.leads.map((l) => [l.name, l.phone, l.queueStatus, l.attempts, l.calls, l.lastOutcome ? outcomeLabel(l.lastOutcome) : '', l.lastCallAt ?? '', l.reportedIncome, l.statedIncome, l.requiredIncome, l.meetsRequirement, l.transferred]));
}

function ReportSkeleton() {
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div>
      <div className="grid gap-5 lg:grid-cols-2"><Skeleton className="h-72 rounded-xl" /><Skeleton className="h-72 rounded-xl" /></div>
      <Skeleton className="h-72 rounded-xl" />
    </div>
  );
}
