import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  Activity,
  ArrowRightLeft,
  BadgeCheck,
  BellRing,
  Blocks,
  Bomb,
  BookOpen,
  Bot,
  Boxes,
  Braces,
  Briefcase,
  Bug,
  Cable,
  CalendarClock,
  ChartLine,
  ChartPie,
  ChevronDown,
  CircleDollarSign,
  Combine,
  Cpu,
  Database,
  DatabaseZap,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  Flame,
  Gauge,
  GitBranch,
  Globe,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  LogOut,
  Logs,
  MapPin,
  Megaphone,
  Menu as MenuIcon,
  MessageSquareText,
  MessagesSquare,
  Microchip,
  Milestone,
  MonitorSmartphone,
  Network,
  NotebookPen,
  OctagonAlert,
  PlaneLanding,
  Plug,
  PlugZap,
  Plus,
  Puzzle,
  Radar,
  RadioTower,
  Rocket,
  Route,
  Satellite,
  Scale,
  ScanEye,
  ScanSearch,
  ScrollText,
  Server,
  ServerCog,
  Settings,
  Share2,
  Sheet,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldEllipsis,
  ShieldHalf,
  Sigma,
  Siren,
  Smartphone,
  Sparkles,
  Split,
  SquareFunction,
  Syringe,
  TabletSmartphone,
  Target,
  TrendingDown,
  UserRound,
  Users,
  Wand2,
  Waypoints,
  Workflow,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api } from '../lib/api';
import { SESSION_KEY, useCan, useSession, useUser } from '../lib/auth';
import { useAlertCounts } from '../lib/hooks';
import { usePermissions } from '../pages/auth/api';
import { useInsightSummary } from '../pages/insights/api';
import { useLiveState, useLiveUpdates } from '../lib/live';
import type { AuthStatus, Role } from '../lib/types';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LoadingState } from '../components/data';
import { Logo, Wordmark } from '../components/Logo';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { Menu, useBodyLock, useFocusTrap } from '../components/overlay';
import { Avatar, ButtonLink } from '../components/ui';
import { IncidentsNavBadge } from '../pages/incidents/NavBadge';
import { CommandPalette } from '../components/command/CommandPalette';

// Load the assistant after the shell renders.
const AssistantLauncher = lazy(() => import('../pages/assistant/Launcher').then((m) => ({ default: m.AssistantLauncher })));

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  role?: Role;
  permission?: string;
  badge?: 'alerts' | 'insights' | 'incidents';
  planned?: boolean;
}

