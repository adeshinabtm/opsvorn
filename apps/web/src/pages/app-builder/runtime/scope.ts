// Builds what `{{ }}` expressions see: queries, component values, state, context and the user.
import { BLOCKED_KEYS, Budget, renderTemplate, truthy, type Scope } from '@shared/appbuilder-expr';
import { componentSpec, type AppComponent, type AppDefinition } from '@shared/appbuilder';

export interface QueryState {
  data: unknown;
  error: string | null;
  loading: boolean;
  ranAt: number | null;
  durationMs: number | null;
  status: 'idle' | 'ok' | 'error' | 'pending_approval';
  approvalId?: string;
  truncated?: boolean;
  logs?: string[];
}

export const IDLE_QUERY: QueryState = { data: null, error: null, loading: false, ranAt: null, durationMs: null, status: 'idle' };

export interface DateRangeValue {
  from: string;
  to: string;
  range: string | null;
}

const RANGE_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export function relativeRange(range: string): DateRangeValue {
  const m = /^(\d+)([mhdw])$/.exec(range);
  const to = Date.now();
  const span = m ? Number(m[1]) * RANGE_MS[m[2]!]! : 3_600_000;
  return { from: new Date(to - span).toISOString(), to: new Date(to).toISOString(), range: m ? range : '1h' };
}

/** Evaluates a template; returns undefined when it fails (the editor shows the error). */
export function tryRender(src: unknown, scope: Scope, budget?: Budget): unknown {
  if (typeof src !== 'string') return src;
  try {
    return renderTemplate(src, scope, budget);
  } catch {
    return undefined;
  }
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** A pattern check in the expression engine's linear-time regex (no catastrophic backtracking). */
function matchesPattern(value: unknown, pattern: string): boolean {
  try {
    return truthy(renderTemplate('{{ matches(v, p) }}', { v: String(value ?? ''), p: pattern }));
  } catch {
    return false;
  }
}

export interface InputValues {
  /** Values the user (or setValue) set, by component id. */
  values: Record<string, unknown>;
  /** Per-input extras: time-range defaults fixed when first shown, JSON editor text and validity. */
  extra: Record<string, unknown>;
}

/** The value an input shows: what was set, else its default. */
export function inputValue(c: AppComponent, scope: Scope, iv: InputValues): unknown {
  if (Object.hasOwn(iv.values, c.id)) return iv.values[c.id];
  const raw = c.props.defaultValue;
  switch (c.type) {
    case 'dateRange':
      return iv.extra[c.id] ?? (iv.extra[c.id] = relativeRange(String(c.props.defaultRange ?? '1h')));
    case 'toggle':
      return truthy(tryRender(raw, scope));
    case 'numberInput': {
      const v = tryRender(raw, scope);
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
      return Number.isFinite(n) ? n : null;
    }
    case 'multiselect': {
      const v = tryRender(raw, scope);
      return Array.isArray(v) ? v : isEmpty(v) ? [] : [v];
    }
    case 'jsonEditor':
      return tryRender(raw, scope) ?? null;
    case 'select':
      return tryRender(raw, scope) ?? '';
    default: {
      const v = tryRender(raw, scope);
      return v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
  }
}

/** Options of a select or multi-select as {value, label, raw}. */
export function selectOptions(raw: unknown, valueKey = 'value', labelKey = 'label'): Array<{ value: unknown; label: string; raw: unknown }> {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 5000).map((o) => {
    if (o && typeof o === 'object') {
      const rec = o as Record<string, unknown>;
      const value = rec[valueKey] ?? rec.value ?? rec.id ?? rec.name;
      const label = rec[labelKey] ?? rec.label ?? rec.name ?? value;
      return { value, label: String(label ?? ''), raw: o };
    }
    return { value: o, label: String(o ?? ''), raw: o };
  });
}

function inputValid(c: AppComponent, value: unknown, scope: Scope, iv: InputValues): boolean {
  const required = c.props.required === true;
  switch (c.type) {
    case 'textInput': {
      if (required && isEmpty(value)) return false;
      const pattern = typeof c.props.pattern === 'string' ? c.props.pattern : '';
      return !pattern || isEmpty(value) || matchesPattern(value, pattern);
    }
    case 'numberInput': {
      if (value === null || value === undefined) return !required;
      const n = Number(value);
      const bound = (v: unknown) => (v === '' || v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v));
      const min = bound(tryRender(c.props.min, scope));
      const max = bound(tryRender(c.props.max, scope));
      return !(min !== null && n < min) && !(max !== null && n > max);
    }
    case 'jsonEditor':
      return iv.extra[`${c.id}:invalid`] !== true;
    default:
      return !(required && isEmpty(value));
  }
}

/** The input components inside a container (any depth). */
export function inputsWithin(def: AppDefinition, containerId: string): AppComponent[] {
  const byId = new Map(def.components.map((c) => [c.id, c]));
  const inside = (c: AppComponent) => {
    let p = c.parent ? byId.get(c.parent) : undefined;
    for (let n = 0; p && n < 50; n++) {
      if (p.id === containerId) return true;
      p = p.parent ? byId.get(p.parent) : undefined;
    }
    return false;
  };
  return def.components.filter((c) => componentSpec(c.type)?.input && inside(c));
}

export interface ScopeParts {
  def: AppDefinition;
  queries: Record<string, QueryState>;
  state: Record<string, unknown>;
  ui: Record<string, Record<string, unknown>>;
  inputs: InputValues;
  globals: { context: unknown; currentUser: unknown; app: unknown };
}

