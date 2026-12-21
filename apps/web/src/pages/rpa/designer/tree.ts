// Pure, immutable operations on a bot's step tree, used by the designer.
import { stepDef, type RpaBlockName, type RpaDefinition, type RpaStep } from '@shared/rpa';

/** Where a step sits: in the root list (parentId null) or in a block of a parent step. */
export interface StepLocation {
  parentId: string | null;
  block: RpaBlockName | null;
  index: number;
}

export function allIds(steps: RpaStep[], out = new Set<string>()): Set<string> {
  for (const s of steps) {
    out.add(s.id);
    for (const b of Object.values(s.blocks ?? {})) if (b) allIds(b, out);
  }
  return out;
}

function freshId(taken: Set<string>, type: string): string {
  const base = type.replace(/[^A-Za-z0-9]/g, '').toLowerCase() || 'step';
  for (let i = 1; ; i++) {
    const id = `${base}_${i}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** A short id that is unique in the definition, e.g. "click_3". */
export function uniqueId(steps: RpaStep[], type: string): string {
  return freshId(allIds(steps), type);
}

export function locate(steps: RpaStep[], id: string, parentId: string | null = null, block: RpaBlockName | null = null): StepLocation | null {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.id === id) return { parentId, block, index: i };
    for (const [name, children] of Object.entries(s.blocks ?? {}) as Array<[RpaBlockName, RpaStep[] | undefined]>) {
      const hit = children ? locate(children, id, s.id, name) : null;
      if (hit) return hit;
    }
  }
  return null;
}

export function getStep(steps: RpaStep[], id: string): RpaStep | null {
  for (const s of steps) {
    if (s.id === id) return s;
    for (const b of Object.values(s.blocks ?? {})) {
      const hit = b ? getStep(b, id) : null;
      if (hit) return hit;
    }
  }
  return null;
}

function mapList(steps: RpaStep[], parentId: string | null, block: RpaBlockName | null, fn: (list: RpaStep[]) => RpaStep[]): RpaStep[] {
  if (parentId === null) return fn(steps);
  return steps.map((s) => {
    if (s.id === parentId && block) return { ...s, blocks: { ...s.blocks, [block]: fn(s.blocks?.[block] ?? []) } };
    if (!s.blocks) return s;
    let changed = false;
    const blocks: Partial<Record<RpaBlockName, RpaStep[]>> = {};
    for (const [name, children] of Object.entries(s.blocks) as Array<[RpaBlockName, RpaStep[] | undefined]>) {
      const next = children ? mapList(children, parentId, block, fn) : children;
      if (next !== children) changed = true;
      blocks[name] = next;
    }
    return changed ? { ...s, blocks } : s;
  });
}

export function updateStep(steps: RpaStep[], id: string, fn: (s: RpaStep) => RpaStep): RpaStep[] {
  return steps.map((s) => {
    if (s.id === id) return fn(s);
    if (!s.blocks) return s;
    const blocks: Partial<Record<RpaBlockName, RpaStep[]>> = {};
    for (const [name, children] of Object.entries(s.blocks) as Array<[RpaBlockName, RpaStep[] | undefined]>) blocks[name] = children ? updateStep(children, id, fn) : children;
    return { ...s, blocks };
  });
}

export function removeStep(steps: RpaStep[], id: string): RpaStep[] {
  const loc = locate(steps, id);
  if (!loc) return steps;
  return mapList(steps, loc.parentId, loc.block, (list) => list.filter((s) => s.id !== id));
}

export function insertStep(steps: RpaStep[], step: RpaStep, loc: StepLocation): RpaStep[] {
  return mapList(steps, loc.parentId, loc.block, (list) => {
    const next = [...list];
    next.splice(Math.max(0, Math.min(loc.index, next.length)), 0, step);
    return next;
  });
}

/** Whether `id` is `ancestorId` itself or nested anywhere inside it. */
export function isInside(steps: RpaStep[], id: string, ancestorId: string): boolean {
  const anc = getStep(steps, ancestorId);
  return Boolean(anc && (anc.id === id || allIds(Object.values(anc.blocks ?? {}).flatMap((b) => b ?? [])).has(id)));
}

/** Moves a step to a location expressed in the tree before the move. */
export function moveStep(steps: RpaStep[], id: string, to: StepLocation): RpaStep[] {
  if (to.parentId && isInside(steps, to.parentId, id)) return steps;
  const from = locate(steps, id);
  const step = getStep(steps, id);
  if (!from || !step) return steps;
  let index = to.index;
  const sameList = from.parentId === to.parentId && from.block === to.block;
  if (sameList && from.index < to.index) index -= 1;
  if (sameList && from.index === index) return steps;
  return insertStep(removeStep(steps, id), step, { ...to, index });
}

export function shiftStep(steps: RpaStep[], id: string, delta: -1 | 1): RpaStep[] {
  const loc = locate(steps, id);
  if (!loc) return steps;
  return mapList(steps, loc.parentId, loc.block, (list) => {
    const j = loc.index + delta;
    if (j < 0 || j >= list.length) return list;
    const next = [...list];
    [next[loc.index], next[j]] = [next[j]!, next[loc.index]!];
    return next;
  });
}

/** Deep copy with fresh ids; approval "re-run" references inside the copy follow it. */
export function cloneWithIds(step: RpaStep, existing: RpaStep[]): RpaStep {
  const taken = allIds(existing);
  const map = new Map<string, string>();
  const copy = (s: RpaStep): RpaStep => {
    const id = freshId(taken, s.type);
    map.set(s.id, id);
    const blocks = s.blocks ? Object.fromEntries(Object.entries(s.blocks).map(([k, v]) => [k, (v ?? []).map(copy)])) : undefined;
    return { ...structuredClone({ ...s, blocks: undefined }), id, ...(blocks ? { blocks } : {}) };
  };
  const remap = (s: RpaStep): RpaStep => ({
    ...s,
    args: s.type === 'approval' && typeof s.args.resumeFrom === 'string' && map.has(s.args.resumeFrom) ? { ...s.args, resumeFrom: map.get(s.args.resumeFrom) } : s.args,
    ...(s.blocks ? { blocks: Object.fromEntries(Object.entries(s.blocks).map(([k, v]) => [k, (v ?? []).map(remap)])) } : {}),
  });
  return remap(copy(step));
}

export function duplicateStep(steps: RpaStep[], id: string): { steps: RpaStep[]; newId: string | null } {
  const loc = locate(steps, id);
  const step = getStep(steps, id);
  if (!loc || !step) return { steps, newId: null };
  const copy = cloneWithIds(step, steps);
  if (copy.label) copy.label = `${copy.label} (copy)`;
  return { steps: insertStep(steps, copy, { ...loc, index: loc.index + 1 }), newId: copy.id };
}

/** Steps in execution order (depth-first, blocks in catalog order). */
export function stepOrder(steps: RpaStep[]): RpaStep[] {
  const out: RpaStep[] = [];
  const walk = (list: RpaStep[]) => {
    for (const s of list) {
      out.push(s);
      for (const b of stepDef(s.type)?.blocks ?? []) walk(s.blocks?.[b] ?? []);
    }
  };
  walk(steps);
  return out;
}

/** The most recent "Open URL" before a step, as a starting page for the element picker. */
export function lastUrlBefore(def: RpaDefinition, id: string): string | null {
  let url: string | null = null;
  for (const s of stepOrder(def.steps)) {
    if (s.id === id) break;
    if (s.type === 'goto' && !s.disabled && typeof s.args.url === 'string') url = s.args.url;
  }
  return url;
}

export function blockLabel(type: string, block: RpaBlockName): string {
  if (block === 'then') return 'Then';
  if (block === 'else') return 'Else';
  if (block === 'catch') return 'If it still fails';
  if (type === 'loop') return 'For each item';
  if (type === 'paginate') return 'On every page';
  if (type === 'try') return 'Try';
  return 'Steps';
}

/** Renames a step; approval "re-run from" references follow it. */
export function renameStepId(steps: RpaStep[], from: string, to: string): RpaStep[] {
  const walk = (list: RpaStep[]): RpaStep[] =>
    list.map((s) => ({
      ...s,
      id: s.id === from ? to : s.id,
      args: s.type === 'approval' && s.args.resumeFrom === from ? { ...s.args, resumeFrom: to } : s.args,
      ...(s.blocks ? { blocks: Object.fromEntries(Object.entries(s.blocks).map(([k, v]) => [k, walk(v ?? [])])) } : {}),
    }));
  return walk(steps);
}
