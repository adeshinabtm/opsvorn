import type { z } from 'zod';
import type { Ctx } from '../engine/context';
import type { Role } from '../shared/types';
import type { KindIO } from './io';
import { API_VERSION } from './types';
import { slugify, type PathSeg } from './util';

/** A place in a spec that names another resource. */
export interface RefSite {
  kind: string;
  path: PathSeg[];
}

export interface UpdateInfo {
  /** Secret paths (as `pathToString`) whose values changed; others hold the stored value or the mask. */
  changedSecrets: Set<string>;
}

/** What a kind adapter can use while reading or writing live resources. */
export interface KindContext {
  ctx: Ctx;
  io: KindIO;
  refs: Refs;
  /** Per-operation memo shared by all kinds (listings and lookups). */
  cache: Map<string, unknown>;
  warn(message: string): void;
}

/**
 * Adapter between a YAML resource kind and Opsvorn's REST API. Writes go through the API so validation,
 * permissions and audit logging behave exactly like the UI.
 */
export interface ResourceKind<Spec extends Record<string, any> = Record<string, any>, Live = any> {
  kind: string;
  /** Lowercase plural used in URLs and the CLI (`opsvornctl get monitors`). */
  plural: string;
  apiVersion?: string;
  description: string;
  category: string;
  /**
   * Spec field that identifies the resource in the product (name, title, slug or email). It defaults to
   * `metadata.name` and is how existing resources are adopted when a document has no binding yet.
   */
  nameField: string;
  /** Spec schema; strict objects so typos fail validation. */
  schema: z.ZodType<Spec>;
  example: Spec;
  /** Kinds this kind references (apply order). */
  dependsOn: string[];
  readRole: Role;
  writeRole: Role;
  /** Spec fields that cannot change after creation. */
  immutable?: string[];
  /** Human-friendly name of a desired resource (defaults to the `nameField` value). */
  displayName?(spec: Spec): string;
  references?(spec: Spec): RefSite[];
  secretPaths?(spec: Spec): PathSeg[][];
  /** Normalizes a parsed spec (defaults, validation) so it compares equal to what the API stores. */
  normalize?(spec: Spec, k: KindContext): Spec | Promise<Spec>;
  list(k: KindContext): Promise<Live[]>;
  idOf(live: Live): string;
  /** The `nameField` value of a live resource (the adoption key). */
  nameOf(live: Live): string;
  /** Human-friendly name of a live resource (defaults to `nameOf`). */
  displayOf?(live: Live): string;
  /** Other strings that identify a live resource in references. */
  aliasesOf?(live: Live): string[];
  /** Converts a live resource to its spec, with references as names. */
  toSpec(live: Live, k: KindContext): Spec | Promise<Spec>;
  create(k: KindContext, spec: Spec): Promise<string>;
  /** `spec` is the full desired spec (unmanaged fields are filled from the live resource). */
  update(k: KindContext, id: string, spec: Spec, live: Live, info: UpdateInfo): Promise<void>;
  remove(k: KindContext, id: string, live: Live): Promise<void>;
}

const kinds = new Map<string, ResourceKind>();

/** Registers a resource kind. Other teams can call this to make their resources manageable as code. */
export function registerResourceKind<S extends Record<string, any>, L>(def: ResourceKind<S, L>): void {
  kinds.set(def.kind, def as unknown as ResourceKind);
}

export function getKind(kind: string): ResourceKind | undefined {
  return kinds.get(kind);
}

export function allKinds(): ResourceKind[] {
  return [...kinds.values()];
}

export const apiVersionOf = (k: ResourceKind) => k.apiVersion ?? API_VERSION;

/** Kinds in dependency order (referenced kinds first). */
export function kindOrder(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const d of kinds.get(name)?.dependsOn ?? []) if (d !== name) visit(d);
    if (kinds.has(name)) out.push(name);
  };
  [...kinds.keys()].forEach(visit);
  return out;
}

export function findKind(name: string): ResourceKind | undefined {
  const n = name.toLowerCase();
  return allKinds().find((k) => k.kind.toLowerCase() === n || k.plural === n || k.plural.replace(/-/g, '') === n || `${k.kind.toLowerCase()}s` === n);
}

