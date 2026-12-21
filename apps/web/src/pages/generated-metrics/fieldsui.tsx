// Field-aware inputs for the generated metric editor: a filter query box that completes field names
// and values from recent events, and a group-by picker.
import clsx from 'clsx';
import { Plus, Search, X } from 'lucide-react';
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { genMetricTagKey, type GenMetricFieldSuggestion } from '@shared/genmetrics';
import { formatSearchValue } from '@shared/search';
import { Input, inputClass } from '../../components/form';

interface Item {
  key: string;
  insert: string;
  label: string;
  meta?: string;
  hint?: ReactNode;
}

type Ctx = { mode: 'field'; start: number; end: number; partial: string } | { mode: 'value'; field: string; start: number; end: number; partial: string };

const STOP = /[\s()]/;
const VALUE_GROUP = /([@A-Za-z_][\w.@\-/]*):\(([^()]*)$/;

/** What the word under the cursor is: a field name being typed, or the value of `field:`. */
function tokenAt(text: string, cursor: number): Ctx {
  let start = cursor;
  while (start > 0 && !STOP.test(text[start - 1]!)) start--;
  let end = cursor;
  while (end < text.length && !STOP.test(text[end]!)) end++;
  let raw = text.slice(start, cursor);
  const group = VALUE_GROUP.exec(text.slice(0, start));
  if (group) return { mode: 'value', field: group[1]!, start, end, partial: raw };
  if (raw.startsWith('-')) {
    start++;
    raw = raw.slice(1);
  }
  const colon = raw.indexOf(':');
  if (colon < 0) return { mode: 'field', start, end, partial: raw };
  return { mode: 'value', field: raw.slice(0, colon), start: start + colon + 1, end, partial: raw.slice(colon + 1) };
}

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '');

function fieldItem(f: GenMetricFieldSuggestion, sampled: number): Item {
  const sample = f.values
    .slice(0, 3)
    .map((v) => v.value)
    .join(', ');
  return {
    key: f.field,
    insert: `${f.field}:`,
    label: f.field,
    meta: f.kind === 'reserved' ? 'field' : f.kind,
    hint: (
      <>
        {sampled > 0 && <span className="tabular-nums">{pct(f.present, sampled)}</span>}
        {sample && <span className="truncate text-zinc-600">{sample}</span>}
      </>
    ),
  };
}

function rank<T>(rows: T[], text: (r: T) => string, partial: string): T[] {
  const p = partial.toLowerCase();
  const hits = rows.filter((r) => text(r).toLowerCase().includes(p));
  return [...hits.filter((r) => text(r).toLowerCase().startsWith(p)), ...hits.filter((r) => !text(r).toLowerCase().startsWith(p))];
}

function suggest(ctx: Ctx, fields: GenMetricFieldSuggestion[], sampled: number): Item[] {
  if (ctx.mode === 'field') {
    if (/^(AND|OR|NOT)$/.test(ctx.partial)) return [];
    return rank(fields, (f) => f.field, ctx.partial)
      .slice(0, 8)
      .map((f) => fieldItem(f, sampled));
  }
  const info = fields.find((f) => f.field === ctx.field);
  if (!info) return [];
  const partial = ctx.partial.replace(/^"/, '').replace(/"$/, '');
  return rank(info.values, (v) => v.value, partial)
    .slice(0, 8)
    .map((v) => ({ key: v.value, insert: `${formatSearchValue(v.value)} `, label: v.value, hint: <span className="tabular-nums">{pct(v.count, sampled)}</span> }));
}

