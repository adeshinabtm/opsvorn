import { and, eq, ne } from 'drizzle-orm';
import { formatZodError } from '../checks/index';
import { gitopsBindings, gitopsSources } from '../db/schema';
import type { Ctx } from '../engine/context';
import { ROLE_RANK, type Role } from '../shared/types';
import { currentKeys } from '../lib/former-name';
import { ApiCallError, apiErrorMessage, type KindIO } from './io';
import { MASK } from './kinds/common';
import { ensureKinds } from './kinds/index';
import { getKind, kindOrder, Refs, type KindContext, type ResourceKind } from './registry';
import { isMarker, loadSecretData, resolveRefs, secretMarker, secretRefEntry } from './secrets';
import { ID_ANNOTATION, type ApplyItem, type ChangeAction, type DiffEntry, type PlanChange, type PlanIssue, type PlanResult, type PlanSummary, type SourcedDocument } from './types';
import { clone, deepEqual, diffPaths, getPath, hashValue, isPlainObject, parsePath, pathToString, pick, setPath, topoSort, type PathSeg } from './util';

ensureKinds();

export type Binding = typeof gitopsBindings.$inferSelect;

/** Who is applying, and on behalf of which source. */
export interface Scope {
  /** Git source the documents come from; null for documents applied from the CLI, API or UI. */
  sourceId: string | null;
  /** cli | api | ui | sync | import | drift */
  origin: string;
  commit?: string | null;
  userId: string | null;
  role: Role;
}

export interface PlanOptions {
  /** Delete resources that are managed by code but no longer defined. */
  prune?: boolean;
  /** Without a source, prune only these kinds (default: the kinds in the documents). */
  pruneKinds?: string[];
  /** Take over resources managed by another source. */
  takeOver?: boolean;
  /** Values for `envRef` references. */
  env?: Record<string, string>;
}

export const UNKNOWN_SECRET = '(secret:unknown)';
const key = (kind: string, name: string) => `${kind}/${name}`;

/** Live state shared by everything a plan or apply does. */
export interface Session {
  ctx: Ctx;
  io: KindIO;
  refs: Refs;
  cache: Map<string, unknown>;
  live: Map<string, Map<string, any>>;
  loadErrors: Map<string, string>;
}

export function kindContext(s: Session, sink: string[]): KindContext {
  return { ctx: s.ctx, io: s.io, refs: s.refs, cache: s.cache, warn: (m) => sink.push(m) };
}

/** A kind plus every kind it (transitively) references. */
export function kindClosure(names: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const visit = (n: string) => {
    const k = getKind(n);
    if (!k || out.has(n)) return;
    out.add(n);
    k.dependsOn.forEach(visit);
  };
  for (const n of names) visit(n);
  return out;
}

/**
 * Lists live resources of the given kinds and declares the names of resources managed by code. Call `sealRefs`
 * once every other name is declared.
 */
export async function openSession(ctx: Ctx, io: KindIO, kinds: Set<string>, bindings: Binding[]): Promise<Session> {
  const s: Session = { ctx, io, refs: new Refs(), cache: new Map(), live: new Map(), loadErrors: new Map() };
  for (const name of kindOrder()) {
    if (!kinds.has(name)) continue;
    const kind = getKind(name)!;
    try {
      const items = await kind.list(kindContext(s, []));
      s.live.set(name, new Map(items.map((it) => [kind.idOf(it), it])));
    } catch (err) {
      s.loadErrors.set(name, apiErrorMessage(err));
      s.live.set(name, new Map());
    }
  }
  for (const b of bindings) if (s.live.get(b.kind)?.has(b.resourceId)) s.refs.declare(b.kind, b.name, b.resourceId);
  return s;
}

/** Registers every live resource for reference resolution (after all names are declared). */
export function sealRefs(s: Session) {
  registerLive(s, s.live.keys());
  s.refs.finalize();
}

function registerLive(s: Session, kinds: Iterable<string>) {
  for (const name of kinds) {
    const kind = getKind(name);
    if (!kind) continue;
    for (const [id, item] of s.live.get(name) ?? []) {
      const display = kind.displayOf?.(item) ?? kind.nameOf(item);
      s.refs.live(name, id, String(display ?? id), [kind.nameOf(item), ...(kind.aliasesOf?.(item) ?? [])].filter(Boolean).map(String));
    }
  }
}

