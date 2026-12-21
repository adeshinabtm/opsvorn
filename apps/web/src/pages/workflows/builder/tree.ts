// Immutable edits of a workflow's step tree for the builder. Steps are addressed by id (ids are
// unique per workflow); a list of steps by its parent's id and the child-list key from
// `childLists` ("then", "case0", "default", "body", "branch1", "error" …), or ROOT.
import { ACTION_MAP, allSteps, childLists, walkSteps, type WorkflowDefinition, type WorkflowStep } from '@shared/workflows';

export interface ListAddr {
  parent: string | null;
  key: string;
}

export const ROOT: ListAddr = { parent: null, key: 'root' };

export const addrKey = (a: ListAddr) => `${a.parent ?? ''}:${a.key}`;

/** The step with one of its child lists replaced. */
export function setChildList(step: WorkflowStep, key: string, steps: WorkflowStep[]): WorkflowStep {
  if (key === 'error') return { ...step, errorSteps: steps };
  switch (step.kind) {
    case 'if':
      if (key === 'then') return { ...step, then: steps };
      if (key === 'else') return { ...step, else: steps };
      return step;
    case 'switch': {
      if (key === 'default') return { ...step, default: steps };
      const i = Number(key.slice('case'.length));
      return { ...step, cases: step.cases.map((c, j) => (j === i ? { ...c, steps } : c)) };
    }
    case 'foreach':
      return { ...step, steps };
    case 'parallel': {
      const i = Number(key.slice('branch'.length));
      return { ...step, branches: step.branches.map((b, j) => (j === i ? { ...b, steps } : b)) };
    }
    default:
      return step;
  }
}

function childList(step: WorkflowStep, key: string): WorkflowStep[] {
  if (key === 'error') return step.errorSteps ?? [];
  return childLists(step).find((c) => c.key === key)?.steps ?? [];
}

/** Replaces (or with `null` removes) the step `id` wherever it is; unchanged branches keep their identity. */
export function mapStep(steps: WorkflowStep[], id: string, fn: (s: WorkflowStep) => WorkflowStep | null): WorkflowStep[] {
  let changed = false;
  const out: WorkflowStep[] = [];
  for (const s of steps) {
    if (s.id === id) {
      changed = true;
      const n = fn(s);
      if (n) out.push(n);
      continue;
    }
    let next = s;
    for (const c of childLists(s)) {
      const mapped = mapStep(c.steps, id, fn);
      if (mapped !== c.steps) next = setChildList(next, c.key, mapped);
    }
    if (next !== s) changed = true;
    out.push(next);
  }
  return changed ? out : steps;
}

export function updateStep(def: WorkflowDefinition, id: string, fn: (s: WorkflowStep) => WorkflowStep): WorkflowDefinition {
  return { ...def, steps: mapStep(def.steps, id, fn) };
}

export function getList(def: WorkflowDefinition, addr: ListAddr): WorkflowStep[] {
  if (addr.parent === null) return def.steps;
  const parent = allSteps(def).find((s) => s.id === addr.parent);
  return parent ? childList(parent, addr.key) : [];
}

export function updateList(def: WorkflowDefinition, addr: ListAddr, fn: (steps: WorkflowStep[]) => WorkflowStep[]): WorkflowDefinition {
  if (addr.parent === null) return { ...def, steps: fn(def.steps) };
  return updateStep(def, addr.parent, (s) => setChildList(s, addr.key, fn(childList(s, addr.key))));
}

export function locate(steps: WorkflowStep[], id: string, addr: ListAddr = ROOT): { addr: ListAddr; index: number; list: WorkflowStep[] } | null {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.id === id) return { addr, index: i, list: steps };
    for (const c of childLists(s)) {
      const r = locate(c.steps, id, { parent: s.id, key: c.key });
      if (r) return r;
    }
  }
  return null;
}

export function insertStep(def: WorkflowDefinition, addr: ListAddr, index: number, step: WorkflowStep): WorkflowDefinition {
  return updateList(def, addr, (list) => [...list.slice(0, index), step, ...list.slice(index)]);
}

export function removeStep(def: WorkflowDefinition, id: string): WorkflowDefinition {
  return { ...def, steps: mapStep(def.steps, id, () => null) };
}

export function moveStep(def: WorkflowDefinition, id: string, delta: -1 | 1): WorkflowDefinition {
  const at = locate(def.steps, id);
  if (!at) return def;
  const to = at.index + delta;
  if (to < 0 || to >= at.list.length) return def;
  return updateList(def, at.addr, (list) => {
    const next = [...list];
    [next[at.index], next[to]] = [next[to]!, next[at.index]!];
    return next;
  });
}

