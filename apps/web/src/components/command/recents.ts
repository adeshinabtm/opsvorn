// Records the pages a user visits as "recently viewed" (server-side, per user), so the palette and
// /search can offer them. Entity pages are typed (monitor, service…) so they merge with search hits.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { NAV } from '../../layout/AppShell';
import { SESSION_KEY } from '../../lib/auth';
import type { AuthStatus } from '../../lib/types';
import { PERSONAL_KEY, searchApi, urlKey, type EntryInput } from './api';

type NavItem = (typeof NAV)[number]['items'][number];

const DELAY_MS = 1500;
const RETRIES = 3;
const SKIP = /^\/(?:login|setup|logout|search\/?$|search\/help)/;

const ID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const byId = (prefix: string) => new RegExp(`^${prefix.replace(/[/-]/g, '\\$&')}\\/${ID}$`);

/** Detail routes and the search type of the entity they show. */
const ENTITY_ROUTES: Array<[RegExp, string]> = [
  [/^\/monitors\/([^/]+)$/, 'monitor'],
  [/^\/services\/([^/]+)$/, 'service'],
  [/^\/alerts\/(\d+)$/, 'alert'],
  [/^\/incidents\/([^/]+)$/, 'incident'],
  [/^\/dashboards\/([^/]+)$/, 'dashboard'],
  [/^\/schedules\/([^/]+)$/, 'schedule'],
  [/^\/escalation-policies\/([^/]+)$/, 'policy'],
  [/^\/status-pages\/([^/]+)$/, 'status_page'],
  [/^\/slos\/([^/]+)$/, 'slo'],
  [/^\/notebooks\/([^/]+)$/, 'notebook'],
  [/^\/search\/people\/([^/]+)$/, 'user'],
  [/^\/infrastructure\/hosts\/([^/]+)$/, 'host'],
  [/^\/apm\/services\/([^/]+)$/, 'apm_service'],
  [/^\/apm\/errors\/([^/]+)$/, 'error_issue'],
  [byId('/workflows/runbooks'), 'workflow'],
  [byId('/workflows'), 'workflow'],
  [byId('/rpa/bots'), 'rpa_bot'],
  [byId('/load-tests'), 'load_test'],
  [byId('/chaos/experiments'), 'chaos_experiment'],
  [byId('/cloud-security/findings'), 'cloud_finding'],
  [byId('/certificates'), 'certificate'],
  [byId('/security/rules'), 'detection_rule'],
  [byId('/security/signals'), 'security_signal'],
  [/^\/app-security\/vulnerabilities\/([^/]+)$/, 'vulnerability'],
  [byId('/databases/instances'), 'database'],
  [byId('/data-observability/jobs'), 'data_job'],
  [byId('/data-observability/datasets'), 'dataset'],
  [byId('/pipelines'), 'pipeline'],
  [byId('/code-security/repos'), 'code_repo'],
  [byId('/network/devices'), 'network_device'],
];

const isEntityRoute = (pathname: string) => ENTITY_ROUTES.some(([re]) => re.test(pathname));

/** The sidebar entry a path belongs to (longest match) and its section title. */
export function navEntryFor(pathname: string): { item: NavItem; section: string } | null {
  let best: { item: NavItem; section: string } | null = null;
  for (const group of NAV) {
    for (const item of group.items) {
      const match = item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`);
      if (match && (!best || item.to.length > best.item.to.length)) best = { item, section: group.title };
    }
  }
  return best;
}

function currentTitle(): string {
  return document.title.replace(/\s*·\s*Opsvorn\s*$/, '').trim();
}

/**
 * Describes the page for the recents list. A detail page whose title is still generic (its data is
 * loading, or the list's title is still shown) is retried, then skipped.
 */
function describe(pathname: string, search: string, final = false): EntryInput | 'retry' | null {
  const nav = navEntryFor(pathname);
  const deep = !nav || pathname !== nav.item.to;
  let title = currentTitle();
  const generic = !title || title === 'Opsvorn' || (deep && nav !== null && title === nav.item.label);
  if (generic && deep && !final) return 'retry';
  if (!title || title === 'Opsvorn') title = nav?.item.label ?? '';
  if (!title) return null;
  let type = 'page';
  let entityId: string | null = null;
  for (const [re, t] of ENTITY_ROUTES) {
    const m = re.exec(pathname);
    if (m && m[1] !== 'new') {
      type = t;
      entityId = decodeURIComponent(m[1]!);
      break;
    }
  }
  const subtitle = nav ? (nav.item.label === title ? nav.section : nav.item.label) : '';
  return { type, entityId, title: title.slice(0, 200), subtitle, url: `${pathname}${search}` };
}

/** The current page as a favorite or recents entry (for "Star this page" and saved views). */
export function describePage(pathname: string, search: string): EntryInput {
  const d = describe(pathname, search, true);
  if (d && d !== 'retry') return d;
  return { type: 'page', entityId: null, title: pathname.slice(0, 200), subtitle: '', url: `${pathname}${search}` };
}

let last: { key: string; at: number } | null = null;

/** Tells the tracker a page was just recorded (e.g. opened from the palette), so it isn't counted twice. */
export function noteRecorded(url: string): void {
  last = { key: urlKey(url), at: Date.now() };
}

/** Mounted once (by the palette host): records each page shortly after it is opened. */
export function useRecentsTracker(enabled = true): void {
  const { pathname, search } = useLocation();
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled || SKIP.test(pathname)) return;
    const currentUser = () => qc.getQueryData<AuthStatus>(SESSION_KEY)?.user?.id;
    const userId = currentUser();
    if (!userId) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      // A new route can still be loading when the previous page's timer fires after sign-out.
      if (currentUser() !== userId || window.location.pathname !== pathname || window.location.search !== search) return;
      // Sub-pages keep their section's title; entity pages that never get a title are not recorded.
      const entry = describe(pathname, search, tries >= RETRIES && !isEntityRoute(pathname));
      if (entry === 'retry') {
        if (++tries <= RETRIES) timer = setTimeout(attempt, DELAY_MS);
        return;
      }
      if (!entry) return;
      if (entry.url.length > 2048) return;
      const key = urlKey(entry.url);
      if (last && last.key === key && Date.now() - last.at < 30_000) return;
      last = { key, at: Date.now() };
      searchApi
        .recordRecent(entry)
        .then(() => qc.invalidateQueries({ queryKey: [...PERSONAL_KEY, 'recent'] }))
        .catch(() => undefined);
    };
    timer = setTimeout(attempt, DELAY_MS);
    return () => clearTimeout(timer);
  }, [enabled, pathname, search, qc]);
}
