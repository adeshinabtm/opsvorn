import { parseAllDocuments } from 'yaml';
import { formatZodError } from '../../checks/index';
import { envelope, toYaml } from '../documents';
import '../kinds/index';
import { getKind } from '../registry';
import { placeholderRefs } from '../secrets';
import type { ResourceDocument } from '../types';
import { compact, slugify, uniqueName } from '../util';

export const TODO_ANNOTATION = 'opsvorn.com/todo';
export const IMPORTED_FROM_ANNOTATION = 'opsvorn.com/imported-from';

export interface ImportNote {
  kind?: string;
  name?: string;
  message: string;
}

/** A secret value found in the imported file; it becomes a `secretRef` in the YAML. */
export interface ImportedSecret {
  name: string;
  key: string;
  value: string;
}

export const IMPORT_FORMATS = {
  'uptime-kuma': 'Uptime Kuma',
  datadog: 'Datadog',
  grafana: 'Grafana',
  prometheus: 'Prometheus',
  splunk: 'Splunk',
  dynatrace: 'Dynatrace',
  'new-relic': 'New Relic',
} as const;
export type ImportFormat = keyof typeof IMPORT_FORMATS;

/** A file of another tool's export: JSON, YAML or that tool's own format. */
export interface ImportFile {
  name?: string;
  text: string;
}

export interface ImportOptions {
  /** Opsvorn channels by the other tool's receiver, handle or label (`team=payments`). */
  channelMap?: Record<string, string>;
  /** How Prometheus metrics reach Opsvorn, which decides how histograms are stored. */
  metricsFrom?: 'remote_write' | 'scrape';
  /** The Opsvorn secret that credentials found in the files belong to. */
  secretName?: string;
}

export interface ImportResult {
  format: ImportFormat;
  documents: ResourceDocument[];
  yaml: string;
  /** Values for the `secretRef`s in the documents. Never logged; the API only stores them when asked to. */
  secrets: ImportedSecret[];
  todos: ImportNote[];
  skipped: ImportNote[];
  counts: Record<string, number>;
}

/** Collects documents with unique names, secret references and notes while converting another tool's export. */
export class ImportBuilder {
  private docs: ResourceDocument[] = [];
  private taken = new Map<string, Set<string>>();
  private secretKeys = new Set<string>();
  readonly secrets: ImportedSecret[] = [];
  readonly todos: ImportNote[] = [];
  readonly skipped: ImportNote[] = [];

  constructor(
    readonly format: ImportResult['format'],
    readonly secretName: string,
  ) {}

  /** A unique `metadata.name` for `kind` derived from a display name. */
  name(kind: string, display: string): string {
    let set = this.taken.get(kind);
    if (!set) this.taken.set(kind, (set = new Set()));
    return uniqueName(slugify(display) || kind.toLowerCase(), set);
  }

  /** Stores a secret value and returns the reference that replaces it in the spec. */
  secret(key: string, value: string): { secretRef: { name: string; key: string } } {
    const base = key.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 180) || 'value';
    let k = base;
    for (let i = 2; this.secretKeys.has(k); i++) k = `${base}-${i}`;
    this.secretKeys.add(k);
    this.secrets.push({ name: this.secretName, key: k, value });
    return { secretRef: { name: this.secretName, key: k } };
  }

  add(kind: string, name: string, spec: Record<string, unknown>, opts: { todos?: string[]; from?: string; labels?: Record<string, string> } = {}): ResourceDocument {
    const doc = envelope(kind, name, compact(spec), undefined, opts.labels);
    const annotations: Record<string, string> = {};
    if (opts.from) annotations[IMPORTED_FROM_ANNOTATION] = opts.from;
    if (opts.todos?.length) {
      annotations[TODO_ANNOTATION] = opts.todos.join(' | ').slice(0, 4000);
      for (const message of opts.todos) this.todos.push({ kind, name, message });
    }
    if (Object.keys(annotations).length) doc.metadata.annotations = annotations;
    this.docs.push(doc);
    return doc;
  }

  skip(message: string, name?: string, kind?: string) {
    this.skipped.push({ kind, name, message });
  }

  result(): ImportResult {
    const counts: Record<string, number> = {};
    for (const d of this.docs) counts[d.kind] = (counts[d.kind] ?? 0) + 1;
    const header = [
      `# Imported from ${IMPORT_FORMATS[this.format]} by Opsvorn.`,
      ...(this.secrets.length ? [`# Secret values are referenced from the Opsvorn secret "${this.secretName}" (Config as code → Secrets).`] : []),
      ...(this.todos.length ? [`# ${this.todos.length} item(s) need attention: search for ${TODO_ANNOTATION}.`] : []),
      '',
    ].join('\n');
    return {
      format: this.format,
      documents: this.docs,
      yaml: this.docs.length ? `${header}${toYaml(this.docs)}` : header,
      secrets: this.secrets,
      todos: this.todos,
      skipped: this.skipped,
      counts,
    };
  }
}

/** Every document of a JSON or YAML file. */
export function parseDocuments(text: string): unknown[] {
  const src = text.replace(/^\uFEFF/, '').trim();
  if (!src) return [];
  if (/^[[{]/.test(src)) {
    try {
      return [JSON.parse(src)];
    } catch {
      // Flow-style YAML also starts with a bracket.
    }
  }
  const parsed = parseAllDocuments(src);
  return (Array.isArray(parsed) ? parsed : []).map((d) => {
    if (d.errors.length) throw new Error(d.errors[0]!.message.split('\n')[0]!.replace(/:$/, ''));
    return d.toJS({ maxAliasCount: 100 }) as unknown;
  });
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(isObject) : []);
export const strings = (v: unknown): Record<string, string> => (isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x)])) : {});

export const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
export const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Tags as `key:value` strings (Opsvorn's tag limit is 30 tags of 50 characters). */
export function cleanTags(tags: string[]): string[] | undefined {
  const out = [...new Set(tags.map((t) => t.trim().slice(0, 50)).filter(Boolean))].slice(0, 30);
  return out.length ? out : undefined;
}

/**
 * Checks a converted spec offline (schema plus normalization, with secret references replaced by
 * placeholders) so importers only emit documents that plan cleanly. Returns the problem, or null.
 */
export function specProblem(kind: string, spec: Record<string, unknown>): string | null {
  const k = getKind(kind);
  if (!k) return `Unknown kind ${kind}`;
  const errors: string[] = [];
  const { spec: plain } = placeholderRefs(compact(spec), errors);
  if (errors.length) return errors.join('; ');
  const parsed = k.schema.safeParse(plain);
  if (!parsed.success) return formatZodError(parsed.error);
  try {
    // Monitor and channel normalization is synchronous and needs no context.
    const out = k.normalize?.(parsed.data as never, undefined as never);
    if (out instanceof Promise) out.catch(() => {});
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}
