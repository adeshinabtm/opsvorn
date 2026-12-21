// The palette's built-in commands and the app-wide keyboard shortcuts. Mounted once by the palette
// host; other teams add their own with `registerCommand` / `useRegisterCommands` / `useShortcut`.
import { useQueryClient } from '@tanstack/react-query';
import {
  BellOff,
  BookOpen,
  BookmarkPlus,
  Cable,
  Clock,
  Command as CommandIcon,
  Copy,
  DatabaseZap,
  History,
  KeyRound,
  Keyboard,
  ListChecks,
  LogOut,
  Megaphone,
  Plus,
  RadioTower,
  Route,
  Search,
  Siren,
  Sparkles,
  Star,
  StarOff,
  SunMoon,
  Trash2,
  User,
  UserPlus,
  ChartColumn,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useWorkspaceNav } from '../../layout/AppShell';
import { api, errorMessage } from '../../lib/api';
import { SESSION_KEY, useUser } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';
import type { AuthStatus, Role } from '../../lib/types';
import { relativeRangeLabel, TIME_PRESETS } from '../timerange';
import { PERSONAL_KEY, resolveHref, searchApi, useFavoriteFor, useToggleFavorite } from './api';
import { describePage } from './recents';
import { openPalette, registerCommand, roleAllows, togglePalette, type Command, type CommandRunContext, type CommandScope } from './registry';
import { openShortcutsSheet } from './ShortcutsSheet';
import { registerShortcut } from './shortcuts';
import { toggleTheme, useTheme } from './theme';

/** `g` then a key: the sidebar pages worth a two-key jump. */
export const GO_KEYS: Record<string, string> = {
  '/': 'g h',
  '/monitors': 'g m',
  '/synthetics': 'g y',
  '/incidents': 'g i',
  '/alerts': 'g t',
  '/logs': 'g l',
  '/apm': 'g a',
  '/metrics': 'g x',
  '/dashboards': 'g d',
  '/notebooks': 'g n',
  '/on-call': 'g o',
  '/schedules': 'g c',
  '/escalation-policies': 'g p',
  '/services': 'g s',
  '/errors': 'g e',
  '/search?tab=favorites': 'g f',
  '/search?tab=recents': 'g r',
};

/** Pages whose data follows the `?t=` time range (the "Change time range" command shows there). */
const TIME_PAGES = /^\/(?:logs|apm|metrics|insights|llm|rum|events|errors|explorer|dashboards\/[^/]+|infrastructure\/hosts\/|monitors\/[^/]+$|services\/[^/]+$)/;
const hasTimeRange = (s: CommandScope) => TIME_PAGES.test(s.pathname) || /[?&](?:t|from)=/.test(s.search);

/** List pages whose URL (filters, query) can be saved as a named view: one or two path segments. */
export function viewPageKey(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 0 || parts.length > 2 || parts[0] === 'search' || parts[1] === 'new') return null;
  const key = parts[0]!.toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(key) ? key : null;
}

