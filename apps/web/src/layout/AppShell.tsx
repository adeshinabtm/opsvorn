import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronDown, CircleHelp, KeyRound, LogOut, Menu as MenuIcon, PanelLeftClose, PanelLeftOpen, Plus, Siren, UserRound, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api } from '../lib/api';
import { SESSION_KEY, useCan, useSession, useUser } from '../lib/auth';
import { useAlertCounts } from '../lib/hooks';
import { usePermissions } from '../pages/auth/api';
import { useInsightSummary } from '../pages/insights/api';
import { useLiveState, useLiveUpdates } from '../lib/live';
import type { AuthStatus } from '../lib/types';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LoadingState } from '../components/data';
import { Logo, Wordmark } from '../components/Logo';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { Menu, Popover, useFocusTrap } from '../components/overlay';
import { useBodyLock } from '../components/panel';
import { Avatar, ButtonLink, IconButton } from '../components/ui';
import { IncidentsNavBadge } from '../pages/incidents/NavBadge';
import { CommandPalette } from '../components/command/CommandPalette';
import { HelpMenu } from './Help';
import { NAV, navItemActive, type NavItem } from './nav';

const DEMO = import.meta.env.MODE === 'demo';
// Load the assistant after the shell renders.
const AssistantLauncher = lazy(() => import('../pages/assistant/Launcher').then((m) => ({ default: m.AssistantLauncher })));

export function useWorkspaceNav() {
  const permissions = usePermissions();
  const admin = useCan('admin');
  return useMemo(
    () => NAV.map((group) => ({
      ...group,
      items: group.items.filter((item) => (!item.role || admin) && (!item.permission || permissions.has(item.permission))),
    })).filter((group) => group.items.length > 0),
    [permissions, admin],
  );
}

/** A value kept in this browser. */
function useStored<T>(key: string, read: (saved: unknown) => T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return read(JSON.parse(localStorage.getItem(key) ?? 'null'));
    } catch {
      return read(null);
    }
  });
  const store = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* private mode */
    }
  };
  return [value, store] as const;
}

const foldedSections = (saved: unknown) => (Array.isArray(saved) ? saved.filter((t): t is string => typeof t === 'string') : NAV.filter((g) => !g.open).map((g) => g.title));

function AlertsBadge() {
  const { data } = useAlertCounts();
  if (!data?.open) return null;
  return (
    <span
      className={clsx(
        'tabular ml-auto rounded-full px-1.5 py-px text-[10px] font-semibold',
        data.triggered ? 'bg-rose-700 text-white' : 'bg-amber-500/20 text-amber-200',
      )}
      title={`${data.triggered} triggered, ${data.open - data.triggered} acknowledged`}
    >
      {data.open > 99 ? '99+' : data.open}
    </span>
  );
}

/** Open insights that matter (critical and high), from the shared insights summary. */
function InsightsBadge() {
  const { data } = useInsightSummary();
  const n = data ? data.bySeverity.critical + data.bySeverity.high : 0;
  if (!n) return null;
  return (
    <span
      className={clsx(
        'tabular ml-auto rounded-full px-1.5 py-px text-[10px] font-semibold',
        data?.bySeverity.critical ? 'bg-violet-500/25 text-violet-200' : 'bg-zinc-700/60 text-zinc-300',
      )}
      title={`${data?.bySeverity.critical ?? 0} critical, ${data?.bySeverity.high ?? 0} high open insights`}
    >
      {n > 99 ? '99+' : n}
    </span>
  );
}

