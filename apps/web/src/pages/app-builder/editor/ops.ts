// Small definition edits the inspector and the bottom panel make (the bigger ones live in
// @shared/appbuilder-edit so the server tests cover them).
import { nextName, type AppComponent, type AppDefinition, type AppQuery, type AppStateVar, type ProviderInfo } from '@shared/appbuilder';
import { newQueryName } from '@shared/appbuilder-edit';

const tabValues = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.map((t) => (t && typeof t === 'object' ? String((t as { value?: unknown }).value ?? '') : '')).filter(Boolean) : [];

/**
 * Keeps a tabs component's children on a tab after its tabs change: a renamed tab takes its
 * children along, children of a removed tab move to the first one.
 */
function retab(components: AppComponent[], id: string, before: unknown, after: unknown): AppComponent[] {
  const old = tabValues(before);
  const now = tabValues(after);
  if (!now.length) return components;
  return components.map((c) => {
    if (c.parent !== id || (c.slot && now.includes(c.slot))) return c;
    const i = c.slot ? old.indexOf(c.slot) : -1;
    const renamed = i >= 0 && i < now.length && !old.includes(now[i]!) ? now[i]! : now[0]!;
    return { ...c, slot: renamed };
  });
}

export function setProp(def: AppDefinition, id: string, key: string, value: unknown): AppDefinition {
  const c = def.components.find((x) => x.id === id);
  if (!c || Object.is(c.props[key], value)) return def;
  const props = { ...c.props };
  if (value === undefined) delete props[key];
  else props[key] = value;
  let components = def.components.map((x) => (x.id === id ? { ...x, props } : x));
  if (c.type === 'tabs' && key === 'tabs') components = retab(components, id, c.props.tabs, value);
  return { ...def, components };
}

export function patchComponent(def: AppDefinition, id: string, patch: Partial<Pick<AppComponent, 'hidden' | 'mobileHidden' | 'events'>>): AppDefinition {
  if (!def.components.some((c) => c.id === id)) return def;
  return {
    ...def,
    components: def.components.map((c) => {
      if (c.id !== id) return c;
      const next: AppComponent = { ...c, ...patch };
      for (const k of Object.keys(patch) as Array<keyof typeof patch>) if (patch[k] === undefined || patch[k] === '' || patch[k] === false) delete next[k];
      return next;
    }),
  };
}

/** Starting inputs for a provider: each field's default. */
export function defaultInputs(p: ProviderInfo): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of p.fields) if (f.default !== undefined) out[f.key] = structuredClone(f.default);
  return out;
}

export function addQuery(def: AppDefinition, p: ProviderInfo): { def: AppDefinition; id: string } {
  const id = newQueryName(def, p.id);
  const q: AppQuery = { id, provider: p.id, inputs: defaultInputs(p), trigger: p.kind === 'query' ? 'load' : 'manual' };
  return { def: { ...def, queries: [...def.queries, q] }, id };
}

export function patchQuery(def: AppDefinition, id: string, patch: Partial<AppQuery>): AppDefinition {
  if (!def.queries.some((q) => q.id === id)) return def;
  return {
    ...def,
    queries: def.queries.map((q) => {
      if (q.id !== id) return q;
      const next = { ...q, ...patch } as AppQuery & Record<string, unknown>;
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
      return next;
    }),
  };
}

export function duplicateQuery(def: AppDefinition, id: string): { def: AppDefinition; id: string } | null {
  const q = def.queries.find((x) => x.id === id);
  if (!q) return null;
  const copy: AppQuery = { ...structuredClone(q), id: newQueryName({ ...def }, q.provider) };
  const i = def.queries.indexOf(q);
  return { def: { ...def, queries: [...def.queries.slice(0, i + 1), copy, ...def.queries.slice(i + 1)] }, id: copy.id };
}

export const removeQuery = (def: AppDefinition, id: string): AppDefinition => ({ ...def, queries: def.queries.filter((q) => q.id !== id) });

export function addStateVar(def: AppDefinition): { def: AppDefinition; name: string } {
  const name = nextName('var', def.state.map((s) => s.name));
  return { def: { ...def, state: [...def.state, { name, initial: null }] }, name };
}

export function patchStateVar(def: AppDefinition, name: string, patch: Partial<Omit<AppStateVar, 'name'>>): AppDefinition {
  return { ...def, state: def.state.map((s) => (s.name === name ? { ...s, ...patch } : s)) };
}

export const removeStateVar = (def: AppDefinition, name: string): AppDefinition => ({ ...def, state: def.state.filter((s) => s.name !== name) });

/** Where a lint path points: a component, a query or a state variable. */
export function lintTarget(path: string): { kind: 'component' | 'query' | 'state'; id: string } | null {
  const m = /^(components|queries|state)\.([A-Za-z_][A-Za-z0-9_]*)/.exec(path);
  if (!m) return null;
  return { kind: m[1] === 'components' ? 'component' : m[1] === 'queries' ? 'query' : 'state', id: m[2]! };
}
