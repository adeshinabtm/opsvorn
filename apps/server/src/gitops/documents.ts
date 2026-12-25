import YAML from 'yaml';
import { z } from 'zod';
import { formatZodError } from '../checks/index';
import { currentKey, currentKeys } from '../lib/former-name';
import { apiVersionOf, getKind } from './registry';
import { API_VERSION, type PlanIssue, type ResourceDocument, type SourcedDocument } from './types';
import { compact } from './util';

export const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._@-]{0,251}[A-Za-z0-9])?$/;
const LABEL_KEY_RE = /^[A-Za-z0-9]([A-Za-z0-9._/-]{0,251}[A-Za-z0-9])?$/;

export const metadataSchema = z.strictObject({
  name: z.string().regex(NAME_RE, 'must be 1-253 letters, digits, ".", "_", "@" or "-", starting and ending with a letter or digit'),
  labels: z.record(z.string().regex(LABEL_KEY_RE, 'invalid label key'), z.string().max(253)).optional(),
  annotations: z.record(z.string().regex(LABEL_KEY_RE, 'invalid annotation key'), z.string().max(4096)).optional(),
});

const envelopeSchema = z.strictObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: metadataSchema,
  spec: z.record(z.string(), z.unknown()).default({}),
});

export interface DocumentsInput {
  documents?: unknown[];
  yaml?: string;
  files?: Array<{ path: string; content: string }>;
}

export const documentsInputSchema = z.object({
  documents: z.array(z.unknown()).max(5000).optional(),
  yaml: z.string().max(10_000_000).optional(),
  files: z
    .array(z.object({ path: z.string().min(1).max(1000), content: z.string().max(10_000_000) }))
    .max(5000)
    .optional(),
});

export interface ParsedDocuments {
  docs: SourcedDocument[];
  errors: PlanIssue[];
  warnings: PlanIssue[];
}

/** Splits YAML/JSON text into raw documents (a top-level array or `{items: [...]}` list counts as several). */
export function splitText(text: string, file?: string): { raw: Array<{ value: unknown; index: number }>; errors: PlanIssue[] } {
  const raw: Array<{ value: unknown; index: number }> = [];
  const errors: PlanIssue[] = [];
  let index = 0;
  for (const doc of YAML.parseAllDocuments(text, { prettyErrors: true, uniqueKeys: true })) {
    if (doc.errors.length) {
      for (const e of doc.errors.slice(0, 3)) {
        const line = e.linePos?.[0]?.line;
        errors.push({ file, index, message: `YAML error${line ? ` at line ${line}` : ''}: ${e.message.split('\n')[0]}` });
      }
      index++;
      continue;
    }
    const value = doc.toJS({ maxAliasCount: 100 }) as unknown;
    const items = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items) && (value as { kind?: unknown }).kind === 'List' ? (value as { items: unknown[] }).items : [value];
    for (const item of items) {
      if (item !== null && item !== undefined) raw.push({ value: item, index });
      index++;
    }
  }
  return { raw, errors };
}

const isConfigFile = (path: string) => /\.(ya?ml|json)$/i.test(path) && !path.split('/').some((p) => p.startsWith('.'));

/** The document with version and annotation names of the product's former name replaced by the current ones. */
function current(v: Partial<ResourceDocument>): Partial<ResourceDocument> {
  const out = typeof v.apiVersion === 'string' ? { ...v, apiVersion: currentKey(v.apiVersion) } : v;
  const annotations: unknown = v.metadata?.annotations;
  if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) return out;
  return { ...out, metadata: { ...v.metadata!, annotations: currentKeys(annotations as Record<string, string>) } };
}

/** Parses request input into validated envelopes. Specs are validated later by the plan. */
export function parseDocuments(input: DocumentsInput): ParsedDocuments {
  const out: ParsedDocuments = { docs: [], errors: [], warnings: [] };
  const raws: Array<{ value: unknown; file?: string; index: number }> = [];
  (input.documents ?? []).forEach((value, index) => raws.push({ value, index }));
  if (input.yaml) {
    const { raw, errors } = splitText(input.yaml);
    raws.push(...raw);
    out.errors.push(...errors);
  }
  for (const f of input.files ?? []) {
    if (!isConfigFile(f.path)) continue;
    const { raw, errors } = splitText(f.content, f.path);
    raws.push(...raw.map((r) => ({ ...r, file: f.path })));
    out.errors.push(...errors);
  }
  const seen = new Map<string, SourcedDocument>();
  for (const r of raws) {
    const where = { file: r.file, index: r.index };
    if (!r.value || typeof r.value !== 'object' || Array.isArray(r.value)) {
      out.errors.push({ ...where, message: 'A document must be a mapping with apiVersion, kind, metadata and spec' });
      continue;
    }
    const v = current(r.value as Partial<ResourceDocument>);
    if (typeof v.apiVersion === 'string' && !v.apiVersion.startsWith('opsvorn.com/')) {
      out.warnings.push({ ...where, message: `Skipped a document with apiVersion "${v.apiVersion}" (not an Opsvorn resource)` });
      continue;
    }
    const parsed = envelopeSchema.safeParse(v);
    if (!parsed.success) {
      out.errors.push({ ...where, kind: typeof v.kind === 'string' ? v.kind : undefined, name: v.metadata?.name, message: formatZodError(parsed.error) });
      continue;
    }
    const doc = parsed.data as ResourceDocument;
    const kind = getKind(doc.kind);
    if (!kind) {
      out.errors.push({ ...where, kind: doc.kind, name: doc.metadata.name, message: `Unknown kind "${doc.kind}"` });
      continue;
    }
    if (doc.apiVersion !== apiVersionOf(kind)) {
      out.errors.push({ ...where, kind: doc.kind, name: doc.metadata.name, message: `${doc.kind} uses apiVersion ${apiVersionOf(kind)} (got ${doc.apiVersion})` });
      continue;
    }
    const key = `${doc.kind}/${doc.metadata.name}`;
    const prev = seen.get(key);
    if (prev) {
      out.errors.push({ ...where, kind: doc.kind, name: doc.metadata.name, message: `Duplicate ${key} (also defined in ${prev.file ?? 'document'} #${prev.index + 1})` });
      continue;
    }
    const sd: SourcedDocument = { doc, file: r.file, index: r.index };
    seen.set(key, sd);
    out.docs.push(sd);
  }
  return out;
}

/** Multi-document YAML for a list of resources. */
export function toYaml(docs: ResourceDocument[]): string {
  return docs.map((d) => YAML.stringify(compact(d), { lineWidth: 0, aliasDuplicateObjects: false })).join('---\n');
}

export function envelope(kind: string, name: string, spec: Record<string, unknown>, apiVersion = API_VERSION, labels?: Record<string, string>): ResourceDocument {
  return { apiVersion, kind, metadata: { name, ...(labels && Object.keys(labels).length ? { labels } : {}) }, spec };
}