/** The query parameters of a URL as a plain object (the saved view's filters). */
export function filtersOf(search: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(search)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

function timeRangePage(ctx: CommandRunContext) {
  return {
    id: 'time-range',
    title: 'Change time range',
    placeholder: 'Pick a time range…',
    commands: TIME_PRESETS.map((p) => ({
      id: `time:${p}`,
      title: relativeRangeLabel(p),
      subtitle: p,
      keywords: [p],
      icon: Clock,
      run: (c: CommandRunContext) => c.navigate(resolveHref(`?t=${p}`, ctx), { replace: true }),
    })),
  };
}

async function acknowledgeMine(ctx: CommandRunContext, onDone: () => void) {
  let triggered;
  try {
    const mine = await searchApi.myAlerts();
    triggered = mine.alerts.filter((a) => mine.triggered.includes(a.id));
  } catch (err) {
    toast.error(errorMessage(err));
    ctx.close();
    return;
  }
  if (!triggered.length) {
    toast.info('Nothing to acknowledge', { description: 'No triggered alerts have paged you.' });
    ctx.close();
    return;
  }
  const ack = async (ids: number[]) => {
    try {
      const r = await api.bulkAlerts(ids, 'ack');
      toast.success(`Acknowledged ${pluralize(r.changed, 'alert')}`);
      onDone();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  ctx.push({
    id: 'ack-mine',
    title: 'Acknowledge my alerts',
    placeholder: 'Filter your triggered alerts…',
    commands: [
      {
        id: 'ack:all',
        title: `Acknowledge all ${pluralize(triggered.length, 'triggered alert')}`,
        icon: BellOff,
        priority: 50,
        run: () => ack(triggered.map((a) => a.id)),
      },
      ...triggered.map((a) => ({
        id: `ack:${a.id}`,
        title: a.summary,
        subtitle: `#${a.id} · ${a.service} · ${a.severity}`,
        keywords: [String(a.id), a.service, a.severity],
        icon: Siren,
        run: () => ack([a.id]),
      })),
    ],
  });
}

/** Registers the built-in commands and shortcuts while mounted. */
export function BuiltinCommands() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const user = useUser();
  const groups = useWorkspaceNav();
  const role: Role = user?.role ?? 'viewer';
  const theme = useTheme();
  const { pathname, search } = useLocation();
  const here = `${pathname}${search}`;
  const favorite = useFavoriteFor(user ? here : null);
  const toggleFavorite = useToggleFavorite();
  const nav = useRef(navigate);
  nav.current = navigate;
  const roleRef = useRef(role);
  roleRef.current = role;

  // Navigation, create and global actions.
  useEffect(() => {
    const ackDone = () => {
      for (const key of ['alerts', 'alert-counts', 'overview']) void qc.invalidateQueries({ queryKey: [key] });
    };
    const signOut = async () => {
      try {
        await api.logout();
      } catch {
        /* the session may already be gone */
      }
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
      qc.setQueryData<AuthStatus>(SESSION_KEY, (old) => (old ? { ...old, user: null } : old));
      nav.current('/login', { replace: true });
    };
    const navigation: Command[] = groups.flatMap((group) =>
      group.items.map((item) => ({
        id: `nav:${item.to}`,
        title: item.label,
        subtitle: item.planned ? `${group.title} · Planned` : group.title,
        section: 'Navigation',
        keywords: ['go', 'open', group.title],
        icon: item.icon,
        href: item.to,
        role: item.role,
        shortcut: GO_KEYS[item.to],
      })),
    );
    const extra: Command[] = [
      { id: 'nav:profile', title: 'Profile', subtitle: 'Your account', section: 'Navigation', keywords: ['account', 'me', 'settings'], icon: User, href: '/profile' },
      {
        id: 'nav:contact-methods',
        title: 'Contact methods',
        subtitle: 'Profile',
        section: 'Navigation',
        keywords: ['notifications', 'phone', 'sms', 'email', 'push', 'paging'],
        icon: Siren,
        href: '/profile?tab=notifications',
      },
      { id: 'nav:api-keys', title: 'API keys', subtitle: 'Profile', section: 'Navigation', keywords: ['token', 'key'], icon: KeyRound, href: '/profile?tab=api-keys' },
      { id: 'nav:search', title: 'Search everything', subtitle: 'Full results with filters', section: 'Navigation', keywords: ['find', 'query'], icon: Search, href: '/search' },
      {
        id: 'nav:favorites',
        title: 'Favorites',
        subtitle: 'Starred pages and entities',
        section: 'Navigation',
        keywords: ['starred', 'bookmarks', 'pinned'],
        icon: Star,
        href: '/search?tab=favorites',
        shortcut: GO_KEYS['/search?tab=favorites'],
      },
      {
        id: 'nav:recents',
        title: 'Recently viewed',
        subtitle: 'Pages you opened',
        section: 'Navigation',
        keywords: ['history', 'recent', 'visited'],
        icon: History,
        href: '/search?tab=recents',
        shortcut: GO_KEYS['/search?tab=recents'],
      },
      { id: 'nav:views', title: 'Saved views', subtitle: 'Named filters for list pages', section: 'Navigation', keywords: ['filters', 'bookmarks'], icon: BookmarkPlus, href: '/search?tab=views' },
      {
        id: 'nav:search-analytics',
        title: 'Search analytics',
        subtitle: 'What people search for',
        section: 'Navigation',
        keywords: ['queries', 'zero results', 'admin'],
        icon: ChartColumn,
        href: '/search?tab=analytics',
        role: 'admin',
      },
    ];
    const create: Command[] = [
      {
        id: 'create:monitor',
        title: 'Create monitor',
        subtitle: 'HTTP, API, browser, TCP, DNS, TLS, heartbeat…',
        section: 'Create',
        keywords: ['new', 'add', 'check', 'uptime', 'synthetic'],
        icon: Plus,
        href: '/monitors/new',
        role: 'responder',
        priority: 20,
      },
      {
        id: 'create:incident',
        title: 'Declare incident',
        subtitle: 'Open an incident and notify responders',
        section: 'Create',
        keywords: ['new', 'outage', 'sev', 'major', 'war room'],
        icon: Megaphone,
        role: 'responder',
        priority: 20,
        run: (ctx) => ctx.openModal('declare-incident'),
      },
      {
        id: 'create:page',
        title: 'Page someone',
        subtitle: 'Trigger an alert on a service and escalate',
        section: 'Create',
        keywords: ['alert', 'notify', 'escalate', 'trigger', 'on-call', 'wake', 'call'],
        icon: Siren,
        role: 'responder',
        priority: 20,
        run: (ctx) => ctx.openModal('page-someone'),
      },
      {
        id: 'create:status-page',
        title: 'Create status page',
        section: 'Create',
        keywords: ['new', 'public', 'customers'],
        icon: RadioTower,
        href: '/status-pages/new',
        role: 'admin',
      },
      {
        id: 'create:policy',
        title: 'Create escalation policy',
        section: 'Create',
        keywords: ['new', 'paging', 'on-call', 'escalation'],
        icon: Route,
        href: '/escalation-policies/new',
        role: 'admin',
      },
      { id: 'create:invite', title: 'Invite the team', section: 'Create', keywords: ['users', 'members', 'add user', 'invite'], icon: UserPlus, href: '/users', role: 'admin' },
    ];
    const actions: Command[] = [
      {
        id: 'action:ack-mine',
        title: 'Acknowledge my alerts',
        subtitle: 'Triggered alerts that paged you',
        section: 'Actions',
        keywords: ['ack', 'acknowledge', 'silence', 'mine', 'triggered'],
        icon: BellOff,
        role: 'responder',
        keepOpen: true,
        priority: 15,
        run: (ctx) => acknowledgeMine(ctx, ackDone),
      },
      {
        id: 'action:time-range',
        title: 'Change time range',
        subtitle: 'Past 15 minutes, 1 hour, 1 day…',
        section: 'Actions',
        keywords: ['time', 'range', 'window', 'period', 'last', 'past', ...TIME_PRESETS],
        icon: Clock,
        when: hasTimeRange,
        contextual: hasTimeRange,
        run: (ctx) => timeRangePage(ctx),
      },
      {
        id: 'action:copy-link',
        title: 'Copy link to this page',
        section: 'Actions',
        keywords: ['url', 'share', 'clipboard'],
        icon: Copy,
        run: async () => {
          try {
            await navigator.clipboard.writeText(window.location.href);
            toast.success('Link copied');
          } catch {
            toast.error('Could not copy the link');
          }
        },
      },
      {
        id: 'action:theme',
        title: 'Toggle theme',
        subtitle: `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`,
        section: 'Actions',
        keywords: ['dark', 'light', 'mode', 'appearance', 'colors'],
        icon: SunMoon,
        run: () => {
          const next = toggleTheme();
          toast.info(`${next === 'dark' ? 'Dark' : 'Light'} theme`);
        },
      },
      {
        id: 'action:shortcuts',
        title: 'Keyboard shortcuts',
        section: 'Help',
        keywords: ['keys', 'hotkeys', 'keyboard', 'help'],
        icon: Keyboard,
        shortcut: '?',
        run: () => openShortcutsSheet(),
      },
      {
        id: 'action:docs',
        title: 'Open docs',
        subtitle: 'Search syntax, palette prefixes and shortcuts',
        section: 'Help',
        keywords: ['help', 'documentation', 'guide', 'syntax', 'how'],
        icon: BookOpen,
        href: '/search/help',
      },
      {
        id: 'action:palette-commands',
        title: 'Show all commands',
        section: 'Help',
        keywords: ['commands', 'actions', 'palette'],
        icon: CommandIcon,
        keepOpen: true,
        run: () => openPalette('> '),
      },
      {
        id: 'action:ask',
        title: 'Ask the assistant',
        subtitle: 'Questions about your systems in plain language',
        section: 'Help',
        keywords: ['ai', 'question', 'chat', 'why'],
        icon: Sparkles,
        href: '/assistant',
      },
      {
        id: 'action:data-sources',
        title: 'Connect a data source',
        subtitle: 'Agents, SDKs, cloud providers and OpenTelemetry',
        section: 'Actions',
        keywords: ['ingest', 'otel', 'opentelemetry', 'sdk', 'agent', 'aws', 'gcp', 'azure', 'logs', 'traces', 'metrics'],
        icon: Cable,
        href: '/data-sources',
      },
      {
        id: 'action:clear-recents',
        title: 'Clear recently viewed',
        section: 'Actions',
        keywords: ['history', 'recents', 'forget'],
        icon: Trash2,
        run: async () => {
          try {
            const r = await searchApi.clearRecents();
            void qc.invalidateQueries({ queryKey: [...PERSONAL_KEY, 'recent'] });
            toast.success(`Cleared ${pluralize(r.deleted, 'recent page')}`);
          } catch (err) {
            toast.error(errorMessage(err));
          }
        },
      },
      {
        id: 'action:reindex',
        title: 'Rebuild search index',
        section: 'Actions',
        keywords: ['search', 'index', 'refresh', 'reindex'],
        icon: DatabaseZap,
        role: 'admin',
        run: async () => {
          try {
            const r = await searchApi.reindex();
            void qc.invalidateQueries({ queryKey: ['search'] });
            toast.success('Search index rebuilt', { description: `${pluralize(r.report.docs, 'entry', 'entries')} in ${r.report.took} ms` });
          } catch (err) {
            toast.error(errorMessage(err));
          }
        },
      },
      {
        id: 'action:onboarding',
        title: 'Show the getting-started checklist',
        subtitle: 'On the overview page',
        section: 'Help',
        keywords: ['onboarding', 'setup', 'checklist', 'tour', 'get started'],
        icon: ListChecks,
        run: async () => {
          try {
            qc.setQueryData(['search-onboarding'], await searchApi.dismissOnboarding(false));
            nav.current('/');
          } catch (err) {
            toast.error(errorMessage(err));
          }
        },
      },
      {
        id: 'action:sign-out',
        title: 'Sign out',
        section: 'Actions',
        keywords: ['log out', 'logout', 'exit'],
        icon: LogOut,
        priority: -10,
        run: signOut,
      },
    ];
    return registerCommand([...navigation, ...extra, ...create, ...actions]);
  }, [qc, theme, groups]);

  // "Star this page" follows the page and whether it is already a favorite.
  const starred = Boolean(favorite);
  useEffect(() => {
    if (!user || pathname === '/login' || pathname === '/setup') return;
    return registerCommand({
      id: 'action:star',
      title: starred ? 'Unstar this page' : 'Star this page',
      subtitle: starred ? 'Remove it from your favorites' : 'Add it to your favorites',
      section: 'Actions',
      keywords: ['favorite', 'favourite', 'bookmark', 'pin', 'star'],
      icon: starred ? StarOff : Star,
      priority: 5,
      run: (ctx) => toggleFavorite.mutate({ entry: describePage(ctx.pathname, ctx.search), starred }),
    });
  }, [starred, pathname, user, toggleFavorite.mutate]);

  // "Save view" on list pages (the URL and its query become a named view).
  const viewKey = viewPageKey(pathname);
  useEffect(() => {
    if (!viewKey) return;
    return registerCommand({
      id: 'action:save-view',
      title: 'Save current view',
      subtitle: 'Name this page with its filters and share it',
      section: 'Actions',
      keywords: ['saved view', 'filters', 'bookmark', 'share'],
      icon: BookmarkPlus,
      run: (ctx) => ctx.openModal('save-view'),
    });
  }, [viewKey]);

  // Global shortcuts.
  useEffect(() => {
    const go = (to: string, min?: Role) => () => {
      if (!roleAllows(roleRef.current, min)) {
        toast.error(`You need the ${min} role for that page`);
        return;
      }
      nav.current(to);
    };
    const roles = new Map(groups.flatMap((g) => g.items.map((i) => [i.to, i.role] as const)));
    const labels = new Map(groups.flatMap((g) => g.items.map((i) => [i.to, i.label] as const)));
    labels.set('/search?tab=favorites', 'Favorites');
    labels.set('/search?tab=recents', 'Recently viewed');
    return registerShortcut([
      { id: 'palette.toggle', keys: 'mod+k', description: 'Open the command palette', section: 'General', global: true, run: () => togglePalette() },
      { id: 'palette.slash', keys: '/', description: 'Search', section: 'General', run: () => openPalette() },
      { id: 'palette.commands', keys: 'mod+shift+k', description: 'Run a command', section: 'General', global: true, run: () => openPalette('> ') },
      { id: 'shortcuts.sheet', keys: '?', description: 'Show keyboard shortcuts', section: 'General', run: () => openShortcutsSheet() },
      ...Object.entries(GO_KEYS)
        .filter(([to]) => labels.has(to))
        .map(([to, keys]) => ({
          id: `go:${to}`,
          keys,
          description: `Go to ${labels.get(to)}`,
          section: 'Navigation',
          run: go(to, roles.get(to)),
        })),
    ]);
  }, [groups]);

  return null;
}