/** Rewrites `steps.<old>` references for every renamed step id inside a value. */
export function renameRefs<T>(value: T, renames: Map<string, string>): T {
  if (!renames.size) return value;
  let json = JSON.stringify(value);
  for (const [from, to] of renames) json = json.replace(new RegExp(`\\bsteps\\.${from}\\b`, 'g'), `steps.${to}`);
  return JSON.parse(json) as T;
}

export function countRefs(def: WorkflowDefinition, id: string): number {
  return (JSON.stringify(def.steps).match(new RegExp(`\\bsteps\\.${id}\\b`, 'g')) ?? []).length;
}

export function renameStep(def: WorkflowDefinition, from: string, to: string): WorkflowDefinition {
  const steps = mapStep(def.steps, from, (s) => ({ ...s, id: to }));
  return { ...def, steps: renameRefs(steps, new Map([[from, to]])) };
}

function freshId(taken: Set<string>, base: string): string {
  const stem = (/^(.*?)(?:_\d+)?$/.exec(base)?.[1] || 'step').slice(0, 34);
  for (let i = 2; ; i++) {
    const id = `${stem}_${i}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** A deep copy of a step with fresh ids, its internal references following the new ids. */
export function cloneStep(def: WorkflowDefinition, step: WorkflowStep): WorkflowStep {
  const taken = new Set(allSteps(def).map((s) => s.id));
  const renames = new Map<string, string>();
  const walk = (s: WorkflowStep): WorkflowStep => {
    const id = freshId(taken, s.id);
    renames.set(s.id, id);
    let n: WorkflowStep = { ...(structuredClone(s) as WorkflowStep), id };
    for (const c of childLists(s)) n = setChildList(n, c.key, c.steps.map(walk));
    return n;
  };
  return renameRefs(walk(step), renames);
}

export function duplicateStep(def: WorkflowDefinition, id: string): { def: WorkflowDefinition; id: string | null } {
  const at = locate(def.steps, id);
  if (!at) return { def, id: null };
  const copy = cloneStep(def, at.list[at.index]!);
  return { def: insertStep(def, at.addr, at.index + 1, copy), id: copy.id };
}

/** Steps whose results a step can read: everything that has finished before it on the way down. */
export function stepsBefore(steps: WorkflowStep[], id: string): WorkflowStep[] | null {
  const acc: WorkflowStep[] = [];
  for (const s of steps) {
    if (s.id === id) return acc;
    for (const c of childLists(s)) {
      const inner = stepsBefore(c.steps, id);
      if (inner) return [...acc, ...inner];
    }
    walkSteps([s], (x) => acc.push(x));
  }
  return null;
}

/** The composite steps around a step, outermost first, with the child list it sits in. */
export function ancestors(steps: WorkflowStep[], id: string, chain: Array<{ step: WorkflowStep; key: string }> = []): Array<{ step: WorkflowStep; key: string }> | null {
  for (const s of steps) {
    if (s.id === id) return chain;
    for (const c of childLists(s)) {
      const r = ancestors(c.steps, id, [...chain, { step: s, key: c.key }]);
      if (r) return r;
    }
  }
  return null;
}

/** Output fields of a step for the data picker (`steps.<id>.output.<key>`). */
export function outputKeys(step: WorkflowStep): string[] {
  switch (step.kind) {
    case 'action': {
      if (step.action === 'util.set') return Object.keys((step.inputs?.values as Record<string, unknown> | undefined) ?? {});
      return ACTION_MAP[step.action]?.output ?? [];
    }
    case 'if':
      return ['branch', 'value'];
    case 'switch':
      return ['value', 'case'];
    case 'foreach':
      return ['count', 'succeeded', 'failed', 'results'];
    case 'parallel':
      return ['branches'];
    case 'approval':
      return ['approved', 'decision', 'decidedBy', 'comment', 'timedOut'];
    case 'wait':
      return ['waitedSec', 'until'];
    default:
      return [];
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether a step can change production systems. A plain HTTP read (GET or HEAD) does not. */
export function isRiskyStep(s: WorkflowStep): boolean {
  if (s.kind !== 'action' || !ACTION_MAP[s.action]?.risky) return false;
  if (s.action === 'http.request') {
    const method = s.inputs.method ?? 'GET';
    return !(typeof method === 'string' && SAFE_METHODS.has(method.trim().toUpperCase()));
  }
  return true;
}

/** Risky actions (they change production systems) with no approval step before them. */
export function riskyWithoutApproval(def: WorkflowDefinition): string[] {
  const out: string[] = [];
  walkSteps(def.steps, (s) => {
    if (s.disabled || !isRiskyStep(s)) return;
    const before = stepsBefore(def.steps, s.id) ?? [];
    if (!before.some((b) => b.kind === 'approval' && !b.disabled)) out.push(s.id);
  });
  return out;
}

export const STEP_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
