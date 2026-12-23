import { useEffect, useState, useSyncExternalStore } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';
const KEY = 'rlc-theme';

export function getThemePref(): ThemePref {
  const t = localStorage.getItem(KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
}
export function setThemePref(t: ThemePref) {
  if (t === 'system') {
    localStorage.removeItem(KEY);
    delete document.documentElement.dataset.theme;
  } else {
    localStorage.setItem(KEY, t);
    document.documentElement.dataset.theme = t;
  }
  window.dispatchEvent(new Event('rlc:theme'));
}

/** Re-renders whenever the effective theme can change (toggle or OS setting). */
function subscribe(cb: () => void) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', cb);
  window.addEventListener('rlc:theme', cb);
  return () => {
    mq.removeEventListener('change', cb);
    window.removeEventListener('rlc:theme', cb);
  };
}
export const useThemeVersion = () =>
  useSyncExternalStore(subscribe, () => `${document.documentElement.dataset.theme ?? ''}|${window.matchMedia('(prefers-color-scheme: dark)').matches}`);

const TOKENS = ['chart-surface', 'chart-grid', 'chart-axis', 'chart-ink', 'chart-ink-2', 'series-1', 'series-2', 'series-3', 'series-4', 'seq-1', 'seq-2', 'seq-3', 'seq-4', 'seq-5'] as const;
export type ChartColors = Record<(typeof TOKENS)[number], string>;

/** Resolved chart colours for the active theme (SVG attributes cannot read CSS variables reliably). */
export function useChartColors(): ChartColors {
  const version = useThemeVersion();
  const read = () => {
    const cs = getComputedStyle(document.documentElement);
    return Object.fromEntries(TOKENS.map((t) => [t, cs.getPropertyValue(`--${t}`).trim()])) as ChartColors;
  };
  const [colors, setColors] = useState(read);
  useEffect(() => setColors(read()), [version]);
  return colors;
}
