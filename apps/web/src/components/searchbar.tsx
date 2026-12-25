import { andSearch, formatSearch, formatSearchTerm, tryParseSearch, type SearchNode } from '@shared/search';
import { clsx } from 'clsx';
import { CircleHelp, CornerDownLeft, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Popover } from './overlay';

const SYNTAX: Array<[string, string]> = [
  ['service:checkout', 'Field equals a value'],
  ['status:(error OR warn)', 'Any of several values'],
  ['-env:staging', 'Exclude matches'],
  ['host:web-*', 'Wildcards (* and ?)'],
  ['@http.status_code:>=500', 'Compare an attribute'],
  ['@duration:[100ms TO 2s]', 'Range (inclusive [ ], exclusive { })'],
  ['@user.id:*', 'Attribute is present'],
  ['"connection refused"', 'Exact phrase in the message'],
  ['timeout OR (db AND -retry)', 'Combine with AND, OR, NOT and parentheses'],
];

/**
 * Input for the Opsvorn search language (see @shared/search). Validates on Enter and shows the
 * position of syntax errors; `onSubmit` only ever receives valid queries ('' means everything).
 */
export function SearchBar({
  value,
  onSubmit,
  placeholder = 'Search, e.g. service:web status:error',
  examples,
  autoFocus,
  className,
}: {
  value: string;
  onSubmit: (query: string) => void;
  placeholder?: string;
  /** Extra syntax examples for this page, shown first in the help panel. */
  examples?: Array<[string, string]>;
  autoFocus?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<{ message: string; position: number } | null>(null);
  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);

  const submit = (q: string) => {
    const query = q.trim();
    const parsed = tryParseSearch(query);
    if (parsed.error) {
      setError({ message: parsed.error.message, position: parsed.error.position });
      return;
    }
    setError(null);
    onSubmit(query);
  };
  const dirty = draft.trim() !== value.trim();

  return (
    <div className={clsx('min-w-0', className)}>
      <div
        className={clsx(
          'flex h-9 items-center gap-2 rounded-md border bg-zinc-950/60 px-2.5 transition-colors',
          error ? 'border-rose-500/60' : 'border-zinc-700/70 focus-within:border-accent-500/60',
        )}
      >
        <Search className="size-4 shrink-0 text-zinc-500" />
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit(draft);
            } else if (e.key === 'Escape' && dirty) {
              e.preventDefault();
              setDraft(value);
              setError(null);
            }
          }}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoFocus={autoFocus}
          aria-label="Search query"
          aria-invalid={Boolean(error)}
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
          width="w-[26rem]"
          trigger={({ toggle }) => (
            <button type="button" aria-label="Search syntax" title="Search syntax" className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={toggle}>
              <CircleHelp className="size-4" />
            </button>
          )}
        >
          <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Search syntax</div>
          <table className="w-full text-xs">
            <tbody>
              {[...(examples ?? []), ...SYNTAX].map(([q, d]) => (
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
            Terms separated by spaces must all match. Attributes start with <code className="text-zinc-300">@</code>; durations accept ns, µs, ms, s, m and h.
          </p>
        </Popover>
      </div>
      {error && (
        <p role="alert" className="mt-1 text-xs text-rose-300">
          {error.message} <span className="text-rose-400/70">(at character {error.position + 1})</span>
        </p>
      )}
    </div>
  );
}

const isTerm = (n: SearchNode, field: string, value: string) => n.type === 'term' && !n.wildcard && n.field === field && n.value === value;

function topLevel(query: string): SearchNode[] | null {
  const { node } = tryParseSearch(query.trim());
  if (!node) return null;
  if (node.type === 'and') return node.children;
  return node.type === 'all' ? [] : [node];
}

/** Whether `field:value` is required or excluded at the top level of a query. */
export function termState(query: string, field: string, value: string): 'include' | 'exclude' | null {
  for (const n of topLevel(query) ?? []) {
    if (isTerm(n, field, value)) return 'include';
    if (n.type === 'not' && isTerm(n.child, field, value)) return 'exclude';
  }
  return null;
}

/** Adds, negates or removes a top-level `field:value` term (e.g. from a facet click). */
export function setSearchTerm(query: string, field: string, value: string, mode: 'include' | 'exclude' | 'remove'): string {
  const parts = topLevel(query);
  const term: SearchNode = { type: 'term', field, value, wildcard: false };
  if (!parts) {
    if (mode === 'remove') return query;
    return `${query.trim()} ${mode === 'exclude' ? '-' : ''}${formatSearchTerm(field, value)}`.trim();
  }
  const kept = parts.filter((n) => !isTerm(n, field, value) && !(n.type === 'not' && isTerm(n.child, field, value)));
  if (mode === 'include') kept.push(term);
  if (mode === 'exclude') kept.push({ type: 'not', child: term });
  const out = andSearch(...kept);
  return out.type === 'all' ? '' : formatSearch(out);
}
