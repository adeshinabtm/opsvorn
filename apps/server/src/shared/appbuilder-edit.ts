// Pure edits on an app definition, shared by the editor and its tests: renaming with reference
// rewriting, and adding, moving, resizing, duplicating and removing components without overlaps.
import {
  APP_GRID_COLUMNS,
  APP_LIMITS,
  componentSpec,
  defaultProps,
  nameError,
  nextName,
  type AppComponent,
  type AppDefinition,
  type AppEventAction,
  type AppLayout,
  type AppQuery,
} from './appbuilder';
import { parseExpression, type ExprNode } from './appbuilder-expr';

export type RenameKind = 'component' | 'query' | 'state';

interface Tok {
  t: 'id' | 'str' | 'num' | 'p';
  v: string;
  s: number;
  e: number;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) i++;
    else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out.push({ t: 'str', v: src.slice(i + 1, j), s: i, e: Math.min(j + 1, src.length) });
      i = j + 1;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j++;
      out.push({ t: 'id', v: src.slice(i, j), s: i, e: j });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && (/[A-Za-z0-9_]/.test(src[j]!) || (src[j] === '.' && /[0-9]/.test(src[j + 1] ?? '')))) j++;
      out.push({ t: 'num', v: src.slice(i, j), s: i, e: j });
      i = j;
    } else {
      out.push({ t: 'p', v: c, s: i, e: i + 1 });
      i++;
    }
  }
  return out;
}

/** True when a lambda in the expression binds `name` (renaming there could change its meaning). */
function bindsName(n: ExprNode, name: string): boolean {
  switch (n.t) {
    case 'fn':
      return n.params.includes(name) || bindsName(n.body, name);
    case 'member':
      return bindsName(n.obj, name) || bindsName(n.key, name);
    case 'un':
      return bindsName(n.arg, name);
    case 'bin':
      return bindsName(n.l, name) || bindsName(n.r, name);
    case 'cond':
      return bindsName(n.test, name) || bindsName(n.yes, name) || bindsName(n.no, name);
    case 'call':
      return n.args.some((a) => bindsName(a, name));
    case 'arr':
      return n.items.some((a) => bindsName(a, name));
    case 'obj':
      return n.entries.some(([, a]) => bindsName(a, name));
    default:
      return false;
  }
}

/** Renames `from` in one expression: a root name (components and queries) or `state.from`. */
export function renameInExpression(src: string, from: string, to: string, kind: RenameKind): string {
  try {
    if (kind !== 'state' && bindsName(parseExpression(src), from)) return src;
  } catch {
    return src;
  }
  const toks = tokenize(src);
  const edits: Array<{ s: number; e: number; v: string }> = [];
  const isRoot = (k: number) => toks[k - 1]?.v !== '.';
  toks.forEach((tk, k) => {
    const prev = toks[k - 1];
    const next = toks[k + 1];
    if (kind === 'state') {
      const base = toks[k - 2];
      if (tk.t === 'id' && tk.v === from && prev?.v === '.' && base?.t === 'id' && base.v === 'state' && isRoot(k - 2)) edits.push({ s: tk.s, e: tk.e, v: to });
      if (tk.t === 'str' && tk.v === from && prev?.v === '[' && base?.t === 'id' && base.v === 'state' && isRoot(k - 2)) {
        const q = src[tk.s]!;
        edits.push({ s: tk.s, e: tk.e, v: `${q}${to}${q}` });
      }
      return;
    }
    if (tk.t !== 'id' || tk.v !== from || !isRoot(k)) return;
    if ((prev?.v === '{' || prev?.v === ',') && next?.v === ':') return;
    edits.push({ s: tk.s, e: tk.e, v: to });
  });
  let out = src;
  for (const ed of edits.reverse()) out = out.slice(0, ed.s) + ed.v + out.slice(ed.e);
  return out;
}

/** Where the `}}` closing an expression starting at `from` is (quote and brace aware), or -1. */
function closeAt(src: string, from: number): number {
  let quote: string | null = null;
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{') depth++;
    else if (c === '}') {
      if (depth > 0) depth--;
      else if (src[i + 1] === '}') return i;
    }
  }
  return -1;
}

