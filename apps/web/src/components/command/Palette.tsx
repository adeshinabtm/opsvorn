// The Cmd-K palette: global search, pages and commands, favorites and recents, with prefixes
// (`>` commands, `@` people, `#` services, `!` incidents, `?` help) and nested command pages.
import { clsx } from 'clsx';
import {
  ArrowRight,
  AtSign,
  BookOpen,
  ChevronLeft,
  CircleHelp,
  Command as CommandIcon,
  CornerDownLeft,
  Hash,
  History,
  Keyboard,
  LoaderCircle,
  Search,
  SearchX,
  Siren,
  Sparkles,
  Star,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { useUser } from '../../lib/auth';
import { useDebounced } from '../../lib/hooks';
import { useFocusTrap } from '../overlay';
import {
  isExternalUrl,
  recordOpen,
  resolveHref,
  urlKey,
  useFavorites,
  useRecents,
  useSavedViews,
  useSearch,
  useSearchProviders,
  type SearchBadge,
  type SearchHit,
} from './api';
import { viewPageKey } from './builtins';
import { SearchIcon, typeIconName } from './icons';
import { Highlight, HitBadges, singular, typeLabel } from './parts';
import { noteRecorded } from './recents';
import {
  availableCommands,
  closePalette,
  matchCommands,
  openPaletteModal,
  useCommands,
  type Command,
  type CommandPage,
  type CommandRunContext,
  type CommandScope,
} from './registry';
import { Keys, openShortcutsSheet } from './ShortcutsSheet';
import { IS_MAC } from './shortcuts';

type Prefix = '>' | '@' | '#' | '!' | '?';

export const PREFIXES: Array<{ char: Prefix; label: string; hint: string; icon: LucideIcon }> = [
  { char: '>', label: 'Commands', hint: 'Run a command', icon: CommandIcon },
  { char: '@', label: 'People', hint: 'People, teams and who is on call', icon: AtSign },
  { char: '#', label: 'Services', hint: 'Services and APM services', icon: Hash },
  { char: '!', label: 'Incidents', hint: 'Incidents and alerts', icon: Siren },
  { char: '?', label: 'Help', hint: 'Help topics and the assistant', icon: CircleHelp },
];

/** Sections of `>` mode, in this order; sections registered by other teams follow alphabetically. */
const SECTION_ORDER = ['Create', 'Actions', 'Help', 'Navigation'];

/** Commands suggested when the palette opens empty (after the page's contextual ones). */
const SUGGESTED = ['create:monitor', 'create:incident', 'create:page', 'action:ack-mine', 'action:star', 'action:save-view', 'action:shortcuts'];

const HELP_TOPICS: Command[] = [
  {
    id: 'help:syntax',
    title: 'Search syntax',
    subtitle: 'type:, team:, status:, is:fav and other qualifiers',
    keywords: ['qualifiers', 'filters', 'query', 'operators'],
    icon: BookOpen,
    href: '/search/help#syntax',
  },
  { id: 'help:prefixes', title: 'Palette prefixes', subtitle: '> commands, @ people, # services, ! incidents', keywords: ['modes'], icon: CommandIcon, href: '/search/help#prefixes' },
  {
    id: 'help:matchers',
    title: 'Paste an identifier',
    subtitle: 'Trace and span ids, request ids, IPs, hostnames, INC-123, URLs, emails',
    keywords: ['trace', 'span', 'request id', 'ip', 'host', 'incident number', 'url', 'email', 'jump'],
    icon: Search,
    href: '/search/help#matchers',
  },
  { id: 'help:shortcuts', title: 'Keyboard shortcuts', subtitle: 'g then a key, ? for the full list', keywords: ['keys', 'hotkeys'], icon: Keyboard, run: () => openShortcutsSheet() },
  {
    id: 'help:ingest',
    title: 'Send logs, traces and metrics',
    subtitle: 'OpenTelemetry, SDKs, agents and cloud integrations',
    keywords: ['ingest', 'otel', 'sdk', 'agent', 'data source', 'emit', 'telemetry'],
    icon: Sparkles,
    href: '/data-sources',
  },
];

interface Item {
  key: string;
  title: string;
  subtitle?: string;
  icon?: LucideIcon | string;
  /** Small label on the right ("Monitor", "Trace"). */
  hint?: string;
  badges?: SearchBadge[];
  keys?: string;
  starred?: boolean;
  /** Where it goes, for new-tab opens; null for actions. */
  href: string | null;
  select: (newTab: boolean) => void | Promise<void>;
}

interface Section {
  title: string;
  items: Item[];
}

function parsePrefix(q: string): { prefix: Prefix | null; text: string } {
  const c = q.charAt(0);
  if (PREFIXES.some((p) => p.char === c)) return { prefix: c as Prefix, text: q.slice(1).trim() };
  return { prefix: null, text: q.trim() };
}

function ItemIcon({ icon }: { icon: Item['icon'] }) {
  if (!icon) return <ArrowRight className="size-4" />;
  if (typeof icon === 'string') return <SearchIcon name={icon} className="size-4" />;
  const Icon = icon;
  return <Icon className="size-4" />;
}

function useBodyScrollLock() {
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);
}

