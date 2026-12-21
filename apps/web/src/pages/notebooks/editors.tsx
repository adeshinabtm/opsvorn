// Cell editing: the cell picker (slash menu and "+" inserter), the inline Markdown editor, the
// editor dialog for notebook-only cell types and the per-cell time range.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import { CalendarClock, Check, ImagePlus, Link2, Search, Upload } from 'lucide-react';
import { CHANGE_EVENT_KINDS, type ChangeEventKind } from '@shared/insights';
import { autoCellTitle, CELL_META, CELL_TYPES, NOTEBOOK_LIMITS, type Cell, type CellOf, type CellType, type NotebookTime } from '@shared/notebooks';
import { Field, Input, MultiSelect, NumberInput, SearchInput, SegmentedControl, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { RelativeTime } from '../../components/data';
import { AlertStatusBadge, SeverityBadge } from '../../components/status';
import { relativeRangeLabel, TIME_PRESETS, parseRelativeRange } from '../../components/timerange';
import { Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatBytes, fromLocalInput, toLocalInput } from '../../lib/format';
import { useAlerts, useDebounced } from '../../lib/hooks';
import { eventKindLabel } from '../events/api';
import { useIncidentList } from '../incidents/api';
import { SeverityChip, StateBadge } from '../incidents/common';
import { CellContent, type CellRenderCtx } from './cells';
import { CELL_ICONS, dataUriBytes, imageToDataUri, timeLabel } from './lib';

// ---------------------------------------------------------------- cell picker

const GROUP_ORDER = ['Text', 'Graphs', 'Telemetry', 'Reliability', 'Media'] as const;

/** Cell types matching a slash-menu or inserter search, in menu order. */
export function matchCellTypes(query: string): CellType[] {
  const t = query.trim().toLowerCase();
  const hits = CELL_TYPES.filter((type) => {
    if (!t) return true;
    const m = CELL_META[type];
    return [m.label, m.description, type.replace(/_/g, ' '), ...m.keywords].some((s) => s.toLowerCase().includes(t));
  });
  return GROUP_ORDER.flatMap((g) => hits.filter((type) => CELL_META[type].group === g));
}

/** Arrow keys, Enter and Tab over a list of options. */
export function useListKeys<T>(items: T[], onPick: (item: T) => void) {
  const [active, setActive] = useState(0);
  useEffect(() => setActive((a) => Math.min(a, Math.max(0, items.length - 1))), [items.length]);
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!items.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      onPick(items[Math.min(active, items.length - 1)]!);
      return true;
    }
    return false;
  };
  return { active, setActive, onKeyDown };
}

