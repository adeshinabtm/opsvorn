// The SQL editor: a plain textarea over a highlighted copy of the text, with schema-aware
// autocomplete, a line gutter and a wavy underline where the server reported a problem.
import { clsx } from 'clsx';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SchemaResponse } from './api';
import { BASE_KEYWORDS, completionContext, errorSpan, tableAliases, tokenize, type Token, type TokenKind } from './sqlText';

export interface SqlEditorHandle {
  /** Inserts text at the caret (replacing the selection) and focuses the editor. */
  insert: (text: string) => void;
  focus: () => void;
  /** Replaces the whole text, keeping undo history. */
  replaceAll: (text: string) => void;
  /** Selects a range (e.g. where an error is) and scrolls it into view. */
  select: (start: number, end: number) => void;
}

interface Suggestion {
  label: string;
  insert: string;
  kind: 'table' | 'column' | 'function' | 'keyword';
  detail?: string;
}

const LINE_HEIGHT = 20;
const PAD_Y = 10;
const PAD_X = 12;
const GUTTER = 40;

const TOKEN_CLASS: Partial<Record<TokenKind, string>> = {
  keyword: 'text-accent-300 font-medium',
  function: 'text-sky-300',
  string: 'text-emerald-300',
  quoted: 'text-zinc-100',
  number: 'text-amber-300',
  comment: 'text-zinc-500 italic',
  param: 'text-pink-300 bg-pink-500/10 rounded-sm',
  operator: 'text-zinc-400',
  punct: 'text-zinc-500',
  ident: 'text-zinc-100',
  other: 'text-zinc-100',
};

const KIND_TAG: Record<Suggestion['kind'], { tag: string; cls: string }> = {
  table: { tag: 'T', cls: 'bg-amber-500/15 text-amber-300' },
  column: { tag: 'C', cls: 'bg-sky-500/15 text-sky-300' },
  function: { tag: 'ƒ', cls: 'bg-violet-500/15 text-violet-300' },
  keyword: { tag: 'K', cls: 'bg-zinc-700/60 text-zinc-300' },
};

function useCharWidth(probe: React.RefObject<HTMLSpanElement | null>): number {
  const [w, setW] = useState(7.2);
  useLayoutEffect(() => {
    const measure = () => {
      const el = probe.current;
      if (el) {
        const width = el.getBoundingClientRect().width / 20;
        if (width > 0) setW(width);
      }
    };
    measure();
    void document.fonts?.ready.then(measure);
  }, [probe]);
  return w;
}