function Dropdown({ items, active, onPick, onHover, footer }: { items: Item[]; active: number; onPick: (i: Item) => void; onHover: (i: number) => void; footer?: ReactNode }) {
  return (
    <div role="listbox" className="absolute top-full right-0 left-0 z-30 mt-1 max-h-72 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 p-1 shadow-xl shadow-black/50">
      {items.map((it, i) => (
        <button
          key={it.key}
          type="button"
          role="option"
          aria-selected={i === active}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(it)}
          className={clsx(
            'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs',
            i === active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-800/60',
          )}
        >
          <span className="truncate font-mono">{it.label}</span>
          {it.meta && <span className="shrink-0 rounded bg-zinc-800 px-1 text-[10px] text-zinc-500">{it.meta}</span>}
          <span className="ml-auto flex min-w-0 items-center gap-2 text-[11px] text-zinc-500">{it.hint}</span>
        </button>
      ))}
      {footer && <div className="border-t border-zinc-800 px-2 pt-1.5 pb-1 text-[10px] text-zinc-600">{footer}</div>}
    </div>
  );
}

/** Keyboard handling shared by the two comboboxes; returns true when the key was consumed. */
function navigate(e: KeyboardEvent, open: boolean, count: number, active: number, setActive: (n: number) => void): boolean {
  if (!open || !count) return false;
  if (e.key === 'ArrowDown') setActive((active + 1) % count);
  else if (e.key === 'ArrowUp') setActive((active - 1 + count) % count);
  else return false;
  e.preventDefault();
  return true;
}

/** The filter query: search syntax with field and value completion from recent events. */
export function QueryBox({
  id,
  value,
  onChange,
  fields,
  sampled,
  placeholder,
  invalid,
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  fields: GenMetricFieldSuggestion[];
  sampled: number;
  placeholder?: string;
  invalid?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [cursor, setCursor] = useState(value.length);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const ctx = useMemo(() => tokenAt(value, Math.min(cursor, value.length)), [value, cursor]);
  const items = useMemo(() => suggest(ctx, fields, sampled), [ctx, fields, sampled]);
  const open = focused && !dismissed && items.length > 0;
  const sel = Math.min(active, Math.max(0, items.length - 1));

  const track = () => setCursor(ref.current?.selectionStart ?? value.length);
  const pick = (it: Item) => {
    const next = value.slice(0, ctx.start) + it.insert + value.slice(ctx.end).replace(/^\s+/, it.insert.endsWith(' ') ? '' : ' ');
    const pos = ctx.start + it.insert.length;
    onChange(next);
    setCursor(pos);
    setActive(0);
    setDismissed(false);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(pos, pos);
    });
  };

  return (
    <div className="relative">
      <Input
        ref={ref}
        id={id}
        mono
        leading={<Search />}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          onChange(e.target.value);
          setCursor(e.target.selectionStart ?? e.target.value.length);
          setActive(0);
          setDismissed(false);
        }}
        onFocus={() => {
          setFocused(true);
          setDismissed(false);
          track();
        }}
        onBlur={() => setFocused(false)}
        onClick={track}
        onKeyUp={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') track();
        }}
        onKeyDown={(e) => {
          if (navigate(e, open, items.length, sel, setActive)) return;
          if (e.key === 'Escape' && open) {
            e.preventDefault();
            setDismissed(true);
          } else if ((e.key === 'Enter' || e.key === 'Tab') && open) {
            e.preventDefault();
            pick(items[sel]!);
          } else if (e.key === 'Enter') {
            e.preventDefault();
          }
        }}
      />
      {open && (
        <Dropdown
          items={items}
          active={sel}
          onPick={pick}
          onHover={setActive}
          footer={ctx.mode === 'field' ? 'Fields seen in recent events · ↑↓ to move, Tab or Enter to insert, Esc to close' : `Top values of ${ctx.field} in recent events`}
        />
      )}
    </div>
  );
}

