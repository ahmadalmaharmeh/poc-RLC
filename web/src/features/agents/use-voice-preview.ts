import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { apiKey } from '@/api/client';

/** Fetched samples, kept for the browser session: replaying a voice never hits the API again. */
const urls = new Map<string, string>();

/** A name the sample endpoint accepts (letters only); otherwise the server picks a default for the gender. */
const sampleName = (name?: string) => (name && /^[\p{L}\p{M}' .-]{1,40}$/u.test(name.trim()) ? name.trim() : undefined);

/**
 * Plays a voice sample (`GET /v1/agent-profiles/voices/{id}/sample`). One sample plays at a time;
 * playing another, or leaving the page, stops the current one.
 *
 * `source` identifies the button that started playback. Two agents can share a voice and a name,
 * so the audio cache is keyed by voice + name, but the playing state follows the button.
 */
export function useVoicePreview() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<{ source: string; phase: 'loading' | 'playing' } | null>(null);

  const run = useRef(0);

  const stop = useCallback(() => {
    run.current += 1;
    audio.current?.pause();
    audio.current = null;
    setState(null);
  }, []);
  useEffect(() => stop, [stop]);

  const play = useCallback(async (voiceId: string, name?: string, source?: string) => {
    const n = sampleName(name);
    const key = `${voiceId}|${n ?? ''}`;
    const src = source ?? key;
    stop();
    const mine = run.current;
    const stale = () => run.current !== mine;
    setState({ source: src, phase: 'loading' });
    try {
      let url = urls.get(key);
      if (!url) {
        const res = await fetch(`/v1/agent-profiles/voices/${voiceId}/sample${n ? `?name=${encodeURIComponent(n)}` : ''}`, { headers: { 'x-api-key': apiKey.get() ?? '' } });
        if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? `HTTP ${res.status}`);
        url = URL.createObjectURL(await res.blob());
        urls.set(key, url);
      }
      if (stale()) return;
      const el = new Audio(url);
      audio.current = el;
      el.onended = () => { if (audio.current === el) stop(); };
      await el.play();
      setState((s) => (s?.source === src ? { source: src, phase: 'playing' } : s));
    } catch (e) {
      if (stale()) return;
      setState(null);
      toast.error('Could not play the voice sample', { description: (e as Error).message });
    }
  }, [stop]);

  const status = (voiceId: string, name?: string, source?: string) => {
    const src = source ?? `${voiceId}|${sampleName(name) ?? ''}`;
    return state?.source === src ? state.phase : 'idle';
  };
  return { play, stop, status };
}