/**
 * Name ↔ id resolution for references. Documents refer to each other by `metadata.name`;
 * live resources that are not managed by code are found by display name, slug, email or id.
 * The slug is the document name export and the Resources tab give an unmanaged resource ("Ops webhook" → `ops-webhook`).
 */
export class Refs {
  private names = new Map<string, Map<string, string | null>>();
  private ids = new Map<string, Map<string, string>>();
  private aliases = new Map<string, Map<string, string | false>>();
  private folded = new Map<string, Map<string, string | false>>();
  private slugs = new Map<string, Map<string, string | false>>();
  private displays = new Map<string, Map<string, string>>();

  private bucket<T>(map: Map<string, Map<string, T>>, kind: string): Map<string, T> {
    let m = map.get(kind);
    if (!m) map.set(kind, (m = new Map()));
    return m;
  }

  /** Declares a canonical name: bound/adopted (`id`) or about to be created (`null`). */
  declare(kind: string, name: string, id: string | null) {
    this.bucket(this.names, kind).set(name, id);
    if (id) this.bucket(this.ids, kind).set(id, name);
  }

  isDeclared(kind: string, name: string): boolean {
    return this.names.get(kind)?.has(name) ?? false;
  }

  /** Records a live resource; its canonical name is kept if already declared. */
  live(kind: string, id: string, display: string, extra: string[] = []) {
    const byId = this.bucket(this.ids, kind);
    if (!byId.has(id)) byId.set(id, id);
    this.bucket(this.displays, kind).set(id, display);
    for (const a of [display, ...extra]) {
      if (!a) continue;
      const m = this.bucket(this.aliases, kind);
      const prev = m.get(a);
      m.set(a, prev === undefined || prev === id ? id : false);
      const f = this.bucket(this.folded, kind);
      const key = a.toLowerCase();
      const fprev = f.get(key);
      f.set(key, fprev === undefined || fprev === id ? id : false);
      const s = this.bucket(this.slugs, kind);
      const slug = slugify(a);
      const sprev = s.get(slug);
      s.set(slug, sprev === undefined || sprev === id ? id : false);
    }
  }

  /** Gives live resources without a declared name their display name (when unique). */
  finalize() {
    for (const [kind, byId] of this.ids) {
      const names = this.bucket(this.names, kind);
      const aliases = this.bucket(this.aliases, kind);
      const displays = this.bucket(this.displays, kind);
      for (const [id, name] of byId) {
        if (name !== id) continue;
        const display = displays.get(id);
        if (display && !names.has(display) && aliases.get(display) === id) {
          byId.set(id, display);
          names.set(display, id);
        }
      }
    }
  }

  private lookupId(kind: string, ref: string): string | null | undefined {
    const names = this.names.get(kind);
    if (names?.has(ref)) return names.get(ref)!;
    if (this.ids.get(kind)?.has(ref)) return ref;
    const a = this.aliases.get(kind)?.get(ref);
    if (a) return a;
    const f = this.folded.get(kind)?.get(ref.toLowerCase());
    if (f) return f;
    const ambiguous = () => new Error(`"${ref}" matches more than one ${kind}; use its metadata.name or id`);
    if (a === false || f === false) throw ambiguous();
    const s = this.slugs.get(kind)?.get(ref);
    if (s) return s;
    if (s === false) throw ambiguous();
    return undefined;
  }

  /** The canonical name for a reference, or null if it matches nothing. */
  canonical(kind: string, ref: string): string | null {
    const id = this.lookupId(kind, ref);
    if (id === undefined) return null;
    if (id === null) return ref;
    return this.ids.get(kind)?.get(id) ?? id;
  }

  /** Canonical name for a live id (the id itself when unknown). */
  nameOf(kind: string, id: string): string {
    return this.ids.get(kind)?.get(id) ?? id;
  }

  /** Resolves a reference to an id for an API call. */
  idOf(kind: string, ref: string): string {
    const id = this.lookupId(kind, ref);
    if (id === undefined) throw new Error(`Unknown ${kind} "${ref}"`);
    if (id === null) throw new Error(`${kind} "${ref}" has not been created`);
    return id;
  }

  /** Records the id of a resource created during apply. */
  created(kind: string, name: string, id: string) {
    this.declare(kind, name, id);
  }
}
