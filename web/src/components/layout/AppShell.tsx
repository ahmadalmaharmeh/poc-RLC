import { Bot, LogOut, Megaphone, Menu, Monitor, Moon, PhoneCall, Sun, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { useSystemInfo } from '@/api/queries';
import { cn } from '@/lib/cn';
import { getThemePref, setThemePref, type ThemePref } from '@/lib/theme';
import { Badge } from '../ui/primitives';

const NAV = [
  { to: '/campaigns', label: 'Campaigns', icon: Megaphone },
  { to: '/agents', label: 'Agent profiles', icon: Bot },
];

export function AppShell({ onSignOut }: { onSignOut: () => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();
  // Close the mobile menu on navigation and on Escape.
  useEffect(() => setMenuOpen(false), [location.pathname]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);
  return (
    <div className="flex h-full flex-col lg:flex-row">
      {/* Desktop sidebar */}
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-surface lg:flex">
        <SidebarContent onSignOut={onSignOut} />
      </aside>

      {/* Mobile top bar + slide-over menu */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-line bg-surface px-4 lg:hidden">
        <Brand />
        <button onClick={() => setMenuOpen(true)} aria-label="Open menu" className="cursor-pointer rounded-lg p-2 text-ink-2 hover:bg-surface-2">
          <Menu className="size-5" />
        </button>
      </header>
      {menuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMenuOpen(false)} />
          <aside className="animate-in absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-surface shadow-pop">
            <button onClick={() => setMenuOpen(false)} aria-label="Close menu" className="absolute top-4 right-3 cursor-pointer rounded-lg p-1.5 text-ink-3 hover:bg-surface-2">
              <X className="size-4" />
            </button>
            <SidebarContent onSignOut={onSignOut} />
          </aside>
        </div>
      )}

      <main className="min-w-0 flex-1">
        <Outlet />
      </main>
    </div>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="flex size-8 items-center justify-center rounded-lg bg-accent text-white">
        SB
      </div>
      <div className="leading-tight">
        <p className="text-[15px] font-semibold">SeveralBrands</p>
        <p className="text-xs text-ink-3">AI lead calling</p>
      </div>
    </div>
  );
}

function SidebarContent({ onSignOut }: { onSignOut: () => void }) {
  const sys = useSystemInfo();
  return (
    <>
      <div className="px-5 py-5"><Brand /></div>
      <nav className="flex-1 space-y-0.5 px-3">
        {NAV.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            className={({ isActive }) =>
              cn('flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition', isActive ? 'bg-accent-soft text-accent-soft-ink' : 'text-ink-2 hover:bg-surface-2 hover:text-ink')
            }
          >
            <Icon className="size-4" />
            {label}
          </NavLink>
        ))}
      </nav>
      <div className="space-y-3 border-t border-line p-4">
        {sys.data && (
          <div className="space-y-1.5 text-xs text-ink-3">
            <div className="flex items-center justify-between">
              <span>Telephony</span>
              {sys.data.telephonyMode === 'twilio' ? <Badge tone="warn" dot>Live calls</Badge> : <Badge tone="neutral" dot>Simulated</Badge>}
            </div>
            <div className="flex items-center justify-between">
              <span>Engine</span>
              <span className="text-ink-2 capitalize">{sys.data.orchestrator.engine}</span>
            </div>
          </div>
        )}
        <div className="flex items-center justify-between">
          <ThemeToggle />
          <button onClick={onSignOut} className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-ink-3 hover:bg-surface-2 hover:text-ink">
            <LogOut className="size-3.5" /> Sign out
          </button>
        </div>
      </div>
    </>
  );
}

function ThemeToggle() {
  const [pref, setPref] = useState<ThemePref>(getThemePref);
  const opts: { v: ThemePref; icon: typeof Sun; label: string }[] = [
    { v: 'light', icon: Sun, label: 'Light' },
    { v: 'system', icon: Monitor, label: 'System' },
    { v: 'dark', icon: Moon, label: 'Dark' },
  ];
  return (
    <div className="flex rounded-lg border border-line p-0.5" role="radiogroup" aria-label="Theme">
      {opts.map(({ v, icon: Icon, label }) => (
        <button
          key={v}
          role="radio"
          aria-checked={pref === v}
          title={label}
          onClick={() => {
            setThemePref(v);
            setPref(v);
          }}
          className={cn('cursor-pointer rounded-md p-1', pref === v ? 'bg-surface-2 text-ink' : 'text-ink-3 hover:text-ink')}
        >
          <Icon className="size-3.5" />
        </button>
      ))}
    </div>
  );
}

export function PageHeader({ title, description, actions, breadcrumb, meta }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; breadcrumb?: ReactNode; meta?: ReactNode }) {
  return (
    <div className="border-b border-line bg-surface">
      <div className="mx-auto max-w-7xl px-4 pt-5 pb-4 sm:px-8 sm:pt-6 sm:pb-5">
        {breadcrumb && <div className="mb-2 text-[13px] text-ink-3">{breadcrumb}</div>}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-xl font-semibold tracking-tight sm:text-[22px]">{title}</h1>
              {meta}
            </div>
            {description && <p className="mt-1 max-w-3xl text-sm text-ink-3">{description}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      </div>
    </div>
  );
}

export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mx-auto max-w-7xl px-4 py-5 sm:px-8 sm:py-6', className)}>{children}</div>;
}
