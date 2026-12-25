import { formatZodError } from '../checks/index';
import type { Ctx } from '../engine/context';
import { parseDocuments, type DocumentsInput } from './documents';
import type { KindIO } from './io';
import './kinds/index';
import { getKind, Refs, type KindContext } from './registry';
import { placeholderRefs } from './secrets';
import type { PlanIssue } from './types';
import { getPath, pathToString } from './util';

export interface ValidateResult {
  valid: boolean;
  documents: number;
  /** Documents per kind. */
  kinds: Record<string, number>;
  errors: PlanIssue[];
  warnings: PlanIssue[];
  /** Secrets (`name/key`) and environment variables the documents need. */
  secrets: string[];
  env: string[];
}

const offlineIO: KindIO = {
  get: () => Promise.reject(new Error('Validation does not read live resources')),
  post: () => Promise.reject(new Error('Validation does not change resources')),
  put: () => Promise.reject(new Error('Validation does not change resources')),
  patch: () => Promise.reject(new Error('Validation does not change resources')),
  del: () => Promise.reject(new Error('Validation does not change resources')),
  close: async () => {},
};

/**
 * Checks documents without reading or changing live resources: envelope, spec schema, normalization and
 * references between the documents. References to resources that are not in the documents are warnings,
 * because they may already exist in Opsvorn (a plan resolves them).
 */
export async function validateDocuments(ctx: Ctx, input: DocumentsInput): Promise<ValidateResult> {
  const parsed = parseDocuments(input);
  const errors: PlanIssue[] = [...parsed.errors];
  const warnings: PlanIssue[] = [...parsed.warnings];
  const kinds: Record<string, number> = {};
  const secrets = new Set<string>();
  const env = new Set<string>();

  const known = new Map<string, Set<string>>();
  for (const { doc } of parsed.docs) {
    const kind = getKind(doc.kind)!;
    const names = known.get(doc.kind) ?? new Set<string>();
    names.add(doc.metadata.name);
    const display = doc.spec[kind.nameField];
    if (typeof display === 'string') names.add(display).add(display.toLowerCase());
    known.set(doc.kind, names);
  }

  for (const sd of parsed.docs) {
    const { doc } = sd;
    const kind = getKind(doc.kind)!;
    kinds[doc.kind] = (kinds[doc.kind] ?? 0) + 1;
    const where = { kind: doc.kind, name: doc.metadata.name, file: sd.file, index: sd.index };
    const problems: string[] = [];
    const { spec: replaced, refs } = placeholderRefs(doc.spec, problems);
    for (const r of refs) {
      if (r.secret) secrets.add(`${r.secret.name}/${r.secret.key}`);
      if (r.env) env.add(r.env);
    }
    const spec = { ...(replaced as Record<string, unknown>) };
    if (spec[kind.nameField] === undefined) spec[kind.nameField] = doc.metadata.name;
    const result = kind.schema.safeParse(spec);
    if (!result.success) problems.push(formatZodError(result.error));
    else {
      const valid = result.data as Record<string, unknown>;
      for (const site of kind.references?.(valid as never) ?? []) {
        const ref = getPath(valid, site.path);
        if (typeof ref !== 'string') continue;
        const names = known.get(site.kind);
        if (!names?.has(ref) && !names?.has(ref.toLowerCase())) {
          warnings.push({ ...where, message: `${pathToString(site.path)}: ${site.kind} "${ref}" is not in these documents; it must already exist in Opsvorn` });
        }
      }
      const sink: string[] = [];
      const k: KindContext = { ctx, io: offlineIO, refs: new Refs(), cache: new Map(), warn: (m) => sink.push(m) };
      try {
        await kind.normalize?.(valid as never, k);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Placeholders stand in for secret and environment values, so a format error may not be real.
        if (refs.length) warnings.push({ ...where, message: `${message} (checked with placeholder values for its secretRef/envRef values; a plan checks the real values)` });
        else problems.push(message);
      }
      for (const m of sink) warnings.push({ ...where, message: m });
    }
    for (const message of problems) errors.push({ ...where, message });
  }

  return {
    valid: errors.length === 0,
    documents: parsed.docs.length,
    kinds,
    errors,
    warnings,
    secrets: [...secrets].sort(),
    env: [...env].sort(),
  };
}