export function Palette({ initialQuery }: { initialQuery: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useUser();
  const scope = useMemo<CommandScope>(
    () => ({ pathname: location.pathname, search: location.search, role: user.role }),
    [location.pathname, location.search, user.role],
  );
  const [query, setQuery] = useState(initialQuery);
  const [stack, setStack] = useState<CommandPage[]>([]);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useBodyScrollLock();
  useFocusTrap(true, panel);

  const page = stack.at(-1) ?? null;
  const { prefix, text } = page ? { prefix: null, text: query.trim() } : parsePrefix(query);
  const debounced = useDebounced(query.trim(), 120);
  const serverMode = !page && prefix !== '>' && prefix !== '?';
  const wantsSearch = serverMode && debounced.length > 0 && debounced[0] !== '>' && debounced[0] !== '?';
  const search = useSearch({ q: debounced, limit: 5, origin: 'palette', enabled: wantsSearch });
  const empty = !page && !prefix && !text;
  const favorites = useFavorites(empty);
  const recents = useRecents(10, empty);
  const providers = useSearchProviders();
  const viewKey = viewPageKey(location.pathname);
  const views = useSavedViews(viewKey ?? undefined, empty && Boolean(viewKey));
  const registered = useCommands();
  const commands = useMemo(() => availableCommands(registered, scope), [registered, scope]);

  // Restore focus to wherever it was when the palette closes.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => previous?.focus?.();
  }, []);

  const ctx: CommandRunContext = {
    ...scope,
    navigate: (to, opts) => {
      if (opts?.newTab || isExternalUrl(to)) window.open(to, '_blank', 'noopener,noreferrer');
      else void navigate(to, { replace: opts?.replace });
    },
    push: (next) => {
      setStack((s) => [...s, next]);
      setQuery('');
      setActive(0);
    },
    openModal: (name) => openPaletteModal(name),
    close: closePalette,
  };

  const runCommand = async (cmd: Command, newTab: boolean) => {
    if (busy) return;
    if (cmd.href && !cmd.run) {
      ctx.navigate(cmd.href, { newTab });
      closePalette();
      return;
    }
    const out = cmd.run?.(ctx);
    if (out && typeof out === 'object' && 'commands' in out) {
      ctx.push(out);
      return;
    }
    if (out instanceof Promise) {
      setBusy(cmd.id);
      try {
        await out;
      } finally {
        setBusy(null);
      }
    }
    if (!cmd.keepOpen) closePalette();
  };

  const commandItem = (cmd: Command, keyPrefix = 'cmd'): Item => ({
    key: `${keyPrefix}:${cmd.id}`,
    title: cmd.title,
    subtitle: cmd.subtitle,
    icon: cmd.icon,
    keys: cmd.shortcut,
    hint: cmd.href && !cmd.run ? undefined : cmd.section === 'Navigation' ? undefined : 'Command',
    href: cmd.href && !cmd.run ? cmd.href : null,
    select: (newTab) => runCommand(cmd, newTab),
  });

  const openUrl = (url: string, newTab: boolean, record?: { hit: Pick<SearchHit, 'type' | 'id' | 'title' | 'subtitle' | 'url'>; q: string }) => {
    const href = resolveHref(url, location);
    // Suggestions (time ranges, "ask the assistant") are not places worth listing in recents.
    if (record?.q && !isExternalUrl(href) && record.hit.type !== 'suggestion' && !url.startsWith('?')) {
      recordOpen({ ...record.hit, url: href }, record.q);
      noteRecorded(href);
    }
    ctx.navigate(href, { newTab });
    closePalette();
  };

  const hitItem = (hit: SearchHit, q: string, hint?: string): Item => ({
    key: `hit:${hit.type}:${hit.id}`,
    title: hit.title,
    subtitle: hit.subtitle,
    icon: hit.icon,
    hint,
    badges: hit.badges,
    starred: hit.favorite,
    href: resolveHref(hit.url, location),
    select: (newTab) => openUrl(hit.url, newTab, { hit, q }),
  });

  const sections = useMemo<Section[]>(() => {
    const out: Section[] = [];
    const push = (title: string, items: Item[]) => items.length && out.push({ title, items });

    if (page) {
      push(page.title, matchCommands(page.commands, text, 100).map((c) => commandItem(c, page.id)));
      return out;
    }

    if (prefix === '>') {
      if (!text) {
        const contextual = commands.filter((c) => c.contextual?.(scope));
        push('Suggested', contextual.map((c) => commandItem(c, 'ctx')));
        const bySection = new Map<string, Command[]>();
        for (const c of commands) {
          const s = c.section ?? 'Commands';
          bySection.set(s, [...(bySection.get(s) ?? []), c]);
        }
        const rank = (s: string) => (SECTION_ORDER.includes(s) ? SECTION_ORDER.indexOf(s) : SECTION_ORDER.length - 0.5);
        for (const [s, list] of [...bySection.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)))
          push(s, list.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.title.localeCompare(b.title)).map((c) => commandItem(c)));
      } else push('Commands', matchCommands(commands, text, 40).map((c) => commandItem(c)));
      return out;
    }

    if (prefix === '?') {
      if (text)
        push('Assistant', [
          {
            key: 'ask',
            title: `Ask the assistant: “${text}”`,
            subtitle: 'Answers from your monitors, alerts, logs and traces',
            icon: Sparkles,
            href: `/assistant?${new URLSearchParams({ prompt: text })}`,
            select: (newTab) => openUrl(`/assistant?${new URLSearchParams({ prompt: text })}`, newTab),
          },
        ]);
      const help = [...HELP_TOPICS, ...commands.filter((c) => c.section === 'Help' && c.id !== 'action:shortcuts')];
      // Everything here is help, so no "Command" label on some rows and not others.
      push('Help', matchCommands(help, text, 20).map((c) => ({ ...commandItem(c, 'help'), hint: undefined })));
      return out;
    }

    if (empty) {
      const here = urlKey(`${location.pathname}${location.search}`);
      const favs = (favorites.data ?? []).slice(0, 6);
      const favKeys = new Set(favs.map((f) => urlKey(f.url)));
      push(
        'Favorites',
        favs.map((f) => ({
          key: `fav:${f.id}`,
          title: f.title,
          subtitle: f.subtitle || undefined,
          icon: f.type === 'page' ? Star : typeIconName(f.type, providers.data?.providers),
          starred: true,
          href: f.url,
          select: (newTab: boolean) => openUrl(f.url, newTab),
        })),
      );
      push(
        'Recently viewed',
        (recents.data ?? [])
          .filter((r) => urlKey(r.url) !== here && !favKeys.has(urlKey(r.url)))
          .slice(0, 6)
          .map((r) => ({
            key: `recent:${r.id}`,
            title: r.title,
            subtitle: r.subtitle || undefined,
            icon: r.type === 'page' ? History : typeIconName(r.type, providers.data?.providers),
            href: r.url,
            select: (newTab: boolean) => openUrl(r.url, newTab),
          })),
      );
      push(
        'Saved views',
        (views.data ?? []).slice(0, 5).map((v) => ({
          key: `view:${v.id}`,
          title: v.name,
          subtitle: v.description || (v.mine ? 'Your view' : `Shared by ${v.ownerName ?? 'a teammate'}`),
          icon: 'bookmark',
          hint: v.visibility === 'private' ? undefined : v.visibility === 'org' ? 'Everyone' : 'Teams',
          href: v.url,
          select: (newTab: boolean) => openUrl(v.url, newTab),
        })),
      );
      const contextual = commands.filter((c) => c.contextual?.(scope));
      const suggested = SUGGESTED.map((id) => commands.find((c) => c.id === id)).filter((c): c is Command => Boolean(c) && !contextual.includes(c!));
      push('Suggested', [...contextual, ...suggested].slice(0, 7).map((c) => commandItem(c, 'suggested')));
      return out;
    }

    // Typing: server results, matching pages and commands, then "see all".
    const data = wantsSearch ? search.data : undefined;
    const q = debounced;
    const local = prefix ? [] : matchCommands(commands, text, 5);
    const best = local[0] ? local[0].title.toLowerCase() : '';
    // An exact (or long prefix) match of a page or command name goes above the server's results.
    const strong = Boolean(best) && (best === text.toLowerCase() || (text.length >= 4 && best.startsWith(text.toLowerCase())));
    const commandSection = () => push('Pages & commands', local.slice(0, 4).map((c) => commandItem(c)));
    const keyOf = (h: SearchHit) => `${h.type}:${h.id}`;
    const shown = new Set<string>();
    if (data?.jump.length) {
      push('Jump to', data.jump.map((h) => hitItem(h, q, typeLabel(h.type))));
      for (const h of data.jump) shown.add(keyOf(h));
    }
    if (strong) commandSection();
    if (data?.top && !shown.has(keyOf(data.top))) {
      const top = data.top;
      push('Top hit', [hitItem(top, q, singular(data.groups.find((g) => g.type === top.type)?.label ?? typeLabel(top.type)))]);
      shown.add(keyOf(top));
    }
    if (!strong) commandSection();
    for (const g of data?.groups ?? []) {
      const hits = g.hits.filter((h) => !shown.has(keyOf(h)));
      const items = hits.map((h) => hitItem(h, q));
      const more = g.total - g.hits.length;
      if (more > 0)
        items.push({
          key: `more:${g.type}`,
          title: `See all ${g.total} ${g.label.toLowerCase()}`,
          icon: ArrowRight,
          href: `/search?${new URLSearchParams({ q, types: g.type })}`,
          select: (newTab) => openUrl(`/search?${new URLSearchParams({ q, types: g.type })}`, newTab),
        });
      push(g.label, items);
    }
    push('Suggestions', (data?.suggestions ?? []).map((h) => hitItem(h, q)));
    if (text)
      push('Search', [
        {
          key: 'all',
          title: `See all results for “${query.trim()}”`,
          icon: Search,
          hint: data ? `${data.total} found` : undefined,
          href: `/search?${new URLSearchParams({ q: query.trim() })}`,
          select: (newTab) => openUrl(`/search?${new URLSearchParams({ q: query.trim() })}`, newTab),
        },
      ]);
    return out;
    // `commandItem`, `hitItem` and `openUrl` only close over values listed here.
  }, [page, prefix, text, commands, scope, empty, favorites.data, recents.data, views.data, providers.data, search.data, wantsSearch, debounced, location, query, busy]);

  const items = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const count = items.length;
  const index = count ? Math.min(active, count - 1) : -1;

  // Typing resets the selection to the first item.
  useEffect(() => setActive(0), [query, page]);
  useLayoutEffect(() => {
    if (index < 0) return;
    list.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const pop = () => {
    setStack((s) => s.slice(0, -1));
    setQuery('');
  };
  const escape = useRef(() => {});
  escape.current = () => (page ? pop() : closePalette());

  // A click on plain text in the panel moves focus to the page, so Escape is also caught there.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || panel.current?.contains(document.activeElement)) return;
      e.preventDefault();
      escape.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    const move = (delta: number) => {
      e.preventDefault();
      if (count) setActive((i) => (Math.min(i, count - 1) + delta + count) % count);
    };
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) move(1);
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) move(-1);
    else if (e.key === 'PageDown') move(Math.min(5, count - 1 - index) || 0);
    else if (e.key === 'PageUp') move(-Math.min(5, index) || 0);
    else if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[index];
      if (item && !e.nativeEvent.isComposing) void item.select(mod);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      escape.current();
    } else if (e.key === 'Backspace' && !query && page) {
      e.preventDefault();
      pop();
    }
  };

  const mode = prefix ? PREFIXES.find((p) => p.char === prefix) : null;
  const loading = wantsSearch && (search.isFetching || debounced !== query.trim());
  const activeId = index >= 0 ? `palette-item-${index}` : undefined;
  const nothing = !count && !loading && (text.length > 0 || Boolean(prefix));
  let n = -1;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center p-3 sm:pt-[10vh]"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onKeyDown={(e) => {
        // The search box handles its own Escape; this covers focus on the back and prefix buttons.
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        escape.current();
      }}
    >
      <div className="fixed inset-0 animate-fade-in bg-black/60 backdrop-blur-[2px]" onClick={closePalette} />
      <div
        ref={panel}
        className="relative z-10 flex max-h-[80vh] w-full max-w-2xl animate-pop-in flex-col overflow-hidden rounded-xl border border-zinc-700/70 bg-zinc-900 shadow-2xl shadow-black/70"
        data-testid="command-palette"
      >
        <div className="flex items-center gap-2 border-b border-zinc-800 px-3">
          {page ? (
            <button
              type="button"
              onClick={pop}
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-700"
              aria-label={`Back from ${page.title}`}
            >
              <ChevronLeft className="size-3" />
              {page.title}
            </button>
          ) : mode ? (
            <span className="flex shrink-0 items-center gap-1 rounded-md bg-accent-500/15 px-1.5 py-0.5 text-[11px] font-medium text-accent-200">
              <mode.icon className="size-3" />
              {mode.label}
            </span>
          ) : (
            <Search className="size-4 shrink-0 text-zinc-500" />
          )}
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={page?.placeholder ?? (mode ? mode.hint : 'Search or jump to… (type > for commands, ? for help)')}
            className="h-12 min-w-0 flex-1 bg-transparent text-[15px] text-zinc-100 outline-none placeholder:text-zinc-500"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            data-testid="palette-input"
          />
          {loading && <LoaderCircle className="size-4 shrink-0 animate-spin text-zinc-500" aria-label="Searching" />}
          <kbd className="hidden h-5 items-center rounded border border-zinc-700 bg-zinc-800 px-1.5 font-mono text-[10px] text-zinc-400 sm:inline-flex">Esc</kbd>
        </div>

        <div ref={list} id="palette-list" role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {sections.map((s) => (
            <div key={s.title} role="group" aria-label={s.title} className="mb-1 last:mb-0">
              <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-zinc-500">{s.title}</div>
              {s.items.map((item) => {
                n++;
                const i = n;
                const selected = i === index;
                return (
                  <div
                    key={item.key}
                    id={`palette-item-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={selected}
                    onMouseMove={() => i !== index && setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => void item.select(e.metaKey || e.ctrlKey)}
                    onAuxClick={(e) => e.button === 1 && item.href && void item.select(true)}
                    className={clsx(
                      'flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-[13px]',
                      selected ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300',
                    )}
                  >
                    <span
                      className={clsx(
                        'flex size-7 shrink-0 items-center justify-center rounded-md border',
                        selected ? 'border-accent-500/40 bg-accent-500/15 text-accent-200' : 'border-zinc-800 bg-zinc-950/60 text-zinc-400',
                      )}
                    >
                      {busy && item.key.endsWith(`:${busy}`) ? <LoaderCircle className="size-4 animate-spin" /> : <ItemIcon icon={item.icon} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-medium">
                          <Highlight text={item.title} query={text} />
                        </span>
                        {item.starred && <Star className="size-3 shrink-0 fill-amber-400 text-amber-400" aria-label="Starred" />}
                      </span>
                      {item.subtitle && <span className="block truncate text-xs text-zinc-500">{item.subtitle}</span>}
                    </span>
                    <HitBadges badges={item.badges} />
                    {item.hint && <span className="shrink-0 text-[11px] text-zinc-500">{item.hint}</span>}
                    {item.keys && <Keys keys={item.keys} size="sm" />}
                    {selected && <CornerDownLeft className="size-3.5 shrink-0 text-zinc-500" />}
                  </div>
                );
              })}
            </div>
          ))}
          {nothing && <NoResults query={query.trim()} />}
          {!count && loading && <div className="px-3 py-6 text-center text-xs text-zinc-500">Searching…</div>}
        </div>

        <Footer
          active={prefix}
          onPrefix={(p) => {
            setStack([]);
            setQuery(`${p}${text ? ` ${text}` : ''}`);
            input.current?.focus();
          }}
        />
      </div>
    </div>,
    document.body,
  );
}

function NoResults({ query }: { query: string }) {
  return (
    <div className="flex flex-col items-center px-6 py-8 text-center">
      <SearchX className="mb-2 size-5 text-zinc-600" />
      <div className="text-[13px] font-medium text-zinc-300">No results for “{query}”</div>
      <p className="mt-1 max-w-sm text-xs text-zinc-500">Try fewer words, a different prefix, or paste an id (trace, request, INC-123). Press Enter on “See all results” for more.</p>
    </div>
  );
}

function Footer({ onPrefix, active }: { onPrefix: (p: Prefix) => void; active: Prefix | null }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-zinc-800 bg-zinc-950/40 px-3 py-2 text-[11px] text-zinc-500">
      <div className="hidden items-center gap-3 sm:flex">
        <span className="inline-flex items-center gap-1">
          <Keys keys="arrowup" size="sm" />
          <Keys keys="arrowdown" size="sm" />
          navigate
        </span>
        <span className="inline-flex items-center gap-1">
          <Keys keys="enter" size="sm" />
          open
        </span>
        <span className="inline-flex items-center gap-1">
          <Keys keys="mod+enter" size="sm" />
          new tab
        </span>
      </div>
      <div className="flex items-center gap-1">
        {PREFIXES.map((p) => (
          <button
            key={p.char}
            type="button"
            title={`${p.char} ${p.label}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPrefix(p.char)}
            className={clsx(
              'inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 hover:bg-zinc-800 hover:text-zinc-200',
              active === p.char && 'bg-zinc-800 text-zinc-200',
            )}
          >
            <span className="font-mono text-zinc-300">{p.char}</span>
            <span className="hidden md:inline">{p.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