/** Renames inside every `{{ }}` of a template; text outside expressions never changes. */
export function renameInTemplate(src: string, from: string, to: string, kind: RenameKind): string {
  if (!src.includes('{{') || !src.includes(from)) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{{', i);
    if (open < 0) break;
    const close = closeAt(src, open + 2);
    if (close < 0) break;
    out += src.slice(i, open + 2) + renameInExpression(src.slice(open + 2, close), from, to, kind) + '}}';
    i = close + 2;
  }
  return out + src.slice(i);
}

export function renameDeep<T>(value: T, from: string, to: string, kind: RenameKind, depth = 0): T {
  if (depth > 20) return value;
  if (typeof value === 'string') return renameInTemplate(value, from, to, kind) as T;
  if (Array.isArray(value)) return value.map((v) => renameDeep(v, from, to, kind, depth + 1)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renameDeep(v, from, to, kind, depth + 1)])) as T;
  }
  return value;
}

function renameAction(a: AppEventAction, from: string, to: string, kind: RenameKind): AppEventAction {
  const b = { ...renameDeep(a, from, to, kind) } as AppEventAction;
  const swap = (v: string) => (v === from ? to : v);
  if (kind === 'component') {
    if (b.type === 'setValue') b.component = swap(b.component);
    if (b.type === 'openModal' || b.type === 'closeModal') b.modal = swap(b.modal);
    if (b.type === 'resetForm') b.form = swap(b.form);
  } else if (kind === 'query') {
    if (b.type === 'run') b.query = swap(b.query);
    if (b.type === 'refresh') b.queries = (b.queries ?? []).map(swap);
  } else if (b.type === 'setState') b.key = swap(b.key);
  if (b.type === 'run') {
    if (b.onSuccess) b.onSuccess = renameActions(b.onSuccess, from, to, kind);
    if (b.onFailure) b.onFailure = renameActions(b.onFailure, from, to, kind);
  }
  return b;
}

const renameActions = (list: AppEventAction[] | undefined, from: string, to: string, kind: RenameKind) =>
  Array.isArray(list) ? list.map((a) => renameAction(a, from, to, kind)) : list;

function renameInComponent(c: AppComponent, from: string, to: string, kind: RenameKind): AppComponent {
  const own = kind === 'component';
  const out: AppComponent = { ...c, props: renameDeep(c.props, from, to, kind) };
  if (own && c.id === from) out.id = to;
  if (own && c.parent === from) out.parent = to;
  if (c.hidden) out.hidden = renameInTemplate(c.hidden, from, to, kind);
  if (c.events) out.events = c.events.map((h) => ({ ...h, actions: renameActions(h.actions, from, to, kind) ?? [] }));
  return out;
}

function renameInQuery(q: AppQuery, from: string, to: string, kind: RenameKind): AppQuery {
  const out: AppQuery = { ...q, inputs: renameDeep(q.inputs, from, to, kind) };
  if (kind === 'query' && q.id === from) out.id = to;
  if (q.confirm) out.confirm = renameDeep(q.confirm, from, to, kind);
  if (q.approval) out.approval = renameDeep(q.approval, from, to, kind);
  if (q.onSuccess) out.onSuccess = renameActions(q.onSuccess, from, to, kind);
  if (q.onFailure) out.onFailure = renameActions(q.onFailure, from, to, kind);
  return out;
}

/** Why `to` cannot replace `from`, or null. Components and queries share one namespace. */
export function renameError(def: AppDefinition, kind: RenameKind, from: string, to: string): string | null {
  if (to === from) return null;
  const err = nameError(to, kind === 'component' ? 'Component' : kind === 'query' ? 'Query' : 'State');
  if (err) return err;
  if (kind === 'state') return def.state.some((s) => s.name === to) ? `There is already a state variable named "${to}"` : null;
  if (def.components.some((c) => c.id === to)) return `A component is already named "${to}"`;
  if (def.queries.some((q) => q.id === to)) return `A query is already named "${to}"`;
  return null;
}

/** Renames a component, query or state variable and every reference to it (JS transforms excepted). */
export function renameEntity(def: AppDefinition, kind: RenameKind, from: string, to: string): AppDefinition {
  if (from === to) return def;
  return {
    ...def,
    components: def.components.map((c) => renameInComponent(c, from, to, kind)),
    queries: def.queries.map((q) => renameInQuery(q, from, to, kind)),
    state: def.state.map((s) => ({
      ...s,
      name: kind === 'state' && s.name === from ? to : s.name,
      ...(s.initial !== undefined ? { initial: renameDeep(s.initial, from, to, kind) } : {}),
    })),
  };
}

// ------------------------------------------------------------------ layout