export const NAV: Array<{ title: string; items: NavItem[] }> = [
  {
    title: 'Monitor',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
      { to: '/monitors', label: 'Monitors', icon: Activity, permission: 'monitors.read' },
      { to: '/synthetics', label: 'Synthetics', icon: ScanEye, permission: 'monitors.read' },
      { to: '/mobile-tests', label: 'Mobile app tests', icon: TabletSmartphone, planned: true },
      { to: '/certificates', label: 'Certificates', icon: ShieldCheck, permission: 'monitors.read' },
      { to: '/slos', label: 'SLOs', icon: Target, permission: 'monitors.read' },
      { to: '/status-pages', label: 'Status pages', icon: RadioTower, permission: 'oncall.read' },
      { to: '/maintenance', label: 'Maintenance', icon: Wrench, permission: 'monitors.read' },
    ],
  },
  {
    title: 'Respond',
    items: [
      { to: '/alerts', label: 'Alerts', icon: Siren, badge: 'alerts', permission: 'alerts.read' },
      { to: '/correlations', label: 'Correlations', icon: Combine, planned: true },
      { to: '/incidents', label: 'Incidents', icon: Megaphone, badge: 'incidents', permission: 'incidents.read' },
      { to: '/cases', label: 'Cases', icon: Briefcase, permission: 'incidents.read' },
      { to: '/on-call', label: 'My on-call', icon: BellRing },
      { to: '/schedules', label: 'On-call schedules', icon: CalendarClock },
      { to: '/escalation-policies', label: 'Escalation policies', icon: Route },
      { to: '/services', label: 'Services', icon: Server },
      { to: '/routing', label: 'Routing rules', icon: Split },
      { to: '/autofix', label: 'Autofix', icon: Wand2 },
    ],
  },
  {
    title: 'Observe',
    items: [
      { to: '/dashboards', label: 'Dashboards', icon: LayoutGrid },
      { to: '/notebooks', label: 'Notebooks', icon: NotebookPen },
      { to: '/dashboard-sharing', label: 'Sharing & reports', icon: Share2 },
      { to: '/explorer', label: 'Data explorer', icon: Sheet },
      { to: '/metrics', label: 'Metrics', icon: ChartLine },
      { to: '/generated-metrics', label: 'Generated metrics', icon: Sigma },
      { to: '/prometheus', label: 'Prometheus intake', icon: SquareFunction },
      { to: '/logs', label: 'Logs', icon: Logs },
      { to: '/apm', label: 'APM', icon: Waypoints },
      { to: '/errors', label: 'Error tracking', icon: OctagonAlert },
      { to: '/profiling', label: 'Profiler', icon: Flame },
      { to: '/debugger', label: 'Live debugger', icon: Bug, planned: true },
      { to: '/catalog', label: 'Service catalog', icon: Boxes },
      { to: '/api-catalog', label: 'API inventory', icon: Braces },
      { to: '/infrastructure', label: 'Infrastructure', icon: ServerCog },
      { to: '/serverless', label: 'AWS Lambda', icon: Zap },
      { to: '/agent', label: 'Opsvorn Agent', icon: Cpu },
      { to: '/cloud-map', label: 'Cloud map', icon: Globe },
      { to: '/gpu', label: 'GPU monitoring', icon: Microchip },
      { to: '/databases', label: 'Databases', icon: Database },
      { to: '/network', label: 'Network', icon: Network },
      { to: '/data-streams', label: 'Data streams', icon: ArrowRightLeft },
      { to: '/data-observability', label: 'Data observability', icon: DatabaseZap },
      { to: '/rum', label: 'RUM', icon: MonitorSmartphone },
      { to: '/mobile', label: 'Mobile RUM', icon: Smartphone },
      { to: '/product-analytics', label: 'Product analytics', icon: ChartPie },
      { to: '/llm', label: 'LLM Observability', icon: Sparkles },
      { to: '/insights', label: 'Insights', icon: Radar, badge: 'insights', permission: 'telemetry.read' },
      { to: '/events', label: 'Events', icon: Milestone },
      { to: '/cost', label: 'Cloud cost', icon: CircleDollarSign },
      { to: '/optimization', label: 'Optimization', icon: TrendingDown },
    ],
  },
  {
    title: 'Test & release',
    items: [
      { to: '/load-tests', label: 'Load tests', icon: Gauge },
      { to: '/ci', label: 'CI Visibility', icon: GitBranch },
      { to: '/delivery', label: 'Delivery', icon: Rocket },
      { to: '/feature-flags', label: 'Feature flags', icon: Flag },
      { to: '/chaos', label: 'Chaos experiments', icon: Bomb },
      { to: '/quality', label: 'Quality gates', icon: BadgeCheck, planned: true },
    ],
  },
  {
    title: 'Security',
    items: [
      { to: '/security', label: 'Security signals', icon: ShieldAlert },
      { to: '/app-security', label: 'App & API security', icon: ShieldHalf },
      { to: '/sensitive-data', label: 'Sensitive data', icon: EyeOff },
      { to: '/cloud-security', label: 'Cloud security', icon: ShieldEllipsis },
      { to: '/workload-security', label: 'Workload protection', icon: ShieldBan, planned: true },
      { to: '/code-security', label: 'Code security', icon: ScanSearch },
    ],
  },
  {
    title: 'Automate',
    items: [
      { to: '/workflows', label: 'Workflows', icon: Workflow },
      { to: '/app-builder', label: 'App builder', icon: Blocks, permission: 'apps.run' },
      { to: '/rpa', label: 'RPA bots', icon: Bot, permission: 'monitors.read' },
      { to: '/assistant', label: 'Assistant', icon: MessageSquareText },
    ],
  },
  {
    title: 'Configure',
    items: [
      { to: '/data-sources', label: 'Data sources', icon: Cable },
      { to: '/instrumentation', label: 'Instrumentation', icon: Syringe },
      { to: '/fleet', label: 'Fleet automation', icon: Satellite },
      { to: '/pipelines', label: 'Data pipelines', icon: Filter },
      { to: '/usage', label: 'Usage & metering', icon: Scale },
      { to: '/integrations', label: 'Integrations', icon: Puzzle },
      { to: '/plugins', label: 'Plugins', icon: PlugZap },
      { to: '/channels', label: 'Notification channels', icon: Plug },
      { to: '/chatops', label: 'Slack & Teams', icon: MessagesSquare },
      { to: '/config-as-code', label: 'Config as code', icon: FileCode },
      { to: '/datadog-migration', label: 'Migrate from Datadog', icon: PlaneLanding },
      { to: '/locations', label: 'Locations', icon: MapPin },
      { to: '/users', label: 'Team', icon: Users },
      { to: '/settings', label: 'Settings', icon: Settings, role: 'admin' },
      { to: '/admin', label: 'System', icon: HardDrive, role: 'admin' },
      { to: '/audit', label: 'Audit log', icon: ScrollText, role: 'admin' },
    ],
  },
];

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

