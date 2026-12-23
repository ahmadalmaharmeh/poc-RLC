import { Bot, Headphones, PhoneOff, Split, User } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CallDetail } from '@/api/client';
import { useCallRecording } from '@/api/queries';
import { Tabs } from '@/components/ui/tabs';
import { CallInsightsPanel } from './CallInsightsPanel';
import { RecordingPlayer, clock, usePlayer } from './RecordingPlayer';
import { toast } from 'sonner';
import { useCall, useHangup } from '@/api/queries';
import { Badge, Button, ErrorState, Mono, Skeleton } from '@/components/ui/primitives';
import { ConfirmDialog, Drawer } from '@/components/ui/overlay';
import { cn } from '@/lib/cn';
import { fmtDateTime, fmtDuration } from '@/lib/format';
import { callStatusLabel, callStatusTone, humanize, isLiveCall, outcomeLabel, outcomeTone } from '@/lib/labels';

const FIELD_LABELS: Record<string, string> = {
  identity_confirmed: 'Identity confirmed',
  monthly_income: 'Monthly income',
  income_confirmed: 'Income confirmed',
  employment_status: 'Employment',
  income_source: 'Income source',
  proof_available: 'Proof available',
  callback_requested: 'Callback requested',
  preferred_callback_time: 'Preferred callback time',
  end_reason: 'Ended because',
};
const show = (v: unknown) => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'number' ? v.toLocaleString() : humanize(String(v)));

/** Everything about one call: recording, AI summary, live/complete transcript, collected facts and routing. */
export function CallDrawer({ callId, onClose }: { callId: string | null; onClose: () => void }) {
  const { data: c, isLoading, error } = useCall(callId);
  const hangup = useHangup();
  const [confirm, setConfirm] = useState(false);
  const live = c ? isLiveCall(c.status) : false;
  return (
    <Drawer
      open={!!callId}
      onClose={onClose}
      title={c ? c.leadName ?? 'Call' : 'Call'}
      subtitle={c && <span className="flex items-center gap-2">{fmtDateTime(c.createdAt)} · attempt {c.attemptNumber}{c.twilioCallSid && <Mono className="text-ink-3">{c.twilioCallSid}</Mono>}</span>}
      actions={live && <Button size="sm" variant="danger" icon={<PhoneOff className="size-3.5" />} onClick={() => setConfirm(true)}>Hang up</Button>}
    >
      {error ? <div className="p-6"><ErrorState error={error} /></div> : isLoading || !c ? (
        <div className="space-y-3 p-6"><Skeleton className="h-16" /><Skeleton className="h-40" /><Skeleton className="h-64" /></div>
      ) : (
        <CallBody key={c.id} c={c} live={live} />
      )}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} title="Hang up this call?" confirmLabel="Hang up" tone="danger" loading={hangup.isPending}
        body="The customer is disconnected immediately. The call is finalized as usual."
        onConfirm={() => c && hangup.mutate(c.id, { onSuccess: () => { toast.success('Call ended'); setConfirm(false); }, onError: (e) => toast.error(e.message) })} />
    </Drawer>
  );
}

type Tab = 'summary' | 'conversation' | 'details';

function CallBody({ c, live }: { c: CallDetail; live: boolean }) {
  const [tab, setTab] = useState<Tab>(c.finalized ? 'summary' : 'conversation');
  const { data: recording } = useCallRecording(c.id, c.finalized);
  const player = usePlayer();
  const playable = recording?.status === 'stored';

  // Transcript turn -> position in the audio (recording start, else call start). Approximate: Twilio and Nova clocks.
  const origin = recording?.startedAt ?? c.startedAt;
  const offsets = useMemo(
    () => c.transcript.map((t) => (origin ? Math.max(0, (new Date(t.at).getTime() - new Date(origin).getTime()) / 1000) : null)),
    [c.transcript, origin],
  );
  const active = playable && player.started
    ? offsets.reduce<number>((acc, o, i) => (o != null && o <= player.time + 0.25 ? i : acc), -1)
    : -1;

  return (
    <div className="pb-6">
      <div className="space-y-4 px-6 pt-6">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Fact label="Status" value={<Badge tone={callStatusTone(c.status)} dot pulse={live}>{callStatusLabel(c.status)}</Badge>} />
          <Fact label="Duration" value={fmtDuration(c.durationSeconds)} />
          <Fact label="Outcome" value={c.outcome ? <Badge tone={outcomeTone(c.outcome)}>{outcomeLabel(c.outcome)}</Badge> : '—'} />
          <Fact label="Transcript" value={humanize(c.transcriptStatus)} />
        </div>
      </div>

      {/* Stays in view while reading the transcript. */}
      <div className={cn('z-10 bg-surface px-6 pt-4 pb-2', playable && 'sticky top-0')}>
        <h4 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold"><Headphones className="size-3.5 text-ink-3" />Recording</h4>
        <RecordingPlayer callId={c.id} recording={recording} player={player} finalized={c.finalized} />
        <Tabs<Tab> className="mt-4" value={tab} onChange={setTab} tabs={[
          { value: 'summary', label: 'AI summary' },
          { value: 'conversation', label: 'Conversation', count: c.transcript.length },
          { value: 'details', label: 'Details' },
        ]} />
      </div>

      <div className="px-6 pt-4">
        {tab === 'summary' && <CallInsightsPanel callId={c.id} finalized={c.finalized} />}
        {tab === 'conversation' && (
          <Conversation c={c} live={live} offsets={offsets} active={active} canSeek={playable} following={player.playing}
            onSeek={(t) => player.seek(t)} />
        )}
        {tab === 'details' && <Details c={c} />}
      </div>
    </div>
  );
}