function NavList({ items, onNavigate }: { items: NavItem[]; onNavigate?: () => void }) {
  return (
    <ul className="flex flex-col gap-px">
      {items.map((item) => (
        <li key={item.to}>
          <NavLink
            to={item.to}
            end={item.end}
            onClick={onNavigate}
            className={({ isActive }) =>
              clsx(
                'focus-ring group flex min-h-8 items-center gap-2.5 rounded-lg px-2 text-[13px] font-medium transition-colors',
                isActive ? 'bg-accent-400/15 text-accent-200' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100',
              )
            }
          >
            {({ isActive }) => (
              <>
                <item.icon className={clsx('size-4 shrink-0', isActive ? 'text-accent-300' : 'text-zinc-500 group-hover:text-zinc-300')} />
                <span>{item.label}</span>
                {item.badge === 'alerts' && <AlertsBadge />}
                {item.badge === 'insights' && <InsightsBadge />}
                {item.badge === 'incidents' && <IncidentsNavBadge />}
              </>
            )}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

function Sidebar({ onNavigate, onCollapse }: { onNavigate?: () => void; onCollapse?: () => void }) {
  const session = useSession();
  const groups = useWorkspaceNav();
  const orgName = session.data?.orgName;
  const { pathname } = useLocation();
  const [folded, setFolded] = useStored('opsvorn.nav.collapsed', foldedSections);
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-16 shrink-0 flex-col justify-center border-b border-zinc-800 px-4">
        <Link to="/" aria-label="Opsvorn overview" onClick={onNavigate} className="focus-ring w-fit rounded">
          <Wordmark className="h-auto w-32" />
        </Link>
        <div className="truncate pl-[34px] text-[11px] leading-tight text-zinc-500">{orgName || 'Observability & on-call'}</div>
      </div>
      <nav aria-label="Workspace" className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
        {groups.map(({ title, items }) => {
          const closed = folded.includes(title);
          // A folded section still shows the page you are on.
          const shown = closed ? items.filter((i) => navItemActive(i, pathname)) : items;
          return (
            <div key={title} className={shown.length ? 'mb-3' : 'mb-0.5'}>
              <button
                type="button"
                onClick={() => setFolded(closed ? folded.filter((t) => t !== title) : [...folded, title])}
                aria-expanded={!closed}
                className="focus-ring flex w-full cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-[11px] font-semibold tracking-[0.08em] text-zinc-500 uppercase transition-colors hover:text-zinc-300"
              >
                <span className="flex-1 text-left">{title}</span>
                <ChevronDown className={clsx('size-3 transition-transform', closed && '-rotate-90')} />
              </button>
              {shown.length > 0 && <NavList items={shown} onNavigate={onNavigate} />}
            </div>
          );
        })}
      </nav>
      <div className="flex items-center gap-3 border-t border-zinc-800/70 py-2 pr-2.5 pl-4 text-[11px] text-zinc-500">
        <span className="flex-1">Opsvorn {session.data?.version ? `v${session.data.version}` : ''}</span>
        <HelpMenu
          trigger={({ open, toggle }) => (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={open}
              onClick={toggle}
              className={clsx('focus-ring inline-flex cursor-pointer items-center gap-1 rounded py-1 hover:text-zinc-200', open && 'text-zinc-200')}
            >
              <CircleHelp className="size-3.5" /> Help
            </button>
          )}
        />
        {onCollapse && (
          <IconButton label="Collapse navigation" size="sm" onClick={onCollapse}>
            <PanelLeftClose />
          </IconButton>
        )}
      </div>
    </div>
  );
}

/** The narrow sidebar: one button per section, which opens its pages beside it. */
function Rail({ onExpand }: { onExpand: () => void }) {
  const groups = useWorkspaceNav();
  const { pathname } = useLocation();
  return (
    <div className="flex h-full flex-col items-center">
      <Link to="/" aria-label="Opsvorn overview" className="focus-ring flex h-16 shrink-0 items-center rounded">
        <Logo className="size-7" />
      </Link>
      <nav aria-label="Workspace" className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto border-t border-zinc-800 py-3">
        {groups.map(({ title, icon: Icon, items }) => (
          <Popover
            key={title}
            side="right"
            width="w-56"
            className="p-1.5"
            trigger={({ open, toggle }) => (
              <button
                type="button"
                aria-label={title}
                title={title}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={toggle}
                className={clsx(
                  'focus-ring relative flex size-9 cursor-pointer items-center justify-center rounded-lg transition-colors',
                  items.some((i) => navItemActive(i, pathname)) ? 'bg-accent-400/15 text-accent-300' : open ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100',
                )}
              >
                <Icon className="size-[18px]" />
                {items.some((i) => i.badge === 'alerts') && (
                  <span className="absolute -top-1 -right-1.5 flex">
                    <AlertsBadge />
                  </span>
                )}
              </button>
            )}
          >
            {(close) => (
              <>
                <div className="px-2 pt-1 pb-1.5 text-[11px] font-semibold tracking-[0.08em] text-zinc-500 uppercase">{title}</div>
                <NavList items={items} onNavigate={close} />
              </>
            )}
          </Popover>
        ))}
      </nav>
      <div className="flex w-full flex-col items-center gap-1 border-t border-zinc-800/70 py-2">
        <HelpMenu
          trigger={({ open, toggle }) => (
            <IconButton label="Help" aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>
              <CircleHelp />
            </IconButton>
          )}
        />
        <IconButton label="Expand navigation" onClick={onExpand}>
          <PanelLeftOpen />
        </IconButton>
      </div>
    </div>
  );
}

function LiveIndicator() {
  const state = useLiveState();
  const meta = {
    live: { label: 'Live', dot: 'bg-emerald-400', text: 'text-emerald-300', title: 'Receiving real-time updates' },
    connecting: { label: 'Connecting', dot: 'bg-slate-400', text: 'text-zinc-400', title: 'Connecting to the live stream' },
    reconnecting: { label: 'Reconnecting', dot: 'bg-amber-400', text: 'text-amber-300', title: 'Live stream interrupted, reconnecting' },
    offline: { label: 'Offline', dot: 'bg-rose-500', text: 'text-rose-300', title: 'Live stream unavailable; data refreshes periodically' },
  }[state];
  return (
    <div title={meta.title} className="hidden h-7 items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-medium lg:flex">
      <span className="relative flex size-2">
        {state === 'live' && <span className={clsx('absolute inset-0 animate-pulse-ring rounded-full', meta.dot)} />}
        <span className={clsx('relative size-2 rounded-full', meta.dot)} />
      </span>
      <span className={meta.text}>{meta.label}</span>
    </div>
  );
}

function UserMenu() {
  const user = useUser();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const logout = async () => {
    try {
      await api.logout();
    } catch {
      /* ignore */
    }
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
    qc.setQueryData<AuthStatus>(SESSION_KEY, (old) => (old ? { ...old, user: null } : old));
    navigate('/login', { replace: true });
  };
  return (
    <Menu
      width="w-60"
      trigger={({ toggle, open }) => (
        <button
          type="button"
          onClick={toggle}
          aria-label="User menu"
          className={clsx('focus-ring flex cursor-pointer items-center gap-2 rounded-full py-0.5 pr-2 pl-0.5 transition-colors hover:bg-zinc-800/70', open && 'bg-zinc-800/70')}
        >
          <Avatar name={user.name} size="sm" />
          <span className="hidden max-w-32 truncate text-xs font-medium text-zinc-300 md:block">{user.name}</span>
          <ChevronDown className="hidden size-3 text-zinc-500 md:block" />
        </button>
      )}
      header={
        <div className="mb-1 border-b border-zinc-800 px-2 pt-1.5 pb-2.5">
          <div className="truncate text-[13px] font-medium text-zinc-100">{user.name}</div>
          <div className="truncate text-xs text-zinc-500">{user.email}</div>
          <div className="mt-1.5 inline-flex rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-zinc-400 uppercase">{user.role}</div>
        </div>
      }
      items={[
        { label: 'Profile', icon: <UserRound />, href: '/profile' },
        { label: 'Contact methods', icon: <Siren />, href: '/profile?tab=notifications' },
        { label: 'API keys', icon: <KeyRound />, href: '/profile?tab=api-keys' },
        'divider',
        { label: 'Log out', icon: <LogOut />, onClick: logout },
      ]}
    />
  );
}

export function AppShell() {
  const qc = useQueryClient();
  useLiveUpdates(qc);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [compact, setCompact] = useStored('opsvorn.nav.compact', (saved) => saved === true);
  const mobileNav = useRef<HTMLElement>(null);
  const location = useLocation();
  const canCreate = useCan('responder');

  useBodyLock(mobileOpen);
  useFocusTrap(mobileOpen, mobileNav);
  useEffect(() => setMobileOpen(false), [location.pathname]);
  useEffect(() => {
    if (!mobileOpen) return;
    mobileNav.current?.focus();
    const desktop = window.matchMedia('(min-width: 64rem)');
    const close = () => setMobileOpen(false);
    desktop.addEventListener('change', close);
    return () => desktop.removeEventListener('change', close);
  }, [mobileOpen]);

  return (
    <div className="flex min-h-full">
      <a href="#main-content" className="focus-ring sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-zinc-900 focus:px-4 focus:py-2 focus:text-zinc-100">
        Skip to main content
      </a>
      <aside className={clsx('fixed inset-y-0 left-0 z-30 hidden border-r border-zinc-800 bg-zinc-900 lg:block', compact ? 'w-14' : 'w-60')}>
        {compact ? <Rail onExpand={() => setCompact(false)} /> : <Sidebar onCollapse={() => setCompact(true)} />}
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={() => setMobileOpen(false)} />
          <aside
            ref={mobileNav}
            role="dialog"
            aria-modal="true"
            aria-label="Workspace navigation"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.defaultPrevented) {
                e.preventDefault();
                setMobileOpen(false);
              }
            }}
            className="relative h-full w-64 max-w-full animate-slide-in-right border-r border-zinc-800 bg-zinc-900 shadow-2xl outline-none"
          >
            <button
              type="button"
              aria-label="Close navigation"
              onClick={() => setMobileOpen(false)}
              className="focus-ring absolute top-4 right-3 cursor-pointer rounded p-2 text-zinc-500 hover:text-zinc-200"
            >
              <X className="size-4" />
            </button>
            <Sidebar onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}
      <div className={clsx('flex min-w-0 flex-1 flex-col', compact ? 'lg:pl-14' : 'lg:pl-60')}>
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-0.5 border-b border-zinc-800 bg-zinc-900/95 px-2 backdrop-blur-md min-[390px]:gap-2 sm:h-16 sm:gap-3 sm:px-6">
          <button
            type="button"
            aria-label="Open navigation"
            aria-expanded={mobileOpen}
            aria-haspopup="dialog"
            onClick={() => setMobileOpen(true)}
            className="focus-ring -ml-1 cursor-pointer rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 lg:hidden"
          >
            <MenuIcon className="size-5" />
          </button>
          <Link to="/" aria-label="Opsvorn overview" className="focus-ring shrink-0 rounded lg:hidden">
            <Logo className="size-7 min-[460px]:hidden" />
            <Wordmark className="hidden h-auto w-24 min-[460px]:block" />
          </Link>
          <CommandPalette />
          <div className="flex-1" />
          {DEMO && (
            <a href="/install" className="focus-ring shrink-0 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 max-sm:px-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20">
              <span className="sm:hidden">Demo</span>
              <span className="max-sm:hidden">Sample data · Install Opsvorn</span>
            </a>
          )}
          <LiveIndicator />
          <ErrorBoundary fallback={null}>
            <Suspense fallback={null}>
              <AssistantLauncher />
            </Suspense>
          </ErrorBoundary>
          <ThemeSwitcher compact />
          {canCreate && (
            <ButtonLink to="/monitors/new" aria-label="Create monitor" variant="primary" size="md" icon={<Plus className="size-4" />} className={DEMO ? 'max-sm:hidden' : 'max-sm:size-9 max-sm:px-0'}>
              <span className="hidden sm:inline">Create monitor</span>
            </ButtonLink>
          )}
          <UserMenu />
        </header>
        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-[1440px] flex-1 scroll-mt-16 px-4 py-6 outline-none sm:px-6 lg:px-8">
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<LoadingState />}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
