import { ArrowDown, ArrowUp } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** Value used for sorting; omit to make the column unsortable. */
  sort?: (row: T) => string | number | null;
  align?: 'left' | 'right';
  className?: string;
}

/** Sortable table with sticky header, numeric columns right-aligned in tabular figures, optional row click. */
export function DataTable<T>({ rows, columns, rowKey, onRowClick, empty, initialSort, dense, maxHeight }: {
  rows: T[]; columns: Column<T>[]; rowKey: (r: T) => string; onRowClick?: (r: T) => void; empty?: ReactNode;
  initialSort?: { key: string; dir: 'asc' | 'desc' }; dense?: boolean; maxHeight?: string;
}) {
  const [sort, setSort] = useState(initialSort ?? null);
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.key === sort.key);
    if (!col?.sort) return rows;
    const get = col.sort;
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * (sort!.dir === 'asc' ? 1 : -1);
    });
  }, [rows, columns, sort]);

  if (!rows.length && empty) return <>{empty}</>;
  return (
    <div className="overflow-auto" style={maxHeight ? { maxHeight } : undefined}>
      <table className="w-full border-separate border-spacing-0 text-sm">
        <thead className="sticky top-0 z-10">
          <tr>
            {columns.map((c) => {
              const active = sort?.key === c.key;
              return (
                <th
                  key={c.key}
                  scope="col"
                  aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className={cn('border-b border-line bg-surface-2/80 px-4 py-2 text-xs font-medium text-ink-3 backdrop-blur', c.align === 'right' ? 'text-right' : 'text-left', c.className)}
                >
                  {c.sort ? (
                    <button
                      className={cn('inline-flex cursor-pointer items-center gap-1 hover:text-ink', active && 'text-ink')}
                      onClick={() => setSort(active && sort!.dir === 'desc' ? { key: c.key, dir: 'asc' } : { key: c.key, dir: 'desc' })}
                    >
                      {c.header}
                      {active && (sort!.dir === 'asc' ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
                    </button>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr
              key={rowKey(r)}
              onClick={onRowClick ? () => onRowClick(r) : undefined}
              onKeyDown={onRowClick ? (e) => e.key === 'Enter' && onRowClick(r) : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              className={cn('group', onRowClick && 'cursor-pointer hover:bg-surface-2 focus:bg-surface-2 focus:outline-none')}
            >
              {columns.map((c) => (
                <td key={c.key} className={cn('border-b border-line px-4 text-ink-2', dense ? 'py-2' : 'py-3', c.align === 'right' && 'text-right tabular', c.className)}>
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