function Conversation({ c, live, offsets, active, canSeek, following, onSeek }: {
  c: CallDetail; live: boolean; offsets: (number | null)[]; active: number; canSeek: boolean; following: boolean; onSeek: (t: number) => void;
}) {
  const refs = useRef<(HTMLLIElement | null)[]>([]);
  useEffect(() => {
    if (following && active >= 0) refs.current[active]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [active, following]);

  if (c.transcript.length === 0) return <p className="text-[13px] text-ink-3">{live ? 'Waiting for the first words…' : 'No conversation on this call.'}</p>;
  return (
    <>
      {live && <Badge tone="accent" dot pulse className="mb-3">Live</Badge>}
      {canSeek && <p className="mb-3 text-xs text-ink-3">Click a line to play the recording from there.</p>}
      <ol className="space-y-3">
        {c.transcript.map((t, i) => {
          const ai = t.speaker === 'assistant';
          const at = offsets[i];
          const seekable = canSeek && at != null;
          return (
            <li key={t.sequence} ref={(el) => { refs.current[i] = el; }} className={cn('flex gap-2.5', !ai && 'flex-row-reverse')}>
              <span className={cn('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full', ai ? 'bg-accent-soft text-accent-soft-ink' : 'bg-surface-3 text-ink-2')}>
                {ai ? <Bot className="size-3.5" /> : <User className="size-3.5" />}
              </span>
              <div className={cn('flex max-w-[78%] flex-col', !ai && 'items-end')}>
                <button
                  type="button"
                  disabled={!seekable}
                  onClick={() => seekable && onSeek(Math.max(0, at - 1.5))}
                  dir="auto"
                  className={cn(
                    'rounded-2xl px-3.5 py-2 text-left text-[13.5px] leading-relaxed transition disabled:cursor-default',
                    ai ? 'rounded-tl-sm bg-surface-2 text-ink' : 'rounded-tr-sm bg-accent text-white',
                    seekable && 'cursor-pointer hover:ring-2 hover:ring-accent/30',
                    i === active && 'ring-2 ring-accent ring-offset-2 ring-offset-surface',
                  )}
                >
                  {t.text}
                  {t.stage === 'INTERRUPTED' && <span className="ml-1.5 text-[11px] opacity-70">(interrupted)</span>}
                </button>
                {seekable && <span className="mt-0.5 px-1 text-[11px] tabular-nums text-ink-3">{clock(at)}</span>}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function Details({ c }: { c: CallDetail }) {
  return (
    <div className="space-y-6">
      <section>
        <h4 className="mb-2 text-[13px] font-semibold">What the AI recorded</h4>
        {Object.keys(c.collectedInformation).length === 0 ? <p className="text-[13px] text-ink-3">Nothing recorded on this call.</p> : (
          <dl className="grid gap-2 sm:grid-cols-2">
            {Object.entries(c.collectedInformation).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 rounded-lg bg-surface-2 px-3 py-2 text-[13px]">
                <dt className="text-ink-3">{FIELD_LABELS[k] ?? humanize(k)}</dt><dd className="font-medium text-ink">{show(v)}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>

      <section>
        <h4 className="mb-2 text-[13px] font-semibold">Routing decisions</h4>
        {c.routingDecisions.length === 0 ? <p className="text-[13px] text-ink-3">No routing on this call.</p> : (
          <ul className="space-y-2">
            {c.routingDecisions.map((d) => (
              <li key={d.id} className="rounded-lg border border-line p-3 text-[13px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Split className="size-4 text-ink-3" />
                  <span className="font-medium">{humanize(d.intent)}</span>
                  <span className="text-ink-3">→</span>
                  <Badge tone="neutral">{humanize(d.action)}</Badge>
                  {d.buyer && <span className="text-ink-2">{humanize(d.buyer)}</span>}
                  <Badge tone={d.status === 'connected' ? 'good' : d.status === 'buyer_no_answer' || d.status === 'failed' ? 'warn' : 'neutral'} className="ml-auto">{humanize(d.status)}</Badge>
                </div>
                {d.customerRequest && <p className="mt-1.5 text-ink-3">“{d.customerRequest}”</p>}
                {d.rule && <p className="mt-1 text-xs text-ink-3">Rule: {d.rule}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-line px-3 py-2.5">
      <p className="text-xs text-ink-3">{label}</p>
      <div className="mt-1 text-[13px] font-medium text-ink">{value}</div>
    </div>
  );
}