const overlaps = (a: AppLayout, b: AppLayout) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Components on the same grid (root modals are their own grids). */
const sameGrid = (a: AppComponent, b: AppComponent) =>
  (a.parent ?? null) === (b.parent ?? null) && (a.slot ?? null) === (b.slot ?? null) && !(a.type === 'modal' && !a.parent) && !(b.type === 'modal' && !b.parent);

/** Pushes components that overlap the given ones down until nothing overlaps. */
export function settle(def: AppDefinition, ids: string[]): AppDefinition {
  const copies = new Map<string, AppComponent>();
  const get = (c: AppComponent) => copies.get(c.id) ?? c;
  const queue = ids.map((id) => def.components.find((c) => c.id === id)).filter((c): c is AppComponent => Boolean(c));
  for (let guard = 0; queue.length && guard < 20_000; guard++) {
    const a = get(queue.shift()!);
    for (const raw of def.components) {
      const b = get(raw);
      if (b.id === a.id || !sameGrid(a, b) || !overlaps(a.layout, b.layout)) continue;
      const moved = { ...b, layout: { ...b.layout, y: a.layout.y + a.layout.h } };
      copies.set(b.id, moved);
      queue.push(moved);
    }
  }
  return copies.size ? { ...def, components: def.components.map(get) } : def;
}

/** Ids of everything inside a component (children, their children…). */
export function descendantsOf(def: AppDefinition, id: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    for (const c of def.components) if (c.parent === p && !out.includes(c.id)) (out.push(c.id), walk(c.id));
  };
  walk(id);
  return out;
}

/** The first free row at the bottom of a grid. */
export function gridBottom(def: AppDefinition, parent: string | null, slot: string | null = null): number {
  return def.components.reduce(
    (m, c) => ((c.parent ?? null) === parent && (c.slot ?? null) === slot && !(c.type === 'modal' && !c.parent) ? Math.max(m, c.layout.y + c.layout.h) : m),
    0,
  );
}

export interface DropTarget {
  parent: string | null;
  slot?: string | null;
  x?: number;
  y?: number;
}

/** Why a component cannot go into a target grid, or null. */
export function dropError(def: AppDefinition, type: string, target: DropTarget, movingId?: string): string | null {
  if (!target.parent) return null;
  if (type === 'modal') return 'Modals belong to the page';
  const p = def.components.find((c) => c.id === target.parent);
  if (!p || !componentSpec(p.type)?.container) return 'Only containers, forms, tabs and modals hold components';
  if (movingId && (p.id === movingId || descendantsOf(def, movingId).includes(p.id))) return 'A container cannot go inside itself';
  return null;
}

/** The tab a component on a tabs parent belongs to (the first tab when `slot` is not one of them). */
function slotFor(def: AppDefinition, parent: string | null, slot?: string | null): string | null {
  const p = parent ? def.components.find((c) => c.id === parent) : undefined;
  if (p?.type !== 'tabs') return null;
  const tabs = Array.isArray(p.props.tabs) ? (p.props.tabs as Array<{ value?: unknown }>).map((t) => String(t?.value ?? '')).filter(Boolean) : [];
  return slot && tabs.includes(slot) ? slot : (tabs[0] ?? null);
}

export function clampLayout(l: AppLayout): AppLayout {
  const w = Math.max(1, Math.min(APP_GRID_COLUMNS, Math.round(l.w)));
  return {
    x: Math.max(0, Math.min(APP_GRID_COLUMNS - w, Math.round(l.x))),
    y: Math.max(0, Math.min(APP_LIMITS.maxY, Math.round(l.y))),
    w,
    h: Math.max(1, Math.min(APP_LIMITS.maxH, Math.round(l.h))),
  };
}

const takenNames = (def: AppDefinition) => [...def.components.map((c) => c.id), ...def.queries.map((q) => q.id)];

/** Base of a new query's name: `opsvorn.alerts.list` → alerts, `http.request` → http. */
export function queryBase(provider: string): string {
  const parts = provider.split('.');
  return (parts[0] === 'opsvorn' && parts[1] ? parts[1] : parts[0]) || 'query';
}

/** A free name for a new query. */
export const newQueryName = (def: AppDefinition, provider: string) => nextName(queryBase(provider), takenNames(def));

export interface Added {
  def: AppDefinition;
  id: string;
  /** Query created for an Opsvorn component (bound to its data). */
  queryId: string | null;
}

