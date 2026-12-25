import { formatSearchTerm, tryParseSearch } from '@shared/search';
import { HOST_SOURCES, HOST_STATUSES, type HostTagsResponse } from '@shared/infrastructure';
import { clsx } from 'clsx';
import { CircleHelp, CornerDownLeft, Search, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Popover } from '../../components/overlay';
import { sourceLabel } from './parts';

const EXAMPLES: Array<[string, string]> = [
  ['env:prod role:web', 'Hosts with both tags'],
  ['web', 'Host name contains "web"'],
  ['-env:staging', 'Exclude a tag'],
  ['role:(db OR cache)', 'Any of several values'],
  ['region:eu-*', 'Wildcards (* and ?)'],
  ['status:(stale OR down)', 'Hosts that stopped reporting'],
  ['cpu:>80', 'CPU above 80% (also mem, disk, load per core)'],
  ['os:linux', 'Operating system or platform (os:ubuntu* for a distribution)'],
  ['muted:true', 'Muted hosts'],
  ['source:otlp', 'Known from a source (opsvorn-agent, otlp, datadog-agent…)'],
];

/** Fields with fixed values that are not host tags. */
const FIELD_VALUES: Record<string, Array<{ value: string; hint?: string }>> = {
  status: HOST_STATUSES.map((s) => ({ value: s })),
  muted: [{ value: 'true' }, { value: 'false' }],
  source: HOST_SOURCES.map((s) => ({ value: s, hint: sourceLabel(s) })),
  platform: ['linux', 'darwin', 'win32', 'freebsd'].map((p) => ({ value: p })),
};
const FIELD_HINTS: Record<string, string> = {
  status: 'up, stale or down',
  muted: 'true or false',
  source: 'where the host is known from',
  os: 'operating system',
  cpu: 'CPU %, e.g. cpu:>80',
  mem: 'memory %, e.g. mem:>90',
  disk: 'fullest disk %',
  load: 'load per core',
};
const MAX_SUGGESTIONS = 12;

type Suggestion =
  | { kind: 'key'; key: string; hint: string }
  | { kind: 'value'; key: string; value: string; hint: string };

interface Token {
  start: number;
  end: number;
  neg: boolean;
  key: string | null;
  partial: string;
}

const BOUNDARY = /[\s()]/;