/** Group-by fields as chips, with suggestions from recent events and free entry. */
export function GroupByPicker({
  value,
  onChange,
  fields,
  sampled,
  max,
  disabled,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  fields: GenMetricFieldSuggestion[];
  sampled: number;
  max: number;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [draft, setDraft] = useState('');
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const full = value.length >= max;
  const items = useMemo(() => {
    const typed = draft.trim();
    const rows: Item[] = rank(
      fields.filter((f) => !value.includes(f.field)),
      (f) => f.field,
      typed,
    )
      .slice(0, 10)
      .map((f) => {
        const distinct = f.values.length >= 8 ? '8+ values' : `${f.values.length} value${f.values.length === 1 ? '' : 's'}`;
        return { ...fieldItem(f, sampled), hint: <span className="tabular-nums">{distinct}</span> };
      });
    if (typed && !value.includes(typed) && !rows.some((r) => r.label === typed)) {
      rows.push({ key: `custom:${typed}`, insert: typed, label: typed, meta: 'not seen recently', hint: <span>Add anyway</span> });
    }
    return rows;
  }, [fields, value, draft, sampled]);
  const open = focused && !dismissed && !full && !disabled && items.length > 0;
  const sel = Math.min(active, Math.max(0, items.length - 1));
  const add = (field: string) => {
    const f = field.trim();
    setDraft('');
    setActive(0);
    if (f && !full && !value.includes(f)) onChange([...value, f]);
  };

  return (
    <div className="relative">
      <div
        className={clsx(inputClass, 'flex min-h-8 cursor-text flex-wrap items-center gap-1 py-1', disabled && 'opacity-60')}
        onClick={() => ref.current?.focus()}
      >
        {value.map((f) => {
          const key = genMetricTagKey(f);
          return (
            <span key={f} className="inline-flex h-5 items-center gap-1 rounded bg-accent-500/15 pr-0.5 pl-1.5 font-mono text-[11px] text-accent-200 ring-1 ring-accent-500/25">
              {f}
              {key !== f && <span className="text-accent-200/50">→ {key}</span>}
              {!disabled && (
                <button
                  type="button"
                  aria-label={`Remove ${f}`}
                  className="cursor-pointer rounded p-0.5 hover:bg-accent-500/20"
                  onClick={(e) => {
                    e.stopPropagation();
                    onChange(value.filter((x) => x !== f));
                  }}
                >
                  <X className="size-3" />
                </button>
              )}
            </span>
          );
        })}
        {!full && !disabled && (
          <span className="flex min-w-32 flex-1 items-center gap-1">
            {!value.length && <Plus className="size-3.5 text-zinc-600" />}
            <input
              ref={ref}
              value={draft}
              aria-controls={listId}
              aria-label="Add a group-by field"
              spellCheck={false}
              autoComplete="off"
              placeholder={value.length ? 'Add field…' : 'Add a field such as service or @http.status_code'}
              className="h-6 w-full bg-transparent font-mono text-[12px] text-zinc-100 placeholder:font-sans placeholder:text-zinc-600 focus:outline-none"
              onFocus={() => {
                setFocused(true);
                setDismissed(false);
              }}
              onBlur={() => {
                setFocused(false);
                if (draft.trim()) add(draft);
              }}
              onChange={(e) => {
                setDraft(e.target.value.replace(/[\s,]/g, ''));
                setActive(0);
                setDismissed(false);
              }}
              onKeyDown={(e) => {
                if (navigate(e, open, items.length, sel, setActive)) return;
                if (e.key === 'Enter' || e.key === 'Tab' || e.key === ',') {
                  if (open) {
                    e.preventDefault();
                    add(items[sel]!.label);
                  } else if (draft.trim()) {
                    e.preventDefault();
                    add(draft);
                  } else if (e.key === 'Enter') e.preventDefault();
                } else if (e.key === 'Backspace' && !draft && value.length) {
                  onChange(value.slice(0, -1));
                } else if (e.key === 'Escape' && open) {
                  e.preventDefault();
                  setDismissed(true);
                }
              }}
            />
          </span>
        )}
        {full && <span className="px-1 text-[11px] text-zinc-500">Up to {max} fields</span>}
      </div>
      {open && (
        <div id={listId}>
          <Dropdown items={items} active={sel} onPick={(it) => add(it.label)} onHover={setActive} footer="Each distinct combination of values becomes a series · ↑↓ to move, Enter to add" />
        </div>
      )}
    </div>
  );
}
