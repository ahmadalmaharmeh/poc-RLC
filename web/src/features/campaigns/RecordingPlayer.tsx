import { AlertTriangle, Download, Headphones, Loader2, Pause, Play, RotateCcw, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { Schemas } from '@/api/client';
import { useRetryRecording } from '@/api/queries';
import { Badge, Button } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';

type Recording = Schemas['CallRecording'];
const RATES = [1, 1.25, 1.5, 2] as const;

export const clock = (s: number) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/** Playback state shared by the player and the transcript (click a line to jump there, the current line highlights). */
export function usePlayer() {
  const ref = useRef<HTMLAudioElement | null>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [rate, setRateState] = useState<number>(1);
  const [started, setStarted] = useState(false);

  const seek = useCallback((t: number, autoplay = true) => {
    const a = ref.current;
    if (!a) return;
    a.currentTime = Math.max(0, Math.min(t, Number.isFinite(a.duration) ? a.duration : t));
    setTime(a.currentTime);
    setStarted(true);
    if (autoplay && a.paused) void a.play().catch(() => undefined);
  }, []);
  const toggle = useCallback(() => {
    const a = ref.current;
    if (!a) return;
    setStarted(true);
    if (a.paused) void a.play().catch(() => undefined);
    else a.pause();
  }, []);
  const setRate = useCallback((r: number) => {
    setRateState(r);
    if (ref.current) ref.current.playbackRate = r;
  }, []);
  const bind = {
    ref,
    onTimeUpdate: () => setTime(ref.current?.currentTime ?? 0),
    onLoadedMetadata: () => {
      const a = ref.current!;
      setDuration(Number.isFinite(a.duration) ? a.duration : 0);
      a.playbackRate = rate;
    },
    onDurationChange: () => setDuration(Number.isFinite(ref.current?.duration ?? NaN) ? ref.current!.duration : 0),
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onEnded: () => setPlaying(false),
    onWaiting: () => setBuffering(true),
    onPlaying: () => setBuffering(false),
    onCanPlay: () => setBuffering(false),
  };
  return { bind, time, duration, playing, buffering, rate, started, seek, toggle, setRate };
}
export type Player = ReturnType<typeof usePlayer>;

/**
 * The call's audio. The signed link is refreshed in the background; the element keeps its current source while it
 * plays and only switches (restoring the position) if the old link stops working.
 */
export function RecordingPlayer({ callId, recording, player, finalized }: { callId: string; recording: Recording | undefined; player: Player; finalized: boolean }) {
  const retry = useRetryRecording();
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const resumeAt = useRef<number | null>(null);

  useEffect(() => {
    if (recording?.playbackUrl && !src) setSrc(recording.playbackUrl);
  }, [recording?.playbackUrl, src]);

  const onError = () => {
    // Most likely an expired link: switch to the fresh one (if any) and continue where we were.
    if (recording?.playbackUrl && recording.playbackUrl !== src) {
      resumeAt.current = player.time;
      setSrc(recording.playbackUrl);
    } else setFailed(true);
  };

  if (!recording) return <div className="h-[86px] animate-pulse rounded-xl bg-surface-2" />;

  if (recording.status !== 'stored') {
    const state =
      recording.status === 'pending' ? { icon: <Loader2 className="size-4 animate-spin" />, title: 'Preparing the recording…', body: 'Twilio finished the recording; it is being archived to secure storage. This usually takes under a minute.' }
        : recording.status === 'failed' ? { icon: <AlertTriangle className="size-4 text-warn" />, title: 'The recording could not be archived', body: recording.error ?? 'Unknown error.' }
          : !recording.recordingEnabled ? { icon: <Headphones className="size-4" />, title: 'Call recording is off', body: 'Set RECORDING_ENABLED=true on the server to record new calls.' }
            : !finalized ? { icon: <Loader2 className="size-4 animate-spin" />, title: 'Recording in progress', body: 'The recording becomes available a moment after the call ends.' }
              : { icon: <Headphones className="size-4" />, title: 'No recording for this call', body: 'The call was not answered, or the campaign does not record calls.' };
    return (
      <div className="flex items-start gap-3 rounded-xl border border-line bg-surface-2/60 px-4 py-3.5">
        <span className="mt-0.5 text-ink-3">{state.icon}</span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-ink">{state.title}</p>
          <p className="mt-0.5 text-[12.5px] text-ink-3 break-words">{state.body}</p>
        </div>
        {recording.status === 'failed' && (
          <Button size="sm" loading={retry.isPending} onClick={() => retry.mutate(callId, { onSuccess: () => toast.success('Archiving again'), onError: (e) => toast.error(e.message) })}>Retry</Button>
        )}
      </div>
    );
  }

  const total = player.duration || recording.durationSeconds || 0;
  const pct = total ? (player.time / total) * 100 : 0;
  return (
    <div className="rounded-xl border border-line bg-surface px-3.5 py-3 shadow-card">
      {src && (
        <audio
          {...player.bind}
          src={src}
          preload="metadata"
          onError={onError}
          onLoadedMetadata={() => {
            player.bind.onLoadedMetadata();
            if (resumeAt.current != null) {
              player.seek(resumeAt.current);
              resumeAt.current = null;
            }
          }}
          className="hidden"
        />
      )}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={player.toggle}
          disabled={failed || !src}
          aria-label={player.playing ? 'Pause' : 'Play'}
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow-card transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
        >
          {player.buffering && player.playing ? <Loader2 className="size-4 animate-spin" /> : player.playing ? <Pause className="size-4" /> : <Play className="size-4 translate-x-px" />}
        </button>
        <div className="min-w-0 flex-1">
          <input
            type="range"
            min={0}
            max={total || 1}
            step={0.1}
            value={Math.min(player.time, total || 1)}
            onChange={(e) => player.seek(Number(e.target.value), player.playing)}
            aria-label="Seek"
            disabled={failed}
            className="h-1.5 w-full cursor-pointer appearance-none rounded-full accent-[var(--color-accent)]"
            style={{ background: `linear-gradient(to right, var(--color-accent) ${pct}%, var(--color-surface-3) ${pct}%)` }}
          />
          <div className="mt-1 flex items-center justify-between text-[11.5px] tabular-nums text-ink-3">
            <span>{clock(player.time)}</span>
            <span>{clock(total)}</span>
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <IconBtn label="Back 10 seconds" onClick={() => player.seek(player.time - 10, player.playing)}><RotateCcw className="size-3.5" /></IconBtn>
        <IconBtn label="Forward 10 seconds" onClick={() => player.seek(player.time + 10, player.playing)}><RotateCw className="size-3.5" /></IconBtn>
        <div className="ml-1 flex rounded-lg bg-surface-2 p-0.5" role="group" aria-label="Playback speed">
          {RATES.map((r) => (
            <button key={r} type="button" onClick={() => player.setRate(r)} aria-pressed={player.rate === r}
              className={cn('rounded-md px-2 py-0.5 text-[11.5px] font-medium tabular-nums transition', player.rate === r ? 'bg-surface text-ink shadow-card' : 'text-ink-3 hover:text-ink')}>
              {r}×
            </button>
          ))}
        </div>
        {recording.channels === 2 && <Badge tone="neutral" className="ml-1">Dual channel</Badge>}
        {failed && <span className="text-xs text-bad">Playback failed. Reopen the call to get a fresh link.</span>}
        {recording.downloadUrl && (
          <a href={recording.downloadUrl} className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-ink-2 hover:bg-surface-2 hover:text-ink" download>
            <Download className="size-3.5" />Download
          </a>
        )}
      </div>
    </div>
  );
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className="flex size-7 items-center justify-center rounded-lg text-ink-2 transition hover:bg-surface-2 hover:text-ink">
      {children}
    </button>
  );
}