const NAV_COLLAPSED_KEY = 'vigil.nav.collapsed';

/** Section titles the user folded away; persisted per browser. */
function useCollapsedSections() {
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(NAV_COLLAPSED_KEY) ?? '[]');
      return Array.isArray(saved) ? saved.filter((t): t is string => typeof t === 'string') : [];
    } catch {
      return [];
    }
  });
  const toggle = (title: string) =>
    setCollapsed((prev) => {
      const next = prev.includes(title) ? prev.filter((t) => t !== title) : [...prev, title];
      try {
        localStorage.setItem(NAV_COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        /* private mode */
      }
      return next;
    });
  return [collapsed, toggle] as const;
}

function navItemActive(item: NavItem, pathname: string): boolean {
  return item.end ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`);
}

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

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const session = useSession();
  const groups = useWorkspaceNav();
  const orgName = session.data?.orgName;
  const { pathname } = useLocation();
  const [collapsed, toggleSection] = useCollapsedSections();
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-16 shrink-0 flex-col justify-center border-b border-zinc-800 px-4">
        <Link to="/" aria-label="Opsvorn overview" onClick={onNavigate} className="focus-ring w-fit rounded">
          <Wordmark className="h-auto w-32" />
        </Link>
        <div className="truncate pl-[34px] text-[11px] leading-tight text-zinc-500">{orgName || 'Observability & on-call'}</div>
      </div>
      <nav aria-label="Workspace" className="min-h-0 flex-1 overflow-y-auto px-2.5 py-4">
        {groups.map((group) => {
          const folded = collapsed.includes(group.title);
          return (
            <div key={group.title} className="mb-4">
              <button
                type="button"
                onClick={() => toggleSection(group.title)}
                aria-expanded={!folded}
                className="focus-ring mb-1 flex w-full cursor-pointer items-center gap-1 rounded px-2 py-1 text-[11px] font-semibold tracking-[0.08em] text-zinc-600 uppercase transition-colors hover:text-zinc-300"
              >
                <span className="flex-1 text-left">{group.title}</span>
                <ChevronDown className={clsx('size-3 transition-transform', folded && '-rotate-90')} />
              </button>
              <ul className="flex flex-col gap-px">
                {group.items
                  // A folded section still shows the page you are on.
                  .filter((i) => !folded || navItemActive(i, pathname))
                  .map((item) => (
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
                            {item.planned && <span className="ml-auto shrink-0 rounded bg-zinc-800 px-1.5 text-[10px] text-zinc-400">Planned</span>}
                            {item.badge === 'alerts' && <AlertsBadge />}
                            {item.badge === 'insights' && <InsightsBadge />}
                            {item.badge === 'incidents' && <IncidentsNavBadge />}
                          </>
                        )}
                      </NavLink>
                    </li>
                  ))}
              </ul>
            </div>
          );
        })}
      </nav>
      <div className="border-t border-zinc-800/70 px-4 py-3 text-[11px] text-zinc-600">
        <div className="flex items-center justify-between">
          <span>Opsvorn {session.data?.version ? `v${session.data.version}` : ''}</span>
          <a href="/api/v1/health" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-zinc-300">
            <BookOpen className="size-3" /> Health
          </a>
        </div>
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
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 border-r border-zinc-800 bg-zinc-900 lg:block">
        <Sidebar />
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
      <div className="flex min-w-0 flex-1 flex-col lg:pl-60">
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
          <LiveIndicator />
          <ErrorBoundary fallback={null}>
            <Suspense fallback={null}>
              <AssistantLauncher />
            </Suspense>
          </ErrorBoundary>
          <ThemeSwitcher compact />
          {canCreate && (
            <ButtonLink to="/monitors/new" aria-label="Create monitor" variant="primary" size="md" icon={<Plus className="size-4" />} className="max-sm:size-9 max-sm:px-0">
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