export function CellTypeList({ types, active, onActive, onPick }: { types: CellType[]; active: number; onActive: (i: number) => void; onPick: (t: CellType) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  if (!types.length) return <div className="px-3 py-4 text-center text-xs text-zinc-500">No cell type matches</div>;
  let i = -1;
  return (
    <div ref={list} role="listbox" className="max-h-80 overflow-y-auto py-1" onMouseDown={(e) => e.preventDefault()}>
      {GROUP_ORDER.map((g) => {
        const inGroup = types.filter((t) => CELL_META[t].group === g);
        if (!inGroup.length) return null;
        return (
          <div key={g}>
            <div className="px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">{g}</div>
            {inGroup.map((t) => {
              const n = ++i;
              const Icon = CELL_ICONS[t];
              return (
                <button
                  key={t}
                  type="button"
                  role="option"
                  aria-selected={n === active}
                  data-active={n === active}
                  onMouseEnter={() => onActive(n)}
                  onClick={() => onPick(t)}
                  className={clsx('flex w-full cursor-pointer items-center gap-2.5 px-3 py-1.5 text-left', n === active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300')}
                >
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-700/70 bg-zinc-900 text-zinc-300">
                    <Icon className="size-3.5" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium">{CELL_META[t].label}</span>
                    <span className="block truncate text-[11px] text-zinc-500">{CELL_META[t].description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/** The "+" inserter's searchable list. */
export function CellPicker({ onPick }: { onPick: (t: CellType) => void }) {
  const [q, setQ] = useState('');
  const types = useMemo(() => matchCellTypes(q), [q]);
  const keys = useListKeys(types, onPick);
  return (
    <div className="-m-1.5">
      <div className="border-b border-zinc-800 p-1.5">
        <Input inputSize="sm" autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => keys.onKeyDown(e)} placeholder="Search cell types…" leading={<Search />} />
      </div>
      <CellTypeList types={types} active={keys.active} onActive={keys.setActive} onPick={onPick} />
    </div>
  );
}

// ---------------------------------------------------------------- Markdown editor

/**
 * The inline editor of a Markdown cell. Typing "/" at the start of an empty line opens the slash
 * menu; picking a type splits the text there (`before`, the new cell, `after`).
 */
export function MarkdownEditor({
  value,
  onChange,
  onDone,
  onSlash,
}: {
  value: string;
  onChange: (text: string) => void;
  onDone: () => void;
  onSlash: (type: CellType, before: string, after: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [slash, setSlash] = useState<{ start: number; end: number; query: string } | null>(null);
  const types = useMemo(() => (slash ? matchCellTypes(slash.query) : []), [slash]);
  const pick = (type: CellType) => {
    if (!slash) return;
    const before = value.slice(0, slash.start).replace(/\n$/, '');
    const after = value.slice(slash.end).replace(/^\n/, '');
    setSlash(null);
    onSlash(type, before, after);
  };
  const keys = useListKeys(types, pick);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const detect = (text: string, caret: number) => {
    const start = text.lastIndexOf('\n', caret - 1) + 1;
    let end = text.indexOf('\n', caret);
    if (end < 0) end = text.length;
    const m = /^\/([a-z ]{0,24})$/i.exec(text.slice(start, end));
    setSlash(m && caret === end ? { start, end, query: m[1]! } : null);
  };

  return (
    <div className="relative">
      <textarea
        ref={ref}
        value={value}
        spellCheck
        onChange={(e) => {
          onChange(e.target.value.slice(0, NOTEBOOK_LIMITS.markdown));
          detect(e.target.value, e.target.selectionStart);
        }}
        onSelect={(e) => {
          const el = e.currentTarget;
          if (slash) detect(el.value, el.selectionStart);
        }}
        onKeyDown={(e) => {
          if (slash) {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setSlash(null);
              return;
            }
            if (keys.onKeyDown(e)) return;
          }
          if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            e.stopPropagation();
            onDone();
          }
        }}
        onBlur={() => {
          setSlash(null);
          onDone();
        }}
        placeholder="Write Markdown: # for headings, - for lists, > [!NOTE] for callouts. Type / to add a graph, logs, traces…"
        className="block w-full resize-none overflow-hidden rounded-md border border-accent-500/40 bg-zinc-950/60 px-3 py-2 font-mono text-[13px] leading-6 text-zinc-100 ring-2 ring-accent-500/15 outline-none placeholder:text-zinc-600"
      />
      {slash && (
        <div className="absolute top-full left-0 z-30 mt-1 w-80 overflow-hidden rounded-lg border border-zinc-700/80 bg-zinc-900 shadow-xl shadow-black/50">
          <div className="border-b border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-500">
            Insert a cell {slash.query && <span className="text-zinc-300">· “{slash.query}”</span>}
          </div>
          <CellTypeList types={types} active={keys.active} onActive={keys.setActive} onPick={pick} />
        </div>
      )}
      <div className="mt-1 flex justify-end gap-3 text-[11px] text-zinc-600">
        <span>Markdown</span>
        <span>/ inserts a cell</span>
        <span>Esc to finish</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- cell editor dialog

export type OwnCell = CellOf<'trace_list'> | CellOf<'event_stream'> | CellOf<'alert'> | CellOf<'incident'> | CellOf<'image'>;
export const isOwnEditorCell = (c: Cell): c is OwnCell => c.type === 'trace_list' || c.type === 'event_stream' || c.type === 'alert' || c.type === 'incident' || c.type === 'image';

const cellReady = (c: OwnCell) => (c.type === 'alert' ? c.options.alertId > 0 : c.type === 'incident' ? Boolean(c.options.incidentId) : c.type === 'image' ? Boolean(c.options.src) : true);

/** Editor for the cell types dashboards don't have (graph and list cells use the widget editor). */
export function CellEditor({ cell, isNew, ctx, onClose, onSave }: { cell: OwnCell; isNew: boolean; ctx: CellRenderCtx; onClose: () => void; onSave: (c: OwnCell) => void }) {
  const [draft, setDraft] = useState<OwnCell>(cell);
  const preview = useDebounced(draft, 400);
  const Icon = CELL_ICONS[cell.type];
  const set = <T extends OwnCell>(patch: Partial<T['options']>) => setDraft((d) => ({ ...d, options: { ...d.options, ...patch } }) as OwnCell);
  const ready = cellReady(draft);
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Icon />}
      title={`${isNew ? 'Add' : 'Edit'} ${CELL_META[cell.type].label.toLowerCase()}`}
      description={CELL_META[cell.type].description}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ready} onClick={() => onSave({ ...draft, title: draft.title.trim() } as OwnCell)}>
            {isNew ? 'Add cell' : 'Save cell'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Title" hint={draft.type === 'image' ? 'Optional; shown above the image' : 'Leave empty for an automatic title'}>
          <Input value={draft.title} maxLength={NOTEBOOK_LIMITS.cellTitle} placeholder={autoCellTitle(draft) || 'Optional title'} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} />
        </Field>
        {draft.type === 'trace_list' && (
          <>
            <Field label="Span search" hint="Facets such as service:checkout, resource:&quot;GET /cart&quot;, status:error, @http.status_code:500; $variables work too">
              <Input mono data-autofocus value={draft.options.query} placeholder="service:checkout status:error" onChange={(e) => set<CellOf<'trace_list'>>({ query: e.target.value })} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Order">
                <SegmentedControl
                  value={draft.options.sort}
                  onChange={(v) => set<CellOf<'trace_list'>>({ sort: v })}
                  options={[
                    { value: 'time', label: 'Newest' },
                    { value: 'duration', label: 'Slowest' },
                  ]}
                />
              </Field>
              <Field label="Rows">
                <NumberInput value={draft.options.limit} min={1} max={NOTEBOOK_LIMITS.traceLimit} onChange={(v) => set<CellOf<'trace_list'>>({ limit: v ?? 25 })} />
              </Field>
              <Field label="Spans">
                <Toggle checked={draft.options.entryOnly} onChange={(v) => set<CellOf<'trace_list'>>({ entryOnly: v })} label="Entry spans only" description="One span per request" size="sm" />
              </Field>
            </div>
          </>
        )}
        {draft.type === 'event_stream' && (
          <>
            <Field label="Search" hint="Free text, or service:, env:, version:, source:, author: and tag filters">
              <Input mono data-autofocus value={draft.options.query} placeholder="service:checkout env:production" onChange={(e) => set<CellOf<'event_stream'>>({ query: e.target.value })} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
              <Field label="Kinds" hint="Empty shows every kind">
                <MultiSelect
                  value={draft.options.kinds}
                  onChange={(v) => set<CellOf<'event_stream'>>({ kinds: v as ChangeEventKind[] })}
                  placeholder="All kinds"
                  options={CHANGE_EVENT_KINDS.map((k) => ({ value: k, label: eventKindLabel(k) }))}
                />
              </Field>
              <Field label="Rows">
                <NumberInput value={draft.options.limit} min={1} max={NOTEBOOK_LIMITS.eventLimit} onChange={(v) => set<CellOf<'event_stream'>>({ limit: v ?? 25 })} />
              </Field>
            </div>
          </>
        )}
        {draft.type === 'alert' && <AlertPicker value={draft.options.alertId} onChange={(alertId) => set<CellOf<'alert'>>({ alertId })} />}
        {draft.type === 'incident' && <IncidentPicker value={draft.options.incidentId} onChange={(incidentId) => set<CellOf<'incident'>>({ incidentId })} />}
        {draft.type === 'image' && <ImageFields cell={draft} onChange={(patch) => set<CellOf<'image'>>(patch)} />}
        {draft.type !== 'image' && (
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
              Preview
              <span className="font-normal tracking-normal normal-case">{timeLabel(cell.time ?? ctx.time)}</span>
            </div>
            <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40">
              {cellReady(preview) ? <CellContent cell={preview} ctx={ctx} /> : <div className="px-4 py-8 text-center text-xs text-zinc-500">Pick one above to preview it</div>}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function PickerRow({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={clsx(
        'flex w-full cursor-pointer items-center gap-2.5 border-b border-zinc-800/60 px-3 py-2 text-left last:border-0',
        selected ? 'bg-accent-500/10' : 'hover:bg-zinc-800/40',
      )}
    >
      <span className={clsx('flex size-4 shrink-0 items-center justify-center rounded-full border', selected ? 'border-accent-400 bg-accent-500 text-white' : 'border-zinc-600')}>
        {selected && <Check className="size-2.5" strokeWidth={3} />}
      </span>
      {children}
    </button>
  );
}

function AlertPicker({ value, onChange }: { value: number; onChange: (id: number) => void }) {
  const [q, setQ] = useState('');
  const debounced = useDebounced(q, 250);
  const alerts = useAlerts({ status: 'all', q: debounced || undefined, limit: 25 });
  const items = alerts.data?.items ?? [];
  return (
    <Field label="Alert" hint="Recent alerts, newest first">
      <SearchInput value={q} onChange={setQ} placeholder="Search alerts…" className="sm:w-full" autoFocus />
      <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-zinc-800">
        {alerts.isLoading ? (
          <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading alerts…</div>
        ) : !items.length ? (
          <div className="px-3 py-6 text-center text-xs text-zinc-500">No alerts match</div>
        ) : (
          items.map((a) => (
            <PickerRow key={a.id} selected={a.id === value} onClick={() => onChange(a.id)}>
              <SeverityBadge severity={a.severity} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] text-zinc-200">{a.summary}</span>
                <span className="block truncate text-[11px] text-zinc-500">
                  #{a.id} · {a.monitorName ?? a.serviceName ?? a.source} · <RelativeTime value={a.createdAt} />
                </span>
              </span>
              <AlertStatusBadge status={a.status} />
            </PickerRow>
          ))
        )}
      </div>
    </Field>
  );
}

function IncidentPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [q, setQ] = useState('');
  const debounced = useDebounced(q, 250);
  const incidents = useIncidentList({ q: debounced || undefined });
  const items = (incidents.data ?? []).slice(0, 50);
  return (
    <Field label="Incident" hint="Newest first">
      <SearchInput value={q} onChange={setQ} placeholder="Search incidents by key or title…" className="sm:w-full" autoFocus />
      <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-zinc-800">
        {incidents.isLoading ? (
          <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading incidents…</div>
        ) : !items.length ? (
          <div className="px-3 py-6 text-center text-xs text-zinc-500">No incidents match</div>
        ) : (
          items.map((i) => (
            <PickerRow key={i.id} selected={i.id === value} onClick={() => onChange(i.id)}>
              <SeverityChip severity={i.severity} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] text-zinc-200">
                  <span className="font-mono text-zinc-400">{i.key}</span> {i.title}
                </span>
                <span className="block truncate text-[11px] text-zinc-500">
                  declared <RelativeTime value={i.declaredAt} />
                </span>
              </span>
              <StateBadge state={i.state} />
            </PickerRow>
          ))
        )}
      </div>
    </Field>
  );
}

function ImageFields({ cell, onChange }: { cell: CellOf<'image'>; onChange: (patch: Partial<CellOf<'image'>['options']>) => void }) {
  const o = cell.options;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [url, setUrl] = useState(o.src.startsWith('data:') ? '' : o.src);
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const src = await imageToDataUri(file);
      onChange({ src, alt: o.alt || file.name.replace(/\.[a-z0-9]+$/i, '') });
      setUrl('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const urlValid = !url || /^https:\/\/\S+$/i.test(url) || (url.startsWith('/') && !url.startsWith('//'));
  return (
    <div className="space-y-4">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void upload(e.dataTransfer.files[0]);
        }}
        className={clsx(
          'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-4 py-6 text-center transition-colors',
          over ? 'border-accent-400 bg-accent-500/10' : 'border-zinc-700 bg-zinc-950/40',
        )}
      >
        {o.src ? (
          <img src={o.src} alt={o.alt} className="max-h-56 max-w-full rounded-md border border-zinc-800" />
        ) : (
          <ImagePlus className="size-7 text-zinc-600" />
        )}
        <div className="text-xs text-zinc-500">
          {o.src.startsWith('data:') ? `Uploaded image · ${formatBytes(dataUriBytes(o.src))}` : 'Drop a PNG, JPEG, GIF or WebP here, or paste a screenshot'}
        </div>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="hidden" onChange={(e) => void upload(e.target.files?.[0])} />
        <Button size="sm" icon={<Upload />} loading={busy} onClick={() => input.current?.click()}>
          {o.src ? 'Replace image' : 'Choose image'}
        </Button>
        {error && <p className="text-xs text-rose-300">{error}</p>}
      </div>
      <PasteImage onFile={(f) => void upload(f)} />
      <Field label="Or link to an image" hint="An https URL or a path on this site" error={urlValid ? undefined : 'Use an https:// URL or a path starting with /'}>
        <Input
          leading={<Link2 />}
          value={url}
          placeholder="https://…"
          onChange={(e) => {
            setUrl(e.target.value);
            const v = e.target.value.trim();
            if (/^https:\/\/\S+$/i.test(v) || (v.startsWith('/') && !v.startsWith('//'))) onChange({ src: v });
          }}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Alt text" hint="Describes the image for screen readers">
          <Input value={o.alt} maxLength={NOTEBOOK_LIMITS.imageText} onChange={(e) => onChange({ alt: e.target.value })} />
        </Field>
        <Field label="Caption">
          <Input value={o.caption} maxLength={NOTEBOOK_LIMITS.imageText} onChange={(e) => onChange({ caption: e.target.value })} />
        </Field>
      </div>
    </div>
  );
}

/** Pasting a screenshot anywhere in the dialog uploads it. */
function PasteImage({ onFile }: { onFile: (f: File) => void }) {
  const ref = useRef(onFile);
  ref.current = onFile;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (file) {
        e.preventDefault();
        ref.current(file);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);
  return null;
}

// ---------------------------------------------------------------- time ranges

/**
 * Presets, a custom relative range and a fixed range. With `inherit` (a cell's override) the first
 * choice goes back to the notebook's time range, reported as undefined.
 */
export function TimePanel({ value, inherit, onChange, onDone }: { value?: NotebookTime; inherit?: NotebookTime; onChange: (t: NotebookTime | undefined) => void; onDone: () => void }) {
  const initial = value && 'from' in value ? value : null;
  const [from, setFrom] = useState(() => toLocalInput(new Date(initial?.from ?? Date.now() - 3600_000)));
  const [to, setTo] = useState(() => toLocalInput(new Date(initial?.to ?? Date.now())));
  const [custom, setCustom] = useState('');
  const fromIso = fromLocalInput(from);
  const toIso = fromLocalInput(to);
  const valid = Boolean(fromIso && toIso && Date.parse(toIso) > Date.parse(fromIso));
  const apply = (t: NotebookTime | undefined) => {
    onChange(t);
    onDone();
  };
  return (
    <div className="flex flex-col gap-3">
      {inherit && (
        <button
          type="button"
          onClick={() => apply(undefined)}
          className={clsx(
            'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
            !value ? 'bg-accent-500/15 text-accent-200' : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100',
          )}
        >
          <CalendarClock className="size-3.5 shrink-0" />
          <span className="min-w-0">
            <span className="block">Notebook time range</span>
            <span className="block truncate text-[11px] text-zinc-500">{timeLabel(inherit)}</span>
          </span>
        </button>
      )}
      <div className="grid grid-cols-2 gap-1">
        {TIME_PRESETS.map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => apply({ preset: key })}
            className={clsx(
              'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
              value && 'preset' in value && value.preset === key ? 'bg-accent-500/15 text-accent-200' : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100',
            )}
          >
            <span className="tabular w-8 rounded bg-zinc-800 px-1 py-px text-center text-[11px] font-semibold text-zinc-300">{key}</span>
            <span className="truncate">{relativeRangeLabel(key).replace('Past ', '')}</span>
          </button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (parseRelativeRange(custom)) apply({ preset: custom.trim().toLowerCase() });
        }}
      >
        <Input inputSize="sm" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Other: 3h, 45m, 10d" aria-label="Custom relative range" />
        <Button type="submit" size="sm" disabled={!parseRelativeRange(custom)}>
          Apply
        </Button>
      </form>
      <div className="border-t border-zinc-800 pt-3">
        <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Fixed range</div>
        <div className="flex flex-col gap-2">
          <Input inputSize="sm" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
          <Input inputSize="sm" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          <Button size="sm" variant="primary" disabled={!valid} onClick={() => apply({ from: Date.parse(fromIso!), to: Date.parse(toIso!) })}>
            Apply range
          </Button>
        </div>
      </div>
    </div>
  );
}