/** The search term around the caret: "-env:pr|" → {neg, key: 'env', partial: 'pr'}. */
function tokenAt(text: string, caret: number): Token {
  let start = caret;
  while (start > 0 && !BOUNDARY.test(text[start - 1]!)) start--;
  let end = caret;
  while (end < text.length && !BOUNDARY.test(text[end]!)) end++;
  const raw = text.slice(start, caret);
  const neg = raw.startsWith('-');
  const body = neg ? raw.slice(1) : raw;
  const colon = body.indexOf(':');
  if (colon < 0) return { start, end, neg, key: null, partial: body };
  return { start, end, neg, key: body.slice(0, colon), partial: body.slice(colon + 1).replace(/^"/, '') };
}

function suggestionsFor(token: Token, tags: HostTagsResponse['tags']): Suggestion[] {
  const partial = token.partial.toLowerCase();
  const rank = (s: string) => (s.toLowerCase().startsWith(partial) ? 0 : s.toLowerCase().includes(partial) ? 1 : 2);
  if (token.key === null) {
    if (/^[<>=!*"]/.test(partial)) return [];
    const keys: Suggestion[] = tags.map((t) => ({ kind: 'key', key: t.key, hint: `${t.count} host${t.count === 1 ? '' : 's'}` }));
    for (const field of Object.keys(FIELD_HINTS)) if (!tags.some((t) => t.key === field)) keys.push({ kind: 'key', key: field, hint: FIELD_HINTS[field]! });
    return keys
      .filter((s) => rank(s.key) < 2 && s.key.toLowerCase() !== partial)
      .sort((a, b) => rank(a.key) - rank(b.key))
      .slice(0, MAX_SUGGESTIONS);
  }
  const key = token.key;
  const fixed = FIELD_VALUES[key];
  const values: Suggestion[] = fixed
    ? fixed.map((v) => ({ kind: 'value', key, value: v.value, hint: v.hint ?? '' }))
    : (tags.find((t) => t.key === key)?.values ?? []).map((v) => ({ kind: 'value', key, value: v.value, hint: String(v.count) }));
  return values
    .filter((s) => s.kind === 'value' && rank(s.value) < 2 && s.value.toLowerCase() !== partial)
    .sort((a, b) => rank((a as { value: string }).value) - rank((b as { value: string }).value))
    .slice(0, MAX_SUGGESTIONS);
}

/**
 * Search input for hosts with tag autocompletion: typing suggests tag keys (and fields such as
 * status, cpu or os), and after "key:" the values seen on hosts. Picking a value applies the search.
 */
export function HostSearch({
  value,
  onSubmit,
  tags,
  className,
}: {
  value: string;
  onSubmit: (query: string) => void;
  tags: HostTagsResponse['tags'] | undefined;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const [caret, setCaret] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [error, setError] = useState<{ message: string; position: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);

  const token = useMemo(() => tokenAt(draft, caret), [draft, caret]);
  const suggestions = useMemo(() => (open ? suggestionsFor(token, tags ?? []) : []), [open, token, tags]);
  const showList = open && suggestions.length > 0;
  useEffect(() => setActive(-1), [token.key, token.partial, open]);

  const submit = (q: string) => {
    const query = q.trim();
    const parsed = tryParseSearch(query);
    if (parsed.error) {
      setError({ message: parsed.error.message, position: parsed.error.position });
      return;
    }
    setError(null);
    setOpen(false);
    onSubmit(query);
  };

  const placeCaret = (pos: number) => {
    setCaret(pos);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(pos, pos);
    });
  };

  const accept = (s: Suggestion) => {
    const before = draft.slice(0, token.start) + (token.neg ? '-' : '');
    const after = draft.slice(token.end);
    if (s.kind === 'key') {
      const next = `${before}${s.key}:${after}`;
      setDraft(next);
      placeCaret(before.length + s.key.length + 1);
      setOpen(true);
      return;
    }
    const term = s.value === '' ? `${s.key}:*` : formatSearchTerm(s.key, s.value);
    const rest = after.replace(/^\s+/, '');
    const next = `${before}${term} ${rest}`;
    setDraft(next);
    placeCaret(before.length + term.length + 1);
    submit(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!showList) {
        setOpen(true);
        return;
      }
      e.preventDefault();
      const n = suggestions.length;
      setActive((i) => (e.key === 'ArrowDown' ? (i + 1) % n : i <= 0 ? n - 1 : i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (showList && active >= 0) accept(suggestions[active]!);
      else submit(draft);
    } else if (e.key === 'Tab' && showList && active >= 0) {
      e.preventDefault();
      accept(suggestions[active]!);
    } else if (e.key === 'Escape') {
      if (showList) {
        e.preventDefault();
        setOpen(false);
      } else if (draft.trim() !== value.trim()) {
        e.preventDefault();
        setDraft(value);
        setError(null);
      }
    }
  };

  const dirty = draft.trim() !== value.trim();
  const optionId = (i: number) => `${listId}-o${i}`;

  return (
    <div className={clsx('relative min-w-0', className)}>
      <div
        className={clsx(
          'flex h-9 items-center gap-2 rounded-md border bg-zinc-950/60 px-2.5 transition-colors',
          error ? 'border-rose-500/60' : 'border-zinc-700/70 focus-within:border-accent-500/60',
        )}
      >
        <Search className="size-4 shrink-0 text-zinc-500" />
        <input
          ref={input}
          value={draft}
          role="combobox"
          aria-label="Filter hosts"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && active >= 0 ? optionId(active) : undefined}
          aria-invalid={Boolean(error)}
          onChange={(e) => {
            setDraft(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setOpen(true);
            if (error) setError(null);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          placeholder="Filter hosts, e.g. env:prod role:web cpu:>80"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-zinc-100 outline-none placeholder:font-sans placeholder:text-zinc-600"
        />
        {dirty && !error && (
          <span className="hidden items-center gap-1 text-[11px] text-zinc-500 sm:inline-flex">
            <CornerDownLeft className="size-3" /> to search
          </span>
        )}
        {draft && (
          <button
            type="button"
            aria-label="Clear search"
            className="cursor-pointer text-zinc-500 hover:text-zinc-200"
            onClick={() => {
              setDraft('');
              submit('');
            }}
          >
            <X className="size-3.5" />
          </button>
        )}
        <Popover
          align="right"
          width="w-[28rem] max-w-[calc(100vw-2rem)]"
          trigger={({ toggle }) => (
            <button type="button" aria-label="Search syntax" title="Search syntax" className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={toggle}>
              <CircleHelp className="size-4" />
            </button>
          )}
        >
          <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Filtering hosts</div>
          <table className="w-full text-xs">
            <tbody>
              {EXAMPLES.map(([q, d]) => (
                <tr key={q} className="border-t border-zinc-800/70 first:border-0">
                  <td className="py-1.5 pr-3 align-top">
                    <code className="font-mono whitespace-nowrap text-accent-200">{q}</code>
                  </td>
                  <td className="py-1.5 text-zinc-400">{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
            Terms separated by spaces must all match. Any other field is a host tag. Combine terms with AND, OR, NOT and parentheses.
          </p>
        </Popover>
      </div>
      {showList && (
        <ul
          id={listId}
          role="listbox"
          aria-label={token.key === null ? 'Tags and fields' : `Values of ${token.key}`}
          className="absolute top-full right-0 left-0 z-40 mt-1 max-h-80 animate-pop-in overflow-y-auto rounded-lg border border-zinc-700/80 bg-zinc-900 p-1 shadow-2xl shadow-black/60"
        >
          <li role="presentation" className="px-2 pt-1 pb-1.5 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
            {token.key === null ? 'Tags and fields' : `Values of ${token.key}`}
          </li>
          {suggestions.map((s, i) => (
            <li
              key={s.kind === 'key' ? `k:${s.key}` : `v:${s.value}`}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(s);
              }}
              onMouseEnter={() => setActive(i)}
              className={clsx(
                'flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-[13px]',
                i === active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300',
              )}
            >
              <span className="min-w-0 truncate font-mono text-xs">
                {s.kind === 'key' ? (
                  <>
                    {s.key}
                    <span className="text-zinc-500">:</span>
                  </>
                ) : (
                  <>
                    <span className="text-zinc-500">{s.key}:</span>
                    {s.value === '' ? <span className="text-zinc-500 italic">(no value)</span> : s.value}
                  </>
                )}
              </span>
              {s.hint && <span className="tabular shrink-0 text-[11px] text-zinc-500">{s.hint}</span>}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-1 text-xs text-rose-300">
          {error.message} <span className="text-rose-400/70">(at character {error.position + 1})</span>
        </p>
      )}
    </div>
  );
}