const queryScope = (s: QueryState) => ({
  data: s.data,
  error: s.error,
  loading: s.loading,
  ranAt: s.ranAt ? new Date(s.ranAt).toISOString() : null,
  durationMs: s.durationMs,
  status: s.status,
  truncated: s.truncated ?? false,
});

const SELECTED: Record<string, string> = { alertList: 'selectedAlert', monitorGrid: 'selectedMonitor', logsViewer: 'selectedLog', onCall: 'selectedSchedule' };

function exposed(c: AppComponent, ui: Record<string, unknown>): Record<string, unknown> {
  switch (c.type) {
    case 'table':
      return { selectedRow: ui.selectedRow ?? null, selectedRows: ui.selectedRows ?? [], selectedIndex: ui.selectedIndex ?? null, searchText: ui.searchText ?? '', page: ui.page ?? 0 };
    case 'list':
      return { selectedItem: ui.selectedItem ?? null, selectedIndex: ui.selectedIndex ?? null };
    case 'barChart':
      return { selectedBar: ui.selectedBar ?? null };
    case 'pieChart':
      return { selectedSlice: ui.selectedSlice ?? null };
    case 'tabs': {
      const tabs = Array.isArray(c.props.tabs) ? (c.props.tabs as Array<{ value?: unknown }>) : [];
      const fallback = typeof c.props.defaultTab === 'string' && c.props.defaultTab ? c.props.defaultTab : String(tabs[0]?.value ?? '');
      return { activeTab: ui.activeTab ?? fallback };
    }
    case 'modal':
      return { open: ui.open === true };
    case 'buttonGroup':
      return { lastClicked: ui.lastClicked ?? null };
    default:
      return SELECTED[c.type] ? { [SELECTED[c.type]!]: ui.selected ?? null } : {};
  }
}

/** The whole scope. Inputs come after everything else so their defaults can read queries and state. */
export function buildScope(p: ScopeParts): Scope {
  const scope: Scope = { state: p.state, ...p.globals };
  for (const q of p.def.queries) scope[q.id] = queryScope(p.queries[q.id] ?? IDLE_QUERY);
  const inputs: AppComponent[] = [];
  for (const c of p.def.components) {
    if (componentSpec(c.type)?.input) inputs.push(c);
    else scope[c.id] = exposed(c, p.ui[c.id] ?? {});
  }
  // First pass: values the user set, so one default can read another input the user changed.
  for (const c of inputs) scope[c.id] = { value: Object.hasOwn(p.inputs.values, c.id) ? p.inputs.values[c.id] : undefined };
  for (const c of inputs) {
    const value = inputValue(c, scope, p.inputs);
    const out: Record<string, unknown> = { value, valid: inputValid(c, value, scope, p.inputs) };
    if (c.type === 'select') {
      const options = selectOptions(tryRender(c.props.options, scope), String(c.props.valueKey || 'value'), String(c.props.labelKey || 'label'));
      out.selectedOption = options.find((o) => o.value === value)?.raw ?? null;
    }
    if (c.type === 'dateRange') Object.assign(out, { from: (value as DateRangeValue | null)?.from ?? null, to: (value as DateRangeValue | null)?.to ?? null });
    if (c.type === 'jsonEditor') out.text = (p.inputs.extra[`${c.id}:text`] as string | undefined) ?? JSON.stringify(value ?? null, null, 2);
    scope[c.id] = out;
  }
  for (const c of p.def.components) {
    if (c.type !== 'form') continue;
    const fields = inputsWithin(p.def, c.id);
    const data: Record<string, unknown> = {};
    for (const f of fields) data[f.id] = (scope[f.id] as { value: unknown }).value;
    scope[c.id] = { data, valid: fields.every((f) => (scope[f.id] as { valid: boolean }).valid) };
  }
  return scope;
}

// ------------------------------------------------------------------ what a run sends

/** Scope roots the server fills in itself; never sent with a run. */
export const TRUSTED_ROOTS: ReadonlySet<string> = new Set(['context', 'currentUser', 'app']);

const WIRE = { depth: 20, text: 100_000, items: 10_000 };

/** A JSON-safe copy within the server's limits. */
export function toWire(v: unknown, depth = 0): unknown {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.length > WIRE.text ? v.slice(0, WIRE.text) : v;
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') return undefined;
  if (depth >= WIRE.depth) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.slice(0, WIRE.items).map((x) => toWire(x, depth + 1) ?? null);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (BLOCKED_KEYS.has(k)) continue;
    const w = toWire(x, depth + 1);
    if (w !== undefined) out[k] = w;
  }
  return out;
}

/** Only the parts of the scope a query's templates read (`table1.selectedRow.id` sends just that id). */
export function pruneScope(scope: Scope, refs: readonly string[], skip: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const full = new Set<object>();
  for (const ref of refs) {
    const parts = ref.split('.');
    if (skip.has(parts[0]!)) continue;
    let src: unknown = scope;
    let dst = out;
    for (let i = 0; i < parts.length; i++) {
      if (full.has(dst)) break;
      const k = parts[i]!;
      if (!src || typeof src !== 'object' || Array.isArray(src) || BLOCKED_KEYS.has(k) || !Object.hasOwn(src, k)) break;
      const v = (src as Record<string, unknown>)[k];
      if (i === parts.length - 1 || !v || typeof v !== 'object' || Array.isArray(v)) {
        const w = toWire(v);
        if (w !== undefined) dst[k] = w;
        if (w && typeof w === 'object') full.add(w);
        break;
      }
      if (!dst[k] || typeof dst[k] !== 'object') dst[k] = {};
      dst = dst[k] as Record<string, unknown>;
      src = v;
    }
  }
  return out;
}