/** Adds a component at the target (the bottom of the grid by default) and makes room for it. */
export function addComponent(def: AppDefinition, type: string, target: DropTarget = { parent: null }): Added {
  const spec = componentSpec(type);
  const id = nextName(type.startsWith('custom:') ? type.slice(7) : type, takenNames(def));
  const parent = type === 'modal' ? null : (target.parent ?? null);
  const slot = slotFor(def, parent, target.slot);
  const size = spec?.defaultSize ?? { w: 4, h: 4 };
  const comp: AppComponent = {
    id,
    type,
    layout: clampLayout({ x: target.x ?? 0, y: target.y ?? gridBottom(def, parent, slot), w: size.w, h: size.h }),
    props: defaultProps(type),
    ...(parent ? { parent } : {}),
    ...(slot ? { slot } : {}),
  };
  let queries = def.queries;
  let queryId: string | null = null;
  if (spec?.autoQuery) {
    queryId = nextName(queryBase(spec.autoQuery.provider), [...takenNames(def), id]);
    queries = [...queries, { id: queryId, provider: spec.autoQuery.provider, inputs: structuredClone(spec.autoQuery.inputs), trigger: 'load' }];
    comp.props = { ...comp.props, [spec.autoQuery.bind]: `{{ ${queryId}.data }}` };
  }
  return { def: settle({ ...def, components: [...def.components, comp], queries }, [id]), id, queryId };
}

/** Moves a component to another place or grid; refused moves return the definition unchanged. */
export function moveComponent(def: AppDefinition, id: string, target: DropTarget): AppDefinition {
  const c = def.components.find((x) => x.id === id);
  if (!c || dropError(def, c.type, target, id)) return def;
  const parent = c.type === 'modal' ? null : (target.parent ?? null);
  const slot = slotFor(def, parent, target.slot);
  const moved: AppComponent = { ...c, layout: clampLayout({ ...c.layout, x: target.x ?? c.layout.x, y: target.y ?? c.layout.y }) };
  delete moved.parent;
  delete moved.slot;
  if (parent) moved.parent = parent;
  if (slot) moved.slot = slot;
  return settle({ ...def, components: def.components.map((x) => (x.id === id ? moved : x)) }, [id]);
}

/** Changes position or size on the same grid. */
export function setLayout(def: AppDefinition, id: string, patch: Partial<AppLayout>): AppDefinition {
  const c = def.components.find((x) => x.id === id);
  if (!c) return def;
  const layout = clampLayout({ ...c.layout, ...patch });
  if (layout.x === c.layout.x && layout.y === c.layout.y && layout.w === c.layout.w && layout.h === c.layout.h) return def;
  return settle({ ...def, components: def.components.map((x) => (x.id === id ? { ...x, layout } : x)) }, [id]);
}

/** Removes components and everything inside them. */
export function removeComponents(def: AppDefinition, ids: string[]): AppDefinition {
  const gone = new Set<string>();
  for (const id of ids) for (const x of [id, ...descendantsOf(def, id)]) gone.add(x);
  return { ...def, components: def.components.filter((c) => !gone.has(c.id)) };
}

/**
 * Copies components (with their children) below the originals. References between copied
 * components point at the copies: a copied form submits its own copied inputs.
 */
export function duplicateComponents(def: AppDefinition, ids: string[]): { def: AppDefinition; ids: string[] } {
  const byId = new Map(def.components.map((c) => [c.id, c]));
  const picked = new Set(ids);
  const inside = (id: string) => {
    for (let p = byId.get(id)?.parent; p; p = byId.get(p)?.parent) if (picked.has(p)) return true;
    return false;
  };
  let next = def;
  const created: string[] = [];
  for (const rootId of ids.filter((id) => byId.has(id) && !inside(id))) {
    const subtree = [rootId, ...descendantsOf(def, rootId)].map((id) => byId.get(id)!);
    const names = new Map<string, string>();
    for (const c of subtree) names.set(c.id, nextName(c.id.replace(/\d+$/, '') || 'item', [...takenNames(next), ...names.values()]));
    let clones = subtree.map((c) => structuredClone(c));
    // Two passes, so a new name never meets an old name that is still to be renamed.
    [...names.keys()].forEach((old, i) => (clones = clones.map((c) => renameInComponent(c, old, `__dup${i}__`, 'component'))));
    [...names.values()].forEach((name, i) => (clones = clones.map((c) => renameInComponent(c, `__dup${i}__`, name, 'component'))));
    const root = subtree[0]!;
    clones[0] = { ...clones[0]!, layout: clampLayout({ ...root.layout, y: root.layout.y + root.layout.h }) };
    next = settle({ ...next, components: [...next.components, ...clones] }, [clones[0]!.id]);
    created.push(clones[0]!.id);
  }
  return { def: next, ids: created };
}
