// The live state of one open app: query results, component values, state variables and the
// triggers that run queries. React subscribes with useSyncExternalStore and re-renders on change.
import { templateRefs, renderDeep, type Scope } from '@shared/appbuilder-expr';
import { queryKind, type AppDefinition, type AppQuery, type AppRunContextInput, type ProviderInfo } from '@shared/appbuilder';
import { errorMessage } from '../../../lib/api';
import type { OpenedContext } from '../api';
import { runActions } from './actions';
import { executeQuery } from './execute';
import type { AskAnswer, AskOptions, PendingAsk } from './RunDialog';
import { buildScope, IDLE_QUERY, inputsWithin, pruneScope, relativeRange, TRUSTED_ROOTS, tryRender, type InputValues, type QueryState } from './scope';

export interface RuntimeEnv {
  appId: string;
  appName: string;
  /** 0 runs the draft (the editor); undefined runs the published version. */
  version?: number;
  /** `app.version` in expressions. */
  shownVersion: number;
  opened: OpenedContext;
  runContext: AppRunContextInput;
  navigate: (to: string) => void;
  /** Editor: saves the draft before a run, since the server runs the stored draft. */
  beforeRun?: () => Promise<boolean>;
}

export interface RunOptions {
  locals?: Scope;
  depth?: number;
  /** Started by a person (an event or the editor's Run button): failures are shown as toasts. */
  manual?: boolean;
}

export class AppRuntime {
  def: AppDefinition;
  env: RuntimeEnv;
  providers = new Map<string, ProviderInfo>();
  queries: Record<string, QueryState> = {};
  state: Record<string, unknown> = {};
  inputs: InputValues = { values: {}, extra: {} };
  ui: Record<string, Record<string, unknown>> = {};
  pendingAsk: PendingAsk | null = null;
  disposed = false;
  seq: Record<string, number> = {};
  private listeners = new Set<() => void>();
  private version = 0;
  private cached: { version: number; scope: Scope } | null = null;
  private intervals = new Map<string, ReturnType<typeof setInterval>>();
  private lastInputs = new Map<string, string>();
  private pendingChange = new Map<string, ReturnType<typeof setTimeout>>();
  private changeCheck: ReturnType<typeof setTimeout> | null = null;
  private later = new Map<string, ReturnType<typeof setTimeout>>();
  private loaded = false;
  private running = false;

