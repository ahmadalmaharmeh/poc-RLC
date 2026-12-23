import { Table2, BarChart3 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { cn } from '@/lib/cn';
import { useChartColors } from '@/lib/theme';
import { fmtInt } from '@/lib/format';

/*
 * Chart conventions (dataviz method): one axis, thin marks (bars <= 24px, 4px rounded data-end, square at the baseline;
 * 2px lines), hairline solid grid, text in text inks (never series colours), legend for >= 2 series,
 * hover tooltip on every chart, and a table view so no value is gated behind hover.
 */

export interface Series {
  key: string;
  label: string;
  /** Categorical slot, assigned in fixed order by the caller: 1 = blue, 2 = orange, 3 = aqua. */
  slot: 1 | 2 | 3 | 4;
}

/** Card with a chart/table toggle. `table` is the accessible, hover-free view of the same numbers. */
export function ChartCard({ title, subtitle, legend, table, children, className, actions }: {
  title: string; subtitle?: ReactNode; legend?: Series[]; table: ReactNode; children: ReactNode; className?: string; actions?: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section className={cn('rounded-xl border border-line bg-surface shadow-card', className)} aria-label={title}>
      <header className="flex items-start justify-between gap-3 px-5 pt-4">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold">{title}</h3>
          {subtitle && <p className="mt-0.5 text-[13px] text-ink-3">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-1">
          {actions}
          <button
            onClick={() => setAsTable((v) => !v)}
            className="cursor-pointer rounded-md p-1.5 text-ink-3 hover:bg-surface-2 hover:text-ink"
            aria-label={asTable ? 'Show chart' : 'Show as table'}
            title={asTable ? 'Show chart' : 'Show as table'}
          >
            {asTable ? <BarChart3 className="size-4" /> : <Table2 className="size-4" />}
          </button>
        </div>
      </header>
      {legend && legend.length > 1 && !asTable && <Legend series={legend} />}
      <div className="px-5 pt-3 pb-4">{asTable ? table : children}</div>
    </section>
  );
}

export function Legend({ series }: { series: Series[] }) {
  const c = useChartColors();
  return (
    <ul className="flex flex-wrap gap-4 px-5 pt-2 text-xs text-ink-2">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span className="inline-block size-2.5 rounded-[3px]" style={{ background: c[`series-${s.slot}`] }} />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

/** Tooltip: values lead (strong), series names follow; keyed with a short line in the series colour. */
interface TooltipContentProps {
  active?: boolean;
  payload?: { dataKey?: unknown; value?: unknown }[];
  label?: unknown;
  series: Series[];
  fmtLabel?: (l: string) => string;
}
function ChartTooltip({ active, payload, label, fmtLabel, series }: TooltipContentProps) {
  const c = useChartColors();
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-pop">
      <p className="mb-1 text-ink-3">{fmtLabel ? fmtLabel(String(label)) : String(label)}</p>
      {series.map((s) => {
        const p = payload.find((x) => x.dataKey === s.key);
        if (!p) return null;
        return (
          <p key={s.key} className="flex items-center gap-2">
            <span className="inline-block h-0.5 w-3 rounded" style={{ background: c[`series-${s.slot}`] }} />
            <span className="font-semibold text-ink tabular">{fmtInt(Number(p.value))}</span>
            <span className="text-ink-3">{s.label}</span>
          </p>
        );
      })}
    </div>
  );
}

const axisProps = (c: ReturnType<typeof useChartColors>) => ({
  tick: { fill: c['chart-ink-2'], fontSize: 11 },
  tickLine: false,
  axisLine: { stroke: c['chart-axis'] },
});

/** Vertical columns, 1–2 series side by side. */
export function ColumnChart<T extends Record<string, unknown>>({ data, x, series, height = 220, xFormatter, tooltipLabel }: {
  data: T[]; x: string; series: Series[]; height?: number; xFormatter?: (v: string) => string; tooltipLabel?: (v: string) => string;
}) {
  const c = useChartColors();
  return (
    <div style={{ height }} className="tabular">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: -12 }} barGap={2} barCategoryGap="22%">
          <CartesianGrid vertical={false} stroke={c['chart-grid']} strokeWidth={1} />
          <XAxis dataKey={x} {...axisProps(c)} tickFormatter={xFormatter} interval="preserveStartEnd" minTickGap={8} />
          <YAxis {...axisProps(c)} axisLine={false} allowDecimals={false} width={44} tickFormatter={(v) => fmtInt(Number(v))} />
          <Tooltip cursor={{ fill: c['chart-grid'], opacity: 0.5 }} content={<ChartTooltip series={series} fmtLabel={tooltipLabel ?? xFormatter} />} />
          {series.map((s) => (
            <Bar key={s.key} dataKey={s.key} name={s.label} fill={c[`series-${s.slot}`]} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Lines over time with a crosshair tooltip listing every series at that x. */
export function TrendChart<T extends Record<string, unknown>>({ data, x, series, height = 240, xFormatter }: {
  data: T[]; x: string; series: Series[]; height?: number; xFormatter?: (v: string) => string;
}) {
  const c = useChartColors();
  return (
    <div style={{ height }} className="tabular">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -12 }}>
          <CartesianGrid vertical={false} stroke={c['chart-grid']} strokeWidth={1} />
          <XAxis dataKey={x} {...axisProps(c)} tickFormatter={xFormatter} minTickGap={24} />
          <YAxis {...axisProps(c)} axisLine={false} allowDecimals={false} width={44} tickFormatter={(v) => fmtInt(Number(v))} />
          <Tooltip cursor={{ stroke: c['chart-axis'], strokeWidth: 1 }} content={<ChartTooltip series={series} fmtLabel={xFormatter} />} />
          {series.map((s) => (
            <Line
              key={s.key} type="monotone" dataKey={s.key} name={s.label} stroke={c[`series-${s.slot}`]} strokeWidth={2}
              dot={data.length <= 14 ? { r: 4, strokeWidth: 2, stroke: c['chart-surface'], fill: c[`series-${s.slot}`] } : false}
              activeDot={{ r: 5, strokeWidth: 2, stroke: c['chart-surface'] }} isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Horizontal bars in plain HTML (single series): labels never clip, value at the bar tip, sorted by the caller.
 * Each row is a hover/focus target with its own title.
 */
export function BarList({ items, total, formatValue = fmtInt, emptyLabel = 'No data yet', max: fixedMax }: {
  items: { key: string; label: ReactNode; value: number; hint?: string; secondary?: ReactNode }[]; total?: number; formatValue?: (n: number) => string; emptyLabel?: string;
  /** Scale end (e.g. 100 for percentages); default = the largest value. */
  max?: number;
}) {
  const c = useChartColors();
  const max = fixedMax ?? Math.max(1, ...items.map((i) => i.value));
  if (!items.length) return <p className="py-6 text-center text-[13px] text-ink-3">{emptyLabel}</p>;
  return (
    <ul className="space-y-2.5">
      {items.map((i) => (
        <li key={i.key} className="group" title={i.hint} tabIndex={0}>
          <div className="mb-1 flex items-baseline justify-between gap-3 text-[13px]">
            <span className="truncate text-ink-2 group-hover:text-ink">{i.label}</span>
            <span className="shrink-0 tabular">
              <span className="font-semibold text-ink">{formatValue(i.value)}</span>
              {total ? <span className="ml-1.5 text-ink-3">{Math.round((i.value / total) * 100)}%</span> : null}
              {i.secondary}
            </span>
          </div>
          <div className="h-2 rounded-full" style={{ background: c['chart-grid'] }}>
            <div className="h-2 rounded-full transition-[width] group-hover:brightness-110" style={{ width: `${Math.max(i.value > 0 ? 1.5 : 0, (i.value / max) * 100)}%`, background: c['series-1'] }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Funnel: distinct leads per stage on an ordinal blue ramp, with step conversion from the previous stage. */
export function Funnel({ stages }: { stages: { stage: string; count: number }[] }) {
  const c = useChartColors();
  const top = Math.max(1, stages[0]?.count ?? 1);
  const ramp = [c['seq-5'], c['seq-4'], c['seq-4'], c['seq-3'], c['seq-3'], c['seq-2'], c['seq-2'], c['seq-1']];
  return (
    <ol className="space-y-2">
      {stages.map((s, i) => {
        const prev = i > 0 ? stages[i - 1]!.count : null;
        const step = prev ? Math.round((s.count / prev) * 100) : null;
        return (
          <li key={s.stage} className="grid grid-cols-[140px_1fr_96px] items-center gap-3 text-[13px]" tabIndex={0} title={`${s.stage}: ${s.count}`}>
            <span className="truncate text-ink-2">{s.stage}</span>
            <div className="h-7 rounded-md" style={{ background: c['chart-grid'] }}>
              <div className="flex h-7 items-center rounded-md px-2 transition-[width]" style={{ width: `${Math.max(s.count > 0 ? 2 : 0, (s.count / top) * 100)}%`, background: ramp[i] ?? c['seq-1'] }} />
            </div>
            <span className="text-right tabular">
              <span className="font-semibold text-ink">{fmtInt(s.count)}</span>
              {step !== null && <span className="ml-1.5 text-ink-3">{step}%</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Plain table used by every chart's table view. */
export function MiniTable({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="max-h-80 overflow-auto rounded-lg border border-line">
      <table className="w-full text-[13px]">
        <thead className="sticky top-0 bg-surface-2">
          <tr>{head.map((h, i) => <th key={h} className={cn('px-3 py-2 font-medium text-ink-3', i ? 'text-right' : 'text-left')}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri} className="border-t border-line">
              {r.map((v, i) => <td key={i} className={cn('px-3 py-1.5', i ? 'text-right tabular' : 'text-ink-2')}>{v}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** KPI tile: label, value (proportional figures), optional context line. */
export function StatTile({ label, value, context, icon, emphasis }: { label: string; value: ReactNode; context?: ReactNode; icon?: ReactNode; emphasis?: boolean }) {
  return (
    <div className={cn('rounded-xl border border-line bg-surface p-4 shadow-card', emphasis && 'ring-1 ring-accent/30')}>
      <div className="flex items-center justify-between text-[13px] text-ink-3">
        <span>{label}</span>
        {icon && <span className="text-ink-3">{icon}</span>}
      </div>
      <div className="mt-1.5 text-[26px] leading-tight font-semibold tracking-tight text-ink">{value}</div>
      {context && <div className="mt-1 text-xs text-ink-3">{context}</div>}
    </div>
  );
}