/** Re-reads some kinds after writes. */
export async function refreshKinds(s: Session, kinds: Iterable<string>) {
  s.cache.clear();
  const names = [...kinds];
  for (const name of names) {
    const kind = getKind(name)!;
    try {
      const items = await kind.list(kindContext(s, []));
      s.live.set(name, new Map(items.map((it) => [kind.idOf(it), it])));
    } catch (err) {
      s.loadErrors.set(name, apiErrorMessage(err));
    }
  }
  registerLive(s, names);
}

// ---------------------------------------------------------------- comparable forms

/** Every path that holds a secret in either version (plus paths known from earlier applies). */
export function secretPathsFor(kind: ResourceKind, specs: Array<Record<string, unknown> | null | undefined>, extra: Array<PathSeg[] | string> = []): PathSeg[][] {
  const out = new Map<string, PathSeg[]>();
  for (const s of specs) if (s) for (const p of kind.secretPaths?.(s as never) ?? []) out.set(pathToString(p), p);
  for (const p of extra) {
    const segs = typeof p === 'string' ? parsePath(p) : p;
    out.set(pathToString(segs), segs);
  }
  return [...out.values()];
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

/** A live spec with secret values replaced by markers (masked values use the markers recorded at apply time). */
export function liveComparable(ctx: Ctx, liveSpec: Record<string, unknown>, paths: PathSeg[][], known: Record<string, string>): Record<string, unknown> {
  const out = clone(liveSpec) ?? {};
  for (const p of paths) {
    const v = getPath(liveSpec, p);
    if (!present(v)) continue;
    setPath(out, p, v === MASK ? (known[pathToString(p)] ?? UNKNOWN_SECRET) : isMarker(v) ? v : secretMarker(ctx, v));
  }
  return out;
}

/** A desired spec with secret values replaced by markers; a mask means "keep the stored value". */
export function desiredComparable(ctx: Ctx, desired: Record<string, unknown>, paths: PathSeg[][], liveCmp: Record<string, unknown> | null): Record<string, unknown> {
  const out = clone(desired) ?? {};
  for (const p of paths) {
    const v = getPath(desired, p);
    if (!present(v)) continue;
    setPath(out, p, v === MASK ? (getPath(liveCmp, p) ?? UNKNOWN_SECRET) : isMarker(v) ? v : secretMarker(ctx, v));
  }
  return out;
}

const markSecret = (e: DiffEntry): DiffEntry => (isMarker(e.before) || isMarker(e.after) ? { ...e, secret: true } : e);

/**
 * Three-way diff: a difference between live and desired is reported when the desired value changed since the last
 * apply, or the live value changed since then (drift). Differences that already existed right after the last apply
 * are API normalization (defaults, formatting) and are ignored.
 */
export function threeWayDiff(liveCmp: Record<string, unknown>, desiredCmp: Record<string, unknown>, binding: Pick<Binding, 'lastApplied' | 'liveSnapshot'> | null): DiffEntry[] {
  const raw = diffPaths(liveCmp, desiredCmp);
  const kept = binding
    ? raw.filter((d) => !deepEqual(getPath(desiredCmp, d.segs), getPath(binding.lastApplied, d.segs)) || !deepEqual(getPath(liveCmp, d.segs), getPath(binding.liveSnapshot, d.segs)))
    : raw;
  return kept.map((d) => markSecret(d.entry));
}

/** Differences between the live state right after the last apply and now, for the fields managed by code. */
export function driftDiff(liveCmpFull: Record<string, unknown>, binding: Pick<Binding, 'lastApplied' | 'liveSnapshot'>): DiffEntry[] {
  const managed = Object.keys(binding.lastApplied ?? {});
  return diffPaths(pick(binding.liveSnapshot ?? {}, managed), pick(liveCmpFull, managed)).map((d) => markSecret(d.entry));
}

// ---------------------------------------------------------------- plan

export interface Target {
  kind: ResourceKind;
  name: string;
  sd: SourcedDocument | null;
  binding: Binding | null;
  live: any | null;
  id: string | null;
  action: ChangeAction;
  adopt: boolean;
  /** Binding name this document takes over (rename). */
  renameFrom?: string;
  /** API-ready desired spec (secret values resolved). */
  desired: Record<string, unknown> | null;
  desiredCmp: Record<string, unknown> | null;
  liveSpec: Record<string, unknown> | null;
  liveCmpFull: Record<string, unknown> | null;
  secretPaths: PathSeg[][];
  /** Stored secret keys the document references, with their spec paths (`secretRefEntry`). */
  secretRefs: string[];
  /** Keys (`Kind/name`) of the resources this one references. */
  deps: string[];
  change: PlanChange;
  errors: string[];
}

export interface PlanRun {
  result: PlanResult;
  /** Changes in apply order (creates/updates/noops, then deletes). */
  targets: Target[];
  session: Session;
}

export interface ParsedInput {
  docs: SourcedDocument[];
  errors?: PlanIssue[];
  warnings?: PlanIssue[];
}

async function sourceNames(ctx: Ctx): Promise<Map<string, string>> {
  const rows = await ctx.db.select({ id: gitopsSources.id, name: gitopsSources.name }).from(gitopsSources);
  return new Map(rows.map((r) => [r.id, r.name]));
}

const ownerLabel = (b: Binding, sources: Map<string, string>) => (b.sourceId ? `Git source "${sources.get(b.sourceId) ?? b.sourceId}"` : 'manual applies (CLI, API or UI)');

export async function computePlan(ctx: Ctx, io: KindIO, input: ParsedInput, scope: Scope, opts: PlanOptions = {}): Promise<PlanRun> {
  const errors: PlanIssue[] = [...(input.errors ?? [])];
  const warnings: PlanIssue[] = [...(input.warnings ?? [])];
  const docs = input.docs;
  const bindings = await ctx.db.select().from(gitopsBindings);
  const sources = await sourceNames(ctx);
  const inScope = (b: Binding) => (b.sourceId ?? null) === scope.sourceId;
  const docKeys = new Set(docs.map((d) => key(d.doc.kind, d.doc.metadata.name)));
  const docKinds = [...new Set(docs.map((d) => d.doc.kind))];
  const pruneKinds = (opts.pruneKinds ?? []).filter((k) => getKind(k));
  for (const k of opts.pruneKinds ?? []) if (!getKind(k)) warnings.push({ message: `Unknown kind "${k}" in pruneKinds was ignored` });

  // Bindings that a prune (or an orphan warning) may concern.
  const pruneCandidates = bindings.filter((b) => {
    if (!getKind(b.kind) || docKeys.has(key(b.kind, b.name))) return false;
    if (scope.sourceId) return b.sourceId === scope.sourceId;
    return !b.sourceId && !!opts.prune && (pruneKinds.length ? pruneKinds : docKinds).includes(b.kind);
  });

  const s = await openSession(ctx, io, kindClosure([...docKinds, ...pruneCandidates.map((b) => b.kind)]), bindings);
  const bindingByName = new Map(bindings.map((b) => [key(b.kind, b.name), b]));
  const bindingById = new Map(bindings.map((b) => [key(b.kind, b.resourceId), b]));
  const claimed = new Map<string, string>();
  const renamed = new Set<string>();
  const targets: Target[] = [];

  // 1. Match every document with a live resource.
  for (const sd of docs) {
    const kind = getKind(sd.doc.kind)!;
    const name = sd.doc.metadata.name;
    const t: Target = {
      kind,
      name,
      sd,
      binding: null,
      live: null,
      id: null,
      action: 'create',
      adopt: false,
      desired: null,
      desiredCmp: null,
      liveSpec: null,
      liveCmpFull: null,
      secretPaths: [],
      secretRefs: [],
      deps: [],
      errors: [],
      change: { kind: kind.kind, name, display: name, action: 'create', id: null, file: sd.file, index: sd.index, diff: [], liveHash: null, specHash: null, warnings: [] },
    };
    targets.push(t);
    const warn = (m: string) => t.change.warnings.push(m);
    const loadError = s.loadErrors.get(kind.kind);
    if (loadError) {
      t.errors.push(`Could not read ${kind.kind} resources: ${loadError}`);
      continue;
    }
    const liveMap = s.live.get(kind.kind)!;
    const b = bindingByName.get(key(kind.kind, name));
    if (b) {
      if (!inScope(b)) {
        if (b.sourceId && !opts.takeOver) {
          t.errors.push(`${kind.kind} "${name}" is managed by ${ownerLabel(b, sources)}; change it there, or apply with takeOver to move it`);
          continue;
        }
        warn(`Taking over from ${ownerLabel(b, sources)}`);
        t.change.takeOver = true;
      }
      t.binding = b;
      t.live = liveMap.get(b.resourceId) ?? null;
      if (!t.live) warn('The resource was deleted outside of config as code; it will be created again');
    } else {
      const annotated = sd.doc.metadata.annotations?.[ID_ANNOTATION];
      if (annotated) {
        t.live = liveMap.get(annotated) ?? null;
        if (!t.live) warn(`No ${kind.kind} has id ${annotated} (${ID_ANNOTATION}); matching by name instead`);
      }
      if (!t.live) {
        const wanted = String(sd.doc.spec[kind.nameField] ?? name);
        const all = [...liveMap.values()];
        let matches = all.filter((l) => kind.nameOf(l) === wanted);
        if (!matches.length) matches = all.filter((l) => String(kind.nameOf(l) ?? '').toLowerCase() === wanted.toLowerCase());
        const free = matches.filter((l) => {
          const lb = bindingById.get(key(kind.kind, kind.idOf(l)));
          return !lb || (inScope(lb) && !docKeys.has(key(lb.kind, lb.name))) || (opts.takeOver && !docKeys.has(key(lb.kind, lb.name)));
        });
        if (free.length > 1) {
          t.errors.push(
            `${free.length} existing ${kind.kind} resources have ${kind.nameField} "${wanted}"; add the annotation ${ID_ANNOTATION} with the id of the one to manage (${free.map((l) => kind.idOf(l)).join(', ')})`,
          );
          continue;
        }
        if (free.length === 1) t.live = free[0];
        else if (matches.length) {
          const lb = bindingById.get(key(kind.kind, kind.idOf(matches[0])))!;
          t.errors.push(`${kind.kind} "${wanted}" already exists and is managed as "${lb.name}" by ${ownerLabel(lb, sources)}; use that name or remove it there first`);
          continue;
        }
      }
      if (t.live) {
        const lb = bindingById.get(key(kind.kind, kind.idOf(t.live)));
        if (!lb) t.adopt = true;
        else if (docKeys.has(key(lb.kind, lb.name))) {
          t.errors.push(`This document and "${lb.name}" both describe ${kind.kind} ${kind.idOf(t.live)}`);
          continue;
        } else if (!inScope(lb) && lb.sourceId && !opts.takeOver) {
          t.errors.push(`${kind.kind} ${kind.idOf(t.live)} is managed as "${lb.name}" by ${ownerLabel(lb, sources)}`);
          continue;
        } else {
          t.binding = lb;
          t.renameFrom = lb.name;
          t.change.renamedFrom = lb.name;
          if (!inScope(lb)) {
            t.change.takeOver = true;
            warn(`Taking over from ${ownerLabel(lb, sources)}`);
          }
          renamed.add(key(lb.kind, lb.name));
        }
      }
    }
    if (t.live) {
      t.id = kind.idOf(t.live);
      const prev = claimed.get(key(kind.kind, t.id!));
      if (prev) {
        t.errors.push(`"${name}" and "${prev}" both describe the same ${kind.kind} (${t.id})`);
        t.live = null;
        t.id = null;
        continue;
      }
      claimed.set(key(kind.kind, t.id!), name);
    }
  }

  for (const t of targets) if (t.id || !s.refs.isDeclared(t.kind.kind, t.name)) s.refs.declare(t.kind.kind, t.name, t.id);
  sealRefs(s);

  // 2. Resolve, validate and diff every document.
  const secretData = await loadSecretData(ctx);
  const canUseSecrets = ROLE_RANK[scope.role] >= ROLE_RANK.admin;
  for (const t of targets) {
    if (t.errors.length) continue;
    await evaluate(ctx, s, t, { secretData, canUseSecrets, env: opts.env ?? {} });
  }

  // 3. Deletions.
  const deletes: Target[] = [];
  for (const b of pruneCandidates) {
    if (renamed.has(key(b.kind, b.name)) || claimed.has(key(b.kind, b.resourceId))) continue;
    const kind = getKind(b.kind)!;
    if (!opts.prune) {
      warnings.push({ kind: b.kind, name: b.name, message: `${b.kind} "${b.name}" is no longer defined; it is kept because prune is off` });
      continue;
    }
    const live = s.live.get(b.kind)?.get(b.resourceId) ?? null;
    const t: Target = {
      kind,
      name: b.name,
      sd: null,
      binding: b,
      live,
      id: b.resourceId,
      action: 'delete',
      adopt: false,
      desired: null,
      desiredCmp: null,
      liveSpec: null,
      liveCmpFull: null,
      secretPaths: [],
      secretRefs: [],
      deps: [],
      errors: [],
      change: {
        kind: b.kind,
        name: b.name,
        display: live ? String(kind.displayOf?.(live) ?? kind.nameOf(live)) : b.name,
        action: 'delete',
        id: b.resourceId,
        file: b.path ?? undefined,
        diff: [],
        liveHash: b.liveHash,
        specHash: null,
        warnings: [],
      },
    };
    if (s.loadErrors.has(b.kind)) {
      t.errors.push(`Could not read ${b.kind} resources: ${s.loadErrors.get(b.kind)}`);
    } else if (!live) {
      t.change.warnings.push('Already deleted outside of config as code; only the record is removed');
    } else {
      const k = kindContext(s, t.change.warnings);
      t.liveSpec = (await kind.toSpec(live, k)) as Record<string, unknown>;
      t.secretPaths = secretPathsFor(kind, [t.liveSpec], Object.keys(b.secretHashes ?? {}));
      t.liveCmpFull = liveComparable(ctx, t.liveSpec, t.secretPaths, b.secretHashes ?? {});
      t.change.liveHash = hashValue(t.liveCmpFull);
      t.change.diff = diffPaths(pick(t.liveCmpFull, Object.keys(b.lastApplied ?? t.liveCmpFull)), {}).map((d) => markSecret(d.entry));
      for (const site of kind.references?.(t.liveSpec as never) ?? []) {
        const v = getPath(t.liveSpec, site.path);
        if (typeof v === 'string' && v) t.deps.push(key(site.kind, v));
      }
    }
    deletes.push(t);
  }

  // 4. Order: referenced kinds first; within a kind, referenced resources first. Deletes run last, in reverse.
  const order = kindOrder();
  const rank = (t: Target) => order.indexOf(t.kind.kind);
  const ok = targets.filter((t) => !t.errors.length);
  const sorted = topoSort(
    [...ok].sort((a, b) => rank(a) - rank(b)),
    (t) => key(t.kind.kind, t.name),
    (t) => t.deps,
  );
  // Deletes run in reverse dependency order: a composite monitor goes before the monitors it combines.
  const okDeletes = topoSort(
    deletes.filter((t) => !t.errors.length).sort((a, b) => rank(a) - rank(b)),
    (t) => key(t.kind.kind, t.name),
    (t) => t.deps,
  ).reverse();
  for (const t of [...targets, ...deletes]) {
    for (const message of t.errors) errors.push({ kind: t.kind.kind, name: t.name, file: t.sd?.file, index: t.sd?.index, message });
  }

  const changes = [...sorted, ...okDeletes].map((t) => t.change);
  const summary: PlanSummary = { create: 0, adopt: 0, update: 0, delete: 0, noop: 0, errors: errors.length, warnings: warnings.length };
  for (const c of changes) {
    summary[c.action]++;
    if (c.adopt) summary.adopt++;
    summary.warnings += c.warnings.length;
  }
  return {
    result: { changes, errors, warnings, summary, prune: !!opts.prune, pruneKinds },
    targets: [...sorted, ...okDeletes],
    session: s,
  };
}

interface EvalEnv {
  secretData: Map<string, Record<string, string>>;
  canUseSecrets: boolean;
  env: Record<string, string>;
}

async function evaluate(ctx: Ctx, s: Session, t: Target, env: EvalEnv) {
  const { kind, sd } = t;
  const k = kindContext(s, t.change.warnings);
  const warn = (m: string) => t.change.warnings.push(m);
  const resolveErrors: string[] = [];
  const { spec: resolved, uses } = resolveRefs(sd!.doc.spec, env.canUseSecrets ? env.secretData : new Map(), env.env, resolveErrors);
  if (resolveErrors.length) {
    t.errors.push(...resolveErrors);
    return;
  }
  let spec = (isPlainObject(resolved) ? resolved : {}) as Record<string, unknown>;
  if (spec[kind.nameField] === undefined) spec[kind.nameField] = t.name;

  if (t.live) t.liveSpec = clone((await kind.toSpec(t.live, k)) as Record<string, unknown>);

  for (const u of uses) {
    if (u.value !== undefined) continue;
    const where = pathToString(u.path);
    if (!env.canUseSecrets) {
      if (!t.live) {
        t.errors.push(`${where}: only admins can apply stored secrets (secretRef ${u.name}/${u.key})`);
        continue;
      }
      warn(`${where}: stored secrets are only applied by admins; the current value is kept`);
    } else if (!env.secretData.has(u.name)) {
      if (!t.live) {
        t.errors.push(`${where}: secret "${u.name}" does not exist (create it under Config as code → Secrets)`);
        continue;
      }
      warn(`${where}: secret "${u.name}" does not exist; the current value is kept`);
    } else {
      if (!t.live) {
        t.errors.push(`${where}: secret "${u.name}" has no key "${u.key}"`);
        continue;
      }
      warn(`${where}: secret "${u.name}" has no key "${u.key}"; the current value is kept`);
    }
    setPath(spec, u.path, getPath(t.liveSpec, u.path) ?? MASK);
  }
  if (t.errors.length) return;

  const parsed = kind.schema.safeParse(spec);
  if (!parsed.success) {
    t.errors.push(formatZodError(parsed.error));
    return;
  }
  spec = parsed.data as Record<string, unknown>;

  for (const site of kind.references?.(spec as never) ?? []) {
    const v = getPath(spec, site.path);
    if (typeof v !== 'string') continue;
    const where = pathToString(site.path);
    const loadError = s.loadErrors.get(site.kind);
    if (loadError) {
      t.errors.push(`${where}: could not read ${site.kind} resources (${loadError})`);
      continue;
    }
    try {
      const c = s.refs.canonical(site.kind, v);
      if (c === null) t.errors.push(`${where}: no ${site.kind} named "${v}" exists or is defined in these documents`);
      else {
        setPath(spec, site.path, c);
        t.deps.push(key(site.kind, c));
      }
    } catch (err) {
      t.errors.push(`${where}: ${apiErrorMessage(err)}`);
    }
  }
  if (t.errors.length) return;

  try {
    spec = ((await kind.normalize?.(spec as never, k)) ?? spec) as Record<string, unknown>;
  } catch (err) {
    t.errors.push(apiErrorMessage(err));
    return;
  }
  spec = clone(spec);

  if (t.liveSpec) {
    for (const f of kind.immutable ?? []) {
      if (spec[f] !== undefined && t.liveSpec[f] !== undefined && !deepEqual(spec[f], t.liveSpec[f])) {
        t.errors.push(`${f} cannot change (${JSON.stringify(t.liveSpec[f])} → ${JSON.stringify(spec[f])}); delete the resource and create a new one under another metadata.name`);
      }
    }
    if (t.errors.length) return;
  }

  const known = t.binding && t.live && t.binding.resourceId === t.id ? (t.binding.secretHashes ?? {}) : {};
  t.secretPaths = secretPathsFor(kind, [spec, t.liveSpec], [...uses.map((u) => u.path), ...Object.keys(known)]);
  t.secretRefs = [...new Set(uses.map(secretRefEntry))].sort();
  t.desired = spec;
  t.liveCmpFull = t.liveSpec ? liveComparable(ctx, t.liveSpec, t.secretPaths, known) : null;
  t.desiredCmp = desiredComparable(ctx, spec, t.secretPaths, t.liveCmpFull);

  const display = String(kind.displayName?.(spec as never) ?? spec[kind.nameField] ?? t.name);
  t.change.display = display;
  t.change.id = t.id;
  t.change.specHash = hashValue(t.desiredCmp);
  t.change.liveHash = t.liveCmpFull ? hashValue(t.liveCmpFull) : null;
  if (!t.liveCmpFull) {
    t.action = 'create';
    t.change.diff = diffPaths({}, t.desiredCmp).map((d) => markSecret(d.entry));
  } else {
    const sameResource = t.binding && t.binding.resourceId === t.id ? t.binding : null;
    t.change.diff = threeWayDiff(pick(t.liveCmpFull, Object.keys(t.desiredCmp)), t.desiredCmp, sameResource);
    t.action = t.change.diff.length ? 'update' : 'noop';
  }
  t.change.action = t.action;
  if (t.adopt) t.change.adopt = true;
}

// ---------------------------------------------------------------- apply

export interface ApplyOutcome extends PlanResult {
  status: 'applied' | 'partial' | 'failed' | 'invalid' | 'noop';
  results: ApplyItem[];
}

/**
 * Plans the documents again and applies the result. With `approved`, only changes that are still identical to the
 * approved plan are applied; everything else is reported as skipped.
 */
export async function applyDocuments(ctx: Ctx, io: KindIO, input: ParsedInput, scope: Scope, opts: PlanOptions = {}, approved: PlanChange[] | null = null): Promise<ApplyOutcome> {
  return ctx.mutex.run('gitops:apply', async () => {
    const run = await computePlan(ctx, io, input, scope, opts);
    const plan = run.result;
    if (plan.errors.length) return { ...plan, status: 'invalid', results: [] };

    const changed = (t: Target) => t.action !== 'noop' || t.adopt || !!t.change.renamedFrom || !!t.change.takeOver;
    const forbidden = new Set<string>();
    for (const t of run.targets) if (changed(t) && ROLE_RANK[scope.role] < ROLE_RANK[t.kind.writeRole]) forbidden.add(t.kind.kind);
    if (forbidden.size) {
      const errors = [...forbidden].map((kind) => ({ kind, message: `Changing ${kind} resources needs the ${getKind(kind)!.writeRole} role` }));
      return { ...plan, errors, summary: { ...plan.summary, errors: errors.length }, status: 'invalid', results: [] };
    }

    const approvedBy = approved ? new Map(approved.map((c) => [key(c.kind, c.name), c])) : null;
    const s = run.session;
    const results: ApplyItem[] = [];
    const failed = new Set<string>();
    const done: Target[] = [];
    for (const t of run.targets) {
      const item: ApplyItem = { kind: t.kind.kind, name: t.name, action: t.action, id: t.id, ok: true };
      results.push(item);
      const k = kindContext(s, t.change.warnings);
      if (approvedBy && t.action !== 'noop') {
        const a = approvedBy.get(key(t.kind.kind, t.name));
        if (!a || a.action !== t.action || a.liveHash !== t.change.liveHash || (a.specHash ?? null) !== (t.change.specHash ?? null)) {
          item.ok = false;
          item.skipped = 'Changed since the plan was made; plan again to apply it';
          failed.add(key(t.kind.kind, t.name));
          continue;
        }
      }
      const self = key(t.kind.kind, t.name);
      const skipped = blockedReason(t, self, run.targets, failed);
      if (skipped) {
        item.ok = false;
        item.skipped = skipped;
        failed.add(self);
        continue;
      }
      try {
        if (t.action === 'create') {
          t.id = await t.kind.create(k, t.desired!);
          item.id = t.id;
          s.refs.created(t.kind.kind, t.name, t.id);
        } else if (t.action === 'update') {
          const changedSecrets = new Set(
            t.secretPaths.filter((p) => !deepEqual(getPath(t.desiredCmp, p), getPath(t.liveCmpFull, p))).map((p) => pathToString(p)),
          );
          await t.kind.update(k, t.id!, { ...(t.liveSpec ?? {}), ...t.desired! }, t.live, { changedSecrets });
        } else if (t.action === 'delete' && t.live) {
          try {
            await t.kind.remove(k, t.id!, t.live);
          } catch (err) {
            if (!(err instanceof ApiCallError && err.status === 404)) throw err;
          }
        }
        done.push(t);
      } catch (err) {
        item.ok = false;
        item.error = apiErrorMessage(err);
        failed.add(key(t.kind.kind, t.name));
      }
    }

    // Record what is now managed, from a fresh read of everything that was written.
    const written = new Set(done.filter((t) => t.action === 'create' || t.action === 'update').map((t) => t.kind.kind));
    if (written.size) await refreshKinds(s, written);
    for (const t of done) {
      const item = results.find((r) => r.kind === t.kind.kind && r.name === t.name)!;
      try {
        if (t.action === 'delete') await ctx.db.delete(gitopsBindings).where(and(eq(gitopsBindings.kind, t.kind.kind), eq(gitopsBindings.name, t.name)));
        else await recordBinding(ctx, s, t, scope);
      } catch (err) {
        item.ok = false;
        item.error = `Applied, but recording it failed: ${apiErrorMessage(err)}`;
      }
    }

    // Adopting, renaming or taking over a resource counts as work even when its spec is unchanged.
    const acted = results.filter((_, i) => changed(run.targets[i]!));
    const status: ApplyOutcome['status'] = !acted.length
      ? results.some((r) => !r.ok)
        ? 'failed'
        : 'noop'
      : acted.every((r) => r.ok)
        ? 'applied'
        : acted.some((r) => r.ok)
          ? 'partial'
          : 'failed';
    return { ...plan, status, results };
  });
}

/** Why a target cannot run: something it needs was not applied, or (for a delete) a resource using it was not deleted. */
function blockedReason(t: Target, self: string, targets: Target[], failed: Set<string>): string | null {
  if (t.action === 'delete') {
    const user = targets.find((o) => o.action === 'delete' && o.deps.includes(self) && failed.has(key(o.kind.kind, o.name)));
    return user ? `Used by ${key(user.kind.kind, user.name)}, which was not deleted` : null;
  }
  const dep = t.deps.find((d) => failed.has(d));
  return dep ? `Depends on ${dep}, which was not applied` : null;
}

async function recordBinding(ctx: Ctx, s: Session, t: Target, scope: Scope) {
  const kind = t.kind;
  let liveCmpFull = t.liveCmpFull;
  const secretHashes: Record<string, string> = {};
  for (const p of t.secretPaths) {
    const v = getPath(t.desiredCmp, p);
    if (typeof v === 'string' && isMarker(v)) secretHashes[pathToString(p)] = v;
  }
  if (t.action !== 'noop' || !liveCmpFull) {
    const live = s.live.get(kind.kind)?.get(t.id!);
    if (!live) throw new Error('the resource could not be read back');
    const liveSpec = clone((await kind.toSpec(live, kindContext(s, t.change.warnings))) as Record<string, unknown>);
    liveCmpFull = liveComparable(ctx, liveSpec, secretPathsFor(kind, [liveSpec], t.secretPaths), secretHashes);
  }
  const md = t.sd?.doc.metadata;
  const b = t.binding;
  if (
    t.action === 'noop' &&
    b &&
    !t.adopt &&
    !t.renameFrom &&
    b.resourceId === t.id &&
    (b.sourceId ?? null) === scope.sourceId &&
    b.origin === scope.origin &&
    (b.path ?? null) === (t.sd?.file ?? null) &&
    (b.commit ?? null) === (scope.commit ?? null) &&
    b.specHash === hashValue(t.desiredCmp) &&
    b.liveHash === hashValue(liveCmpFull) &&
    b.driftStatus === 'in_sync' &&
    deepEqual(b.secretRefs ?? [], t.secretRefs) &&
    deepEqual(b.labels ?? {}, md?.labels ?? {}) &&
    deepEqual(currentKeys(b.annotations ?? {}), md?.annotations ?? {})
  ) {
    return;
  }
  const now = new Date();
  const values = {
    resourceId: t.id!,
    sourceId: scope.sourceId,
    origin: scope.origin,
    path: t.sd?.file ?? null,
    commit: scope.commit ?? null,
    specHash: hashValue(t.desiredCmp),
    liveHash: hashValue(liveCmpFull),
    lastApplied: t.desiredCmp ?? {},
    liveSnapshot: liveCmpFull,
    secretHashes,
    secretRefs: t.secretRefs,
    labels: md?.labels ?? {},
    annotations: md?.annotations ?? {},
    driftStatus: 'in_sync',
    drift: [],
    driftError: null,
    driftCheckedAt: now,
    driftNotifiedAt: null,
  };
  const touch = t.action !== 'noop' || t.adopt || !t.binding ? { appliedBy: scope.userId, appliedAt: now } : {};
  await ctx.db
    .delete(gitopsBindings)
    .where(and(eq(gitopsBindings.kind, kind.kind), eq(gitopsBindings.resourceId, t.id!), ne(gitopsBindings.name, t.name)));
  await ctx.db
    .insert(gitopsBindings)
    .values({ kind: kind.kind, name: t.name, ...values, appliedBy: scope.userId, appliedAt: now })
    .onConflictDoUpdate({ target: [gitopsBindings.kind, gitopsBindings.name], set: { ...values, ...touch } });
}