  constructor(def: AppDefinition, env: RuntimeEnv) {
    this.def = def;
    this.env = env;
    this.initState();
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  getVersion = () => this.version;

  emit() {
    this.version++;
    this.cached = null;
    for (const l of this.listeners) l();
    this.scheduleChangeCheck();
  }

  scope(): Scope {
    if (this.cached?.version === this.version) return this.cached.scope;
    const globals = { context: this.env.opened.context, currentUser: this.env.opened.currentUser, app: { id: this.env.appId, name: this.env.appName, version: this.env.shownVersion } };
    const scope = buildScope({ def: this.def, queries: this.queries, state: this.state, ui: this.ui, inputs: this.inputs, globals });
    this.cached = { version: this.version, scope };
    return scope;
  }

  kindOf(q: AppQuery) {
    return queryKind(q, this.providers);
  }

  setProviders(list: ProviderInfo[]) {
    this.providers = new Map(list.map((p) => [p.id, p]));
  }

  // ---------------------------------------------------------------- state changes

  /** State variables start from their initial values (templates may read context and the user). */
  initState(keep: Record<string, unknown> = {}) {
    const next: Record<string, unknown> = {};
    for (const s of this.def.state) if (Object.hasOwn(keep, s.name)) next[s.name] = keep[s.name];
    this.state = next;
    this.cached = null;
    const scope = this.scope();
    for (const s of this.def.state) {
      if (Object.hasOwn(next, s.name)) continue;
      try {
        next[s.name] = s.initial === undefined ? null : renderDeep(s.initial, scope);
      } catch {
        next[s.name] = null;
      }
    }
    this.state = { ...next };
    this.cached = null;
  }

  setState(key: string, value: unknown) {
    this.state = { ...this.state, [key]: value };
    this.emit();
  }

  setUi(id: string, patch: Record<string, unknown>) {
    this.ui = { ...this.ui, [id]: { ...this.ui[id], ...patch } };
    this.emit();
  }

  setExtra(patch: Record<string, unknown>) {
    this.inputs = { ...this.inputs, extra: { ...this.inputs.extra, ...patch } };
    this.emit();
  }

  /** Sets an input's value (from the user or a setValue action). */
  setValue(id: string, value: unknown) {
    const c = this.def.components.find((x) => x.id === id);
    let v = value;
    const extra: Record<string, unknown> = {};
    if (c?.type === 'dateRange' && typeof value === 'string') v = relativeRange(value);
    if (c?.type === 'jsonEditor') Object.assign(extra, { [`${id}:text`]: undefined, [`${id}:invalid`]: false });
    if (c?.type === 'numberInput' && v !== null && typeof v !== 'number') v = v === '' || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null;
    this.inputs = { values: { ...this.inputs.values, [id]: v }, extra: { ...this.inputs.extra, ...extra } };
    this.emit();
  }

  /** The JSON editor keeps the user's text while it is not valid JSON. */
  setJsonText(id: string, text: string) {
    let parsed: unknown = null;
    let ok = true;
    try {
      parsed = text.trim() ? JSON.parse(text) : null;
    } catch {
      ok = false;
    }
    this.inputs = {
      values: ok ? { ...this.inputs.values, [id]: parsed } : this.inputs.values,
      extra: { ...this.inputs.extra, [`${id}:text`]: text, [`${id}:invalid`]: !ok },
    };
    this.emit();
  }

  resetForm(formId: string) {
    const ids = new Set(inputsWithin(this.def, formId).map((c) => c.id));
    const values = Object.fromEntries(Object.entries(this.inputs.values).filter(([k]) => !ids.has(k)));
    const extra = Object.fromEntries(Object.entries(this.inputs.extra).filter(([k]) => !ids.has(k.split(':')[0]!)));
    this.inputs = { values, extra };
    this.emit();
  }

  setModal(id: string, open: boolean) {
    if ((this.ui[id]?.open === true) === open) return;
    this.setUi(id, { open });
    void this.fire(id, open ? 'open' : 'close');
  }

  /** Runs the handlers a component has for an event. */
  async fire(id: string, event: string, payload: Record<string, unknown> = {}): Promise<void> {
    const handlers = (this.def.components.find((c) => c.id === id)?.events ?? []).filter((h) => h.event === event);
    if (!handlers.length) return;
    this.setUi(id, { busy: true });
    try {
      for (const h of handlers) await runActions(this, h.actions, { event: payload });
    } finally {
      if (!this.disposed) this.setUi(id, { busy: false });
    }
  }

  /** Fires an event once typing pauses, so a text input's change handler doesn't run per key. */
  fireLater(id: string, event: string, payload: Record<string, unknown>, ms = 400) {
    const key = `${id}:${event}`;
    clearTimeout(this.later.get(key));
    this.later.set(key, setTimeout(() => (this.later.delete(key), void this.fire(id, event, payload)), ms));
  }

  ask(opts: AskOptions): Promise<AskAnswer | null> {
    this.pendingAsk?.resolve(null);
    return new Promise((resolve) => {
      this.pendingAsk = { ...opts, resolve };
      this.emit();
    });
  }

  settleAsk = (answer: AskAnswer | null) => {
    const p = this.pendingAsk;
    this.pendingAsk = null;
    p?.resolve(answer);
    this.emit();
  };

  patchQuery(id: string, patch: Partial<QueryState>) {
    this.queries = { ...this.queries, [id]: { ...(this.queries[id] ?? IDLE_QUERY), ...patch } };
    this.emit();
  }

  // ---------------------------------------------------------------- running

  runQuery(id: string, opts: RunOptions = {}): Promise<boolean | null> {
    const q = this.def.queries.find((x) => x.id === id);
    if (!q) return Promise.resolve(false);
    if (q.trigger === 'change') this.lastInputs.set(q.id, this.signature(q, this.scope()) ?? '');
    return executeQuery(this, q, opts).catch((err) => {
      this.patchQuery(id, { loading: false, error: errorMessage(err), status: 'error' });
      return false;
    });
  }

  /** Re-runs every read that runs by itself (the viewer's Refresh button). */
  refreshAll() {
    for (const q of this.def.queries) if (q.trigger !== 'manual' && this.kindOf(q) === 'query') void this.runQuery(q.id);
  }

  /** Editor: replaces the definition and keeps everything still meaningful. */
  setDefinition(def: AppDefinition) {
    if (def === this.def) return;
    this.def = def;
    const ids = new Set(def.queries.map((q) => q.id));
    this.queries = Object.fromEntries(Object.entries(this.queries).filter(([k]) => ids.has(k)));
    this.initState(this.state);
    if (this.running) this.setupIntervals();
    this.emit();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.disposed = false;
    document.addEventListener('visibilitychange', this.onVisible);
    this.setupIntervals();
    if (!this.loaded) {
      this.loaded = true;
      for (const q of this.def.queries) if (q.trigger !== 'manual' && this.kindOf(q) === 'query') void this.runQuery(q.id);
    }
  }

  stop() {
    this.running = false;
    this.disposed = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    for (const t of this.intervals.values()) clearInterval(t);
    for (const t of this.pendingChange.values()) clearTimeout(t);
    for (const t of this.later.values()) clearTimeout(t);
    this.intervals.clear();
    this.pendingChange.clear();
    this.later.clear();
    if (this.changeCheck) clearTimeout(this.changeCheck);
    this.changeCheck = null;
    this.pendingAsk?.resolve(null);
    this.pendingAsk = null;
  }

  private setupIntervals() {
    for (const t of this.intervals.values()) clearInterval(t);
    this.intervals.clear();
    for (const q of this.def.queries) {
      if (q.trigger !== 'interval' || this.kindOf(q) !== 'query') continue;
      const ms = Math.max(5, q.intervalSeconds ?? 60) * 1000;
      this.intervals.set(q.id, setInterval(() => !document.hidden && void this.runQuery(q.id), ms));
    }
  }

  private onVisible = () => {
    if (document.hidden) return;
    const now = Date.now();
    for (const q of this.def.queries) {
      if (q.trigger !== 'interval' || this.kindOf(q) !== 'query') continue;
      const s = this.queries[q.id];
      if (!s?.loading && (!s?.ranAt || now - s.ranAt > Math.max(5, q.intervalSeconds ?? 60) * 1000)) void this.runQuery(q.id);
    }
  };

  /** What a change-triggered query reads, as text; null while a query it reads is still loading. */
  private signature(q: AppQuery, scope: Scope): string | null {
    const refs = templateRefs(q.inputs);
    for (const r of refs) if (this.queries[r.split('.')[0]!]?.loading) return null;
    return JSON.stringify(pruneScope(scope, refs, TRUSTED_ROOTS));
  }

  private scheduleChangeCheck() {
    if (!this.running || !this.loaded || this.changeCheck) return;
    this.changeCheck = setTimeout(() => {
      this.changeCheck = null;
      const scope = this.scope();
      for (const q of this.def.queries) {
        if (q.trigger !== 'change' || this.kindOf(q) !== 'query') continue;
        const sig = this.signature(q, scope);
        if (sig === null || this.lastInputs.get(q.id) === sig) continue;
        this.lastInputs.set(q.id, sig);
        clearTimeout(this.pendingChange.get(q.id));
        this.pendingChange.set(q.id, setTimeout(() => (this.pendingChange.delete(q.id), void this.runQuery(q.id)), 300));
      }
    }, 0);
  }

  /** Evaluates a template against the current scope (plus locals such as `row`). */
  render(src: unknown, locals?: Scope): unknown {
    return tryRender(src, locals ? { ...this.scope(), ...locals } : this.scope());
  }
}
