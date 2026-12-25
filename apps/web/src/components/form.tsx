import { clsx } from 'clsx';
import { Check, ChevronDown, Plus, Search, X } from 'lucide-react';
import {
  forwardRef,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { useEscapeLayer } from '../lib/escape';
import { PANEL_CLASS, useAnchoredPanel } from './panel';

export const inputClass =
  'min-w-0 w-full rounded-md border border-zinc-600/70 bg-zinc-950/60 px-2.5 text-[13px] text-zinc-100 placeholder:text-zinc-600 transition-colors hover:border-zinc-500 focus:border-accent-400 focus:outline-none focus:ring-2 focus:ring-accent-400/25 disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-rose-500';

/** Adds the caller's classes to a base that spans the full width, unless they set a width themselves. */
const sized = (base: string, className?: string) => (/(?:^|\s)w-/.test(className ?? '') ? base.replace(/\bw-full /, '') : base);

const FIELD_CONTROLS = 'input:not([type=hidden]), select, textarea, [role=switch], [role=combobox]';

export function Field({
  label,
  hint,
  error,
  required,
  children,
  className,
  htmlFor,
  aside,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
  aside?: ReactNode;
}) {
  const labelId = useId();
  const box = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  // Most callers don't pass htmlFor, so name the field's first unnamed control (not one in a nested field) after the label.
  useEffect(() => {
    const root = box.current;
    if (htmlFor || !label || !root) return;
    const controls = [...root.querySelectorAll<HTMLElement>(FIELD_CONTROLS)].filter((el) => el.closest('[data-field-box]') === root && !head.current?.contains(el));
    if (controls.some((el) => el.getAttribute('aria-labelledby') === labelId)) return;
    const control = controls.find((el) => !el.hasAttribute('aria-labelledby') && !el.hasAttribute('aria-label') && !(el as HTMLInputElement).labels?.length);
    control?.setAttribute('aria-labelledby', labelId);
  });
  return (
    <div ref={box} data-field-box="" className={clsx('flex min-w-0 flex-col gap-1.5', className)}>
      {(label || aside) && (
        <div ref={head} className="flex items-center justify-between gap-2">
          {label && (
            <label id={labelId} htmlFor={htmlFor} className="text-xs font-medium text-zinc-300">
              {label}
              {required && <span className="ml-0.5 text-rose-400">*</span>}
            </label>
          )}
          {aside}
        </div>
      )}
      {children}
      {error ? <p className="text-xs text-rose-400">{error}</p> : hint ? <p className="text-xs leading-relaxed text-zinc-500">{hint}</p> : null}
    </div>
  );
}

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  leading?: ReactNode;
  trailing?: ReactNode;
  inputSize?: 'sm' | 'md';
  mono?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ leading, trailing, className, inputSize = 'md', mono, ...rest }, ref) {
  const h = inputSize === 'sm' ? 'h-7 text-xs' : 'h-8';
  if (!leading && !trailing) return <input ref={ref} className={clsx(sized(inputClass, className), h, mono && 'font-mono text-xs', className)} {...rest} />;
  return (
    <div className={clsx('relative flex items-center', className)}>
      {leading && <span className="pointer-events-none absolute left-2.5 flex text-zinc-500 [&_svg]:size-3.5">{leading}</span>}
      <input ref={ref} className={clsx(inputClass, h, mono && 'font-mono text-xs', leading && 'pl-8', trailing && 'pr-8')} {...rest} />
      {trailing && <span className="absolute right-2 flex text-zinc-500 [&_svg]:size-3.5">{trailing}</span>}
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }>(function Textarea(
  { className, mono, rows = 3, ...rest },
  ref,
) {
  return <textarea ref={ref} rows={rows} className={clsx(sized(inputClass, className), 'py-2 leading-relaxed', mono && 'font-mono text-xs', className)} {...rest} />;
});

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export const Select = forwardRef<
  HTMLSelectElement,
  Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> & { options?: SelectOption[]; placeholder?: string; inputSize?: 'sm' | 'md' }
>(function Select({ options, placeholder, className, children, inputSize = 'md', ...rest }, ref) {
  return (
    <div className={clsx('relative', className)}>
      <select
        ref={ref}
        className={clsx(inputClass, inputSize === 'sm' ? 'h-7 text-xs' : 'h-8', 'cursor-pointer appearance-none pr-8')}
        {...rest}
      >
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options?.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-zinc-500" />
    </div>
  );
});

export function NumberInput({
  value,
  onChange,
  min,
  max,
  step,
  placeholder,
  suffix,
  disabled,
  className,
  id,
  inputSize,
}: {
  value: number | null | undefined;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  suffix?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
  inputSize?: 'sm' | 'md';
}) {
  // An empty field that says "Never" or "Same as interval" has no unit to show.
  const unit = value === null || value === undefined ? (!placeholder || /^[\d.]/.test(placeholder)) && suffix : suffix;
  return (
    <div className={clsx('relative flex items-center', className)}>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        value={value ?? ''}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        disabled={disabled}
        inputSize={inputSize}
        className={clsx('tabular', unit && 'pr-12')}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === '') return onChange(null);
          const n = Number(raw);
          if (Number.isFinite(n)) onChange(n);
        }}
      />
      {unit && <span className="pointer-events-none absolute right-2.5 text-xs text-zinc-500">{unit}</span>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled,
  size = 'md',
  className,
  ariaLabel = 'Enabled',
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  /** Names a switch without a label of its own. */
  ariaLabel?: string;
}) {
  const id = useId();
  const sw = (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label ? undefined : ariaLabel}
      title={label ? undefined : `${ariaLabel}: ${checked ? 'on' : 'off'}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={clsx(
        'focus-ring relative inline-flex shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-4 w-7' : 'h-5 w-9',
        checked ? 'border-accent-500/50 bg-accent-600' : 'border-zinc-700 bg-zinc-800',
      )}
    >
      <span
        className={clsx(
          'inline-block rounded-full bg-white shadow transition-transform',
          size === 'sm' ? 'size-3' : 'size-4',
          checked ? (size === 'sm' ? 'translate-x-3.5' : 'translate-x-[18px]') : 'translate-x-0.5',
        )}
      />
    </button>
  );
  if (!label) return sw;
  return (
    <div className={clsx('flex items-start gap-3', className)}>
      <div className="pt-0.5">{sw}</div>
      <label htmlFor={id} className="min-w-0 cursor-pointer select-none">
        <div className="text-[13px] text-zinc-200">{label}</div>
        {description && <div className="mt-0.5 text-xs text-zinc-500">{description}</div>}
      </label>
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  indeterminate,
  disabled,
  className,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  indeterminate?: boolean;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);
  return (
    <label className={clsx('inline-flex cursor-pointer items-center gap-2 select-none', disabled && 'cursor-not-allowed opacity-60', className)}>
      <input
        ref={ref}
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        onClick={(e) => e.stopPropagation()}
        className="focus-ring size-3.5 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-[var(--color-accent-500)]"
      />
      {label && <span className="text-[13px] text-zinc-300">{label}</span>}
    </label>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className,
}: {
  /** `title` names an option that only shows an icon. */
  options: Array<{ value: T; label?: ReactNode; icon?: ReactNode; title?: string; count?: number }>;
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <div className={clsx('inline-flex w-fit max-w-full flex-wrap rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          title={o.title}
          aria-label={o.label ? undefined : o.title}
          onClick={() => onChange(o.value)}
          className={clsx(
            'focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors [&_svg]:size-3.5',
            size === 'sm' ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-xs',
            value === o.value ? 'bg-zinc-800 text-zinc-100 shadow-sm shadow-black/40' : 'text-zinc-500 hover:text-zinc-200',
          )}
        >
          {o.icon}
          {o.label}
          {o.count !== undefined && (
            <span className={clsx('tabular rounded px-1 text-[10px]', value === o.value ? 'bg-zinc-700 text-zinc-200' : 'bg-zinc-800/80 text-zinc-500')}>
              {o.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function SearchInput({
  value,
  onChange,
  placeholder = 'Search…',
  className,
  autoFocus,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  ariaLabel?: string;
}) {
  return (
    <Input
      leading={<Search />}
      trailing={
        value ? (
          <button type="button" aria-label="Clear search" className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={() => onChange('')}>
            <X className="size-3.5" />
          </button>
        ) : undefined
      }
      value={value}
      autoFocus={autoFocus}
      placeholder={placeholder}
      aria-label={ariaLabel ?? placeholder.replace(/[….\s]+$/, '')}
      onChange={(e) => onChange(e.target.value)}
      className={clsx('w-full', !/(?:^|\s)(?:sm:)?w-/.test(className ?? '') && 'sm:w-64', className)}
    />
  );
}

export interface MultiOption {
  value: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  group?: string;
}

/** Searchable multi-select rendered as chips. */
export function MultiSelect({
  options,
  value,
  onChange,
  placeholder = 'Select…',
  emptyText = 'No options',
  disabled,
  single,
  hideValues,
  className,
}: {
  options: MultiOption[];
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  /** Behave like a searchable single select. */
  single?: boolean;
  /** Keep showing the placeholder because the caller renders the selection itself. */
  hideValues?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panel = useAnchoredPanel(open, { matchWidth: true });

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    setTimeout(() => searchRef.current?.focus(), 0);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const dismiss = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  useEscapeLayer(open, dismiss);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? options.filter((o) => o.label.toLowerCase().includes(s) || o.hint?.toLowerCase().includes(s) || o.value.toLowerCase() === s) : options;
  }, [options, q]);

  const byValue = useMemo(() => new Map(options.map((o) => [o.value, o])), [options]);

  const toggle = (v: string) => {
    if (single) {
      onChange(value.includes(v) ? [] : [v]);
      dismiss();
      setQ('');
      return;
    }
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(filtered.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = filtered[active];
      if (o) toggle(o.value);
    }
  };

  return (
    <div ref={root} className={clsx('relative', className)}>
      <div
        ref={triggerRef}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={clsx(
          inputClass,
          'flex min-h-8 cursor-pointer flex-wrap items-center gap-1 py-1 pr-7',
          disabled && 'pointer-events-none opacity-60',
          open && 'border-accent-500/70 ring-2 ring-accent-500/20',
        )}
      >
        {(hideValues || value.length === 0) && <span className="text-zinc-600">{placeholder}</span>}
        {!hideValues && value.map((v) => {
          const o = byValue.get(v);
          return single ? (
            <span key={v} className="flex items-center gap-1.5 truncate text-zinc-100">
              {o?.icon}
              {o?.label ?? v}
            </span>
          ) : (
            <span key={v} className="inline-flex h-5 max-w-full items-center gap-1 rounded bg-zinc-800 pr-0.5 pl-1.5 text-[11px] text-zinc-200 ring-1 ring-zinc-700/60">
              {o?.icon}
              <span className="truncate">{o?.label ?? v}</span>
              <button
                type="button"
                aria-label={`Remove ${o?.label ?? v}`}
                disabled={disabled}
                className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(value.filter((x) => x !== v));
                }}
              >
                <X className="size-3" />
              </button>
            </span>
          );
        })}
        <ChevronDown className="pointer-events-none absolute top-2 right-2.5 size-3.5 text-zinc-500" />
      </div>
      {open && (
        <div ref={panel} className={PANEL_CLASS}>
          <div className="border-b border-zinc-800 p-1.5">
            <input
              ref={searchRef}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKey}
              placeholder="Search…"
              className="h-7 w-full rounded bg-zinc-950/70 px-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
          </div>
          <ul role="listbox" className="max-h-64 overflow-y-auto p-1">
            {filtered.length === 0 && <li className="px-2 py-3 text-center text-xs text-zinc-500">{emptyText}</li>}
            {filtered.map((o, i) => {
              const selected = value.includes(o.value);
              const showGroup = o.group && (i === 0 || filtered[i - 1]?.group !== o.group);
              return (
                <li key={o.value}>
                  {showGroup && <div className="px-2 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{o.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => toggle(o.value)}
                    className={clsx(
                      'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
                      i === active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300',
                    )}
                  >
                    <span
                      className={clsx(
                        'flex size-3.5 shrink-0 items-center justify-center rounded border',
                        selected ? 'border-accent-500 bg-accent-600 text-white' : 'border-zinc-600',
                        single && 'rounded-full',
                      )}
                    >
                      {selected && <Check className="size-2.5" strokeWidth={3} />}
                    </span>
                    {o.icon}
                    <span className="min-w-0 flex-1 truncate">{o.label}</span>
                    {o.hint && <span className="shrink-0 truncate text-[11px] text-zinc-500">{o.hint}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          {!single && value.length > 0 && (
            <div className="flex items-center justify-between border-t border-zinc-800 px-2 py-1.5 text-[11px] text-zinc-500">
              <span>{value.length} selected</span>
              <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => onChange([])}>
                Clear
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const tagDrafts = new Set<string>();
const tagDraftListeners = new Set<() => void>();
function setTagDraft(id: string, typing: boolean) {
  if (tagDrafts.has(id) === typing) return;
  if (typing) tagDrafts.add(id);
  else tagDrafts.delete(id);
  for (const listener of tagDraftListeners) listener();
}
function onTagDraft(listener: () => void) {
  tagDraftListeners.add(listener);
  return () => void tagDraftListeners.delete(listener);
}

/**
 * True while someone has typed a tag without adding it. A Save button that waits for changes must be
 * enabled then: pressing it adds the tag first, and the same press saves.
 */
export function useTagDraft(): boolean {
  return useSyncExternalStore(onTagDraft, () => tagDrafts.size > 0);
}

/** Free-form tags as chips; Enter or comma adds a tag. */
export function TagInput({
  value,
  onChange,
  placeholder = 'Add tag…',
  suggestions = [],
  max = 30,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  suggestions?: string[];
  max?: number;
}) {
  const [draft, setDraft] = useState('');
  const listId = useId();
  const typing = draft.trim() !== '';
  useEffect(() => {
    setTagDraft(listId, typing);
    return () => setTagDraft(listId, false);
  }, [listId, typing]);
  const add = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const next = [...new Set([...value, ...parts])];
    if (next.length > value.length) onChange(next.slice(0, max));
    setDraft(next.slice(max).join(', '));
  };
  return (
    <div className={clsx(inputClass, 'flex min-h-8 flex-wrap items-center gap-1 py-1 focus-within:border-accent-500/70 focus-within:ring-2 focus-within:ring-accent-500/20')}>
      {value.map((t) => (
        <span key={t} className="inline-flex h-5 max-w-full items-center gap-1 rounded bg-accent-500/15 pr-0.5 pl-1.5 text-[11px] text-accent-200 ring-1 ring-accent-500/25">
          <span className="truncate" title={t}>
            {t}
          </span>
          <button
            type="button"
            aria-label={`Remove ${t}`}
            className="cursor-pointer rounded p-0.5 hover:bg-accent-500/20"
            onClick={() => onChange(value.filter((x) => x !== t))}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input
        value={draft}
        list={suggestions.length ? listId : undefined}
        onChange={(e) => {
          if (e.target.value.endsWith(',')) add(e.target.value);
          else setDraft(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            add(draft);
          } else if (e.key === 'Backspace' && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => add(draft)}
        placeholder={value.length ? '' : placeholder}
        className="h-6 min-w-24 flex-1 bg-transparent text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions
            .filter((s) => !value.includes(s))
            .map((s) => (
              <option key={s} value={s} />
            ))}
        </datalist>
      )}
    </div>
  );
}

interface KvRow {
  k: string;
  v: string;
}

/** Edits a string → string map (headers, variables). Remount with a new `key` to reset. */
export function KeyValueEditor({
  value,
  onChange,
  keyPlaceholder = 'Name',
  valuePlaceholder = 'Value',
  addLabel = 'Add',
}: {
  value: Record<string, string> | undefined;
  onChange: (v: Record<string, string>) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
}) {
  const [rows, setRows] = useState<KvRow[]>(() => Object.entries(value ?? {}).map(([k, v]) => ({ k, v })));
  const commit = (next: KvRow[]) => {
    setRows(next);
    const out: Record<string, string> = {};
    for (const r of next) if (r.k.trim()) out[r.k.trim()] = r.v;
    onChange(out);
  };
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input inputSize="sm" mono value={r.k} placeholder={keyPlaceholder} onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} className="min-w-0 basis-2/5" />
          <Input inputSize="sm" mono value={r.v} placeholder={valuePlaceholder} onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} className="min-w-0 flex-1" />
          <button
            type="button"
            aria-label="Remove row"
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            onClick={() => commit(rows.filter((_, j) => j !== i))}
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => setRows([...rows, { k: '', v: '' }])}
        className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs text-accent-300 hover:text-accent-200"
      >
        <Plus className="size-3.5" />
        {addLabel}
      </button>
    </div>
  );
}

/** Fields side by side where the form itself, not the window, is wide enough for them. */
export function FormGrid({ children, cols = 2, className }: { children: ReactNode; cols?: 1 | 2 | 3 | 4; className?: string }) {
  const c = { 1: '', 2: '@sm:grid-cols-2', 3: '@md:grid-cols-3', 4: '@sm:grid-cols-2 @2xl:grid-cols-4' }[cols];
  return (
    <div className={clsx('@container', className)}>
      <div className={clsx('grid grid-cols-1 gap-4', c)}>{children}</div>
    </div>
  );
}

export function FormSection({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="@container border-t border-zinc-800/70 py-6 first:border-t-0 first:pt-0">
      <div className="grid grid-cols-1 gap-x-8 gap-y-4 @3xl:grid-cols-[220px_minmax(0,1fr)]">
        <div>
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-1 text-xs leading-relaxed text-zinc-500">{description}</p>}
        </div>
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
      </div>
    </section>
  );
}
