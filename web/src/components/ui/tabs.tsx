import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export function Tabs<T extends string>({ value, onChange, tabs, className }: {
  value: T; onChange: (v: T) => void; tabs: { value: T; label: ReactNode; count?: number | null }[]; className?: string;
}) {
  return (
    <div role="tablist" className={cn('flex gap-1 border-b border-line', className)}>
      {tabs.map((t) => (
        <button
          key={t.value}
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={cn(
            '-mb-px flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition',
            value === t.value ? 'border-accent text-ink' : 'border-transparent text-ink-3 hover:text-ink',
          )}
        >
          {t.label}
          {t.count != null && <span className="rounded-full bg-surface-2 px-1.5 text-[11px] text-ink-3 tabular">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}