function suggestions(text: string, pos: number, tokens: Token[], schema: SchemaResponse | undefined, explicit: boolean): { from: number; items: Suggestion[] } | null {
  if (!schema) return null;
  const c = completionContext(text, pos, tokens);
  if (!c) return null;
  if (!c.prefix && !c.qualifier && !explicit) return null;
  const p = c.prefix.toLowerCase();
  const starts = (name: string) => name.toLowerCase().startsWith(p);
  const contains = (name: string) => p.length >= 2 && name.toLowerCase().includes(p);
  const items: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (s: Suggestion) => {
    const key = `${s.kind}:${s.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(s);
  };
  const tables = schema.tables;
  const aliases = tableAliases(
    text,
    tables.map((t) => t.name),
  );

  if (c.qualifier) {
    const q = c.qualifier.toLowerCase();
    for (const t of tables) {
      if (t.name.toLowerCase().startsWith(`${q}.`)) {
        const short = t.name.slice(q.length + 1);
        if (starts(short)) add({ label: short, insert: short, kind: 'table', detail: t.group });
      }
    }
    const tableName = aliases.get(q);
    const def = tables.find((t) => t.name === tableName);
    for (const col of def?.columns ?? []) if (starts(col.name)) add({ label: col.name, insert: col.name, kind: 'column', detail: col.type });
    return items.length ? { from: c.from, items: items.slice(0, 50) } : null;
  }

  const afterTable = c.after === 'from' || c.after === 'join';
  const tableItems = tables.filter((t) => starts(t.name) || contains(t.name)).map<Suggestion>((t) => ({ label: t.name, insert: t.name, kind: 'table', detail: t.group }));
  if (afterTable) tableItems.forEach(add);
  const referenced = [...new Set(aliases.values())];
  for (const name of referenced) {
    const def = tables.find((t) => t.name === name);
    for (const col of def?.columns ?? []) if (starts(col.name) || contains(col.name)) add({ label: col.name, insert: col.name, kind: 'column', detail: `${col.type} · ${name}` });
  }
  if (!afterTable) {
    for (const f of schema.functions) if (starts(f.name)) add({ label: f.name, insert: `${f.name}(`, kind: 'function', detail: f.signature });
    if (p.length >= 2) for (const k of new Set([...schema.keywords.map((k) => k.toLowerCase()), ...BASE_KEYWORDS])) if (starts(k)) add({ label: k.toUpperCase(), insert: k.toUpperCase(), kind: 'keyword' });
    tableItems.forEach(add);
  }
  const ranked = items
    .map((s, i) => ({ s, i, exact: s.label.toLowerCase() === p, pre: s.label.toLowerCase().startsWith(p) }))
    .filter((r) => !(r.exact && items.length === 1))
    .sort((a, b) => Number(b.pre) - Number(a.pre) || a.i - b.i)
    .map((r) => r.s);
  return ranked.length ? { from: c.from, items: ranked.slice(0, 50) } : null;
}

/** Inserts text in a textarea through the browser's editing commands, so undo keeps working. */
function insertText(ta: HTMLTextAreaElement, from: number, to: number, text: string, onChange: (v: string) => void) {
  ta.focus();
  ta.setSelectionRange(from, to);
  let ok = false;
  try {
    ok = document.execCommand('insertText', false, text);
  } catch {
    ok = false;
  }
  if (!ok) {
    const next = ta.value.slice(0, from) + text + ta.value.slice(to);
    onChange(next);
    requestAnimationFrame(() => ta.setSelectionRange(from + text.length, from + text.length));
  }
}

export const SqlEditor = forwardRef<
  SqlEditorHandle,
  {
    value: string;
    onChange: (v: string) => void;
    onRun?: () => void;
    schema?: SchemaResponse;
    error?: { offset: number; message: string } | null;
    rows?: number;
    className?: string;
    label?: string;
    placeholder?: string;
    id?: string;
    /** No border or focus ring, for an editor that fills a card. */
    bare?: boolean;
  }
>(function SqlEditor({ value, onChange, onRun, schema, error, rows = 10, className, label = 'SQL query', placeholder, id, bare }, ref) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const charW = useCharWidth(probe);
  const [popup, setPopup] = useState<{ pos: number; explicit: boolean } | null>(null);
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const listRef = useRef<HTMLUListElement>(null);

  const keywordSet = useMemo(() => new Set([...BASE_KEYWORDS, ...(schema?.keywords ?? []).map((k) => k.toLowerCase())]), [schema]);
  const fnSet = useMemo(() => new Set((schema?.functions ?? []).flatMap((f) => [f.name.toLowerCase(), ...(f.aliases ?? []).map((a) => a.toLowerCase())])), [schema]);
  const tokens = useMemo(() => tokenize(value, keywordSet, fnSet), [value, keywordSet, fnSet]);
  const complete = useMemo(() => (popup ? suggestions(value, popup.pos, tokens, schema, popup.explicit) : null), [popup, value, tokens, schema]);
  const lineCount = useMemo(() => value.split('\n').length, [value]);

  useEffect(() => setActive(0), [complete?.from, complete?.items.length]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  useImperativeHandle(
    ref,
    () => ({
      insert: (text: string) => {
        const el = ta.current;
        if (!el) return;
        insertText(el, el.selectionStart, el.selectionEnd, text, onChange);
      },
      focus: () => ta.current?.focus(),
      replaceAll: (text: string) => {
        const el = ta.current;
        if (!el) return onChange(text);
        insertText(el, 0, el.value.length, text, onChange);
      },
      select: (start: number, end: number) => {
        const el = ta.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(start, Math.max(start, end));
        // scroll the line into view: textareas only do this on their own when typing
        const line = el.value.slice(0, start).split('\n').length - 1;
        el.scrollTop = Math.max(0, line * LINE_HEIGHT - el.clientHeight / 2);
      },
    }),
    [onChange],
  );

  const accept = useCallback(
    (s: Suggestion) => {
      const el = ta.current;
      if (!el || !complete) return;
      insertText(el, complete.from, el.selectionStart, s.insert, onChange);
      setPopup(null);
    },
    [complete, onChange],
  );

  const syncScroll = () => {
    const el = ta.current;
    if (!el) return;
    if (pre.current) {
      pre.current.scrollTop = el.scrollTop;
      pre.current.scrollLeft = el.scrollLeft;
    }
    if (gutter.current) gutter.current.scrollTop = el.scrollTop;
    setScroll({ top: el.scrollTop, left: el.scrollLeft });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      setPopup(null);
      onRun?.();
      return;
    }
    if (complete?.items.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = complete.items.length;
        setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % n : (a - 1 + n) % n));
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        accept(complete.items[active] ?? complete.items[0]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPopup(null);
        return;
      }
    }
    if (e.key === ' ' && e.ctrlKey) {
      e.preventDefault();
      setPopup({ pos: e.currentTarget.selectionStart, explicit: true });
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const el = e.currentTarget;
      insertText(el, el.selectionStart, el.selectionEnd, '  ', onChange);
      return;
    }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key) || (popup && ['ArrowUp', 'ArrowDown', 'Escape'].includes(e.key))) setPopup(null);
  };

  const onInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    onChange(e.target.value);
    const ne = e.nativeEvent as InputEvent;
    const pos = e.target.selectionStart;
    if (ne.inputType === 'insertText' && ne.data && /^[A-Za-z0-9_.]$/.test(ne.data)) setPopup({ pos, explicit: false });
    else if (ne.inputType === 'deleteContentBackward' && popup) setPopup({ pos, explicit: popup.explicit });
    else setPopup(null);
  };

  // the overlay: highlighted tokens, with the error span underlined
  const err = error ? errorSpan(value, error.offset, tokens) : null;
  const overlay: ReactNode[] = [];
  for (const t of tokens) {
    const cls = TOKEN_CLASS[t.kind];
    const parts: Array<[number, number, boolean]> =
      err && t.start < err.end && err.start < t.end
        ? ([
            [t.start, Math.max(t.start, err.start), false],
            [Math.max(t.start, err.start), Math.min(t.end, err.end), true],
            [Math.min(t.end, err.end), t.end, false],
          ] as Array<[number, number, boolean]>).filter(([a, b]) => b > a)
        : [[t.start, t.end, false]];
    for (const [a, b, bad] of parts) {
      overlay.push(
        <span key={`${a}-${b}`} className={clsx(cls, bad && 'underline decoration-rose-500 decoration-wavy decoration-[1.5px] underline-offset-[5px]')}>
          {value.slice(a, b)}
        </span>,
      );
    }
  }
  if (err && err.start >= value.length) overlay.push(<span key="eof" className="underline decoration-rose-500 decoration-wavy underline-offset-[5px]">{'  '}</span>);

  let popupStyle: React.CSSProperties | undefined;
  if (complete?.items.length && popup) {
    const before = value.slice(0, complete.from);
    const line = before.split('\n').length - 1;
    const col = before.length - before.lastIndexOf('\n') - 1;
    popupStyle = {
      top: PAD_Y + (line + 1) * LINE_HEIGHT - scroll.top + 2,
      left: Math.max(0, GUTTER + PAD_X + col * charW - scroll.left - 8),
    };
  }

  const textStyle: React.CSSProperties = { lineHeight: `${LINE_HEIGHT}px`, padding: `${PAD_Y}px ${PAD_X}px`, paddingLeft: GUTTER + PAD_X, tabSize: 2 };
  const listId = `${id ?? 'sql'}-completions`;

  return (
    <div
      className={clsx(
        'relative bg-zinc-950',
        bare ? '' : 'rounded-lg border border-zinc-800 focus-within:border-accent-500/60 focus-within:ring-2 focus-within:ring-accent-500/15',
        className,
      )}
    >
      <span ref={probe} aria-hidden className="pointer-events-none invisible absolute font-mono text-[12.5px] whitespace-pre">
        {'MMMMMMMMMMMMMMMMMMMM'}
      </span>
      <div
        ref={gutter}
        aria-hidden
        className={clsx(
          'pointer-events-none absolute inset-y-0 left-0 overflow-hidden border-r border-zinc-800/70 bg-zinc-900/40 text-right font-mono text-[11px] text-zinc-600 select-none',
          !bare && 'rounded-l-lg',
        )}
        style={{ width: GUTTER, paddingTop: PAD_Y, lineHeight: `${LINE_HEIGHT}px` }}
      >
        {Array.from({ length: lineCount + 2 }, (_, i) => (
          <div key={i} className={clsx('pr-2', err && error && i + 1 === value.slice(0, err.start).split('\n').length && 'text-rose-400')}>
            {i < lineCount ? i + 1 : ''}
          </div>
        ))}
      </div>
      <pre
        ref={pre}
        aria-hidden
        className="pointer-events-none absolute inset-0 m-0 overflow-hidden font-mono text-[12.5px] whitespace-pre"
        style={{ ...textStyle, paddingBottom: PAD_Y + 40, paddingRight: PAD_X + 40 }}
      >
        {overlay}
        {'\n '}
      </pre>
      <textarea
        ref={ta}
        id={id}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-autocomplete="list"
        aria-controls={complete?.items.length ? listId : undefined}
        aria-expanded={Boolean(complete?.items.length)}
        role="combobox"
        value={value}
        rows={rows}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        placeholder={placeholder}
        onChange={onInput}
        onKeyDown={onKeyDown}
        onScroll={syncScroll}
        onClick={() => setPopup(null)}
        onBlur={() => setTimeout(() => setPopup(null), 120)}
        className="relative block w-full resize-y overflow-auto bg-transparent font-mono text-[12.5px] whitespace-pre text-transparent caret-zinc-100 outline-none selection:bg-accent-500/35 placeholder:text-zinc-600"
        style={{ ...textStyle, minHeight: rows * LINE_HEIGHT + PAD_Y * 2 }}
      />
      {complete?.items.length && popupStyle ? (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Suggestions"
          className="absolute z-20 max-h-64 w-80 overflow-y-auto rounded-md border border-zinc-700/80 bg-zinc-900/98 py-1 shadow-2xl shadow-black/60"
          style={popupStyle}
        >
          {complete.items.map((s, i) => (
            <li
              key={`${s.kind}:${s.label}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(s);
              }}
              onMouseEnter={() => setActive(i)}
              className={clsx('flex cursor-pointer items-center gap-2 px-2 py-1 text-xs', i === active ? 'bg-accent-500/15 text-zinc-50' : 'text-zinc-300')}
            >
              <span className={clsx('flex size-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold', KIND_TAG[s.kind].cls)}>{KIND_TAG[s.kind].tag}</span>
              <span className="truncate font-mono">{s.label}</span>
              {s.detail && <span className="ml-auto truncate pl-2 text-[10px] text-zinc-500">{s.detail}</span>}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});
