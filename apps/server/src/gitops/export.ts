import { gitopsBindings, gitopsSecrets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { ROLE_RANK, type Role } from '../shared/types';
import { currentKeys } from '../lib/former-name';
import { NAME_RE, toYaml } from './documents';
import { kindClosure, kindContext, openSession, sealRefs, secretPathsFor, type Binding, type Session } from './engine';
import type { KindIO } from './io';
import { ensureKinds } from './kinds/index';
import { apiVersionOf, getKind, kindOrder } from './registry';
import { isSecretRef, parseSecretRefEntry, SECRET_NAME_RE } from './secrets';
import { writeTarGz } from './tar';
import { API_VERSION, ID_ANNOTATION, type ResourceDocument } from './types';
import { clone, getPath, pathToString, setPath, slugify, uniqueName } from './util';

ensureKinds();

export interface ExportOptions {
  /** Kinds to export (default: every kind the caller can read). */
  kinds?: string[];
  /** Also export the kinds these reference (default true). */
  dependencies?: boolean;
  /** Only resources that are already managed by code. */
  managedOnly?: boolean;
  /** Only resources managed by this source (null: by manual applies). */
  sourceId?: string | null;
  /** Only these resources (`Kind/id` or `Kind/name`). */
  resources?: string[];
  /** Add the opsvorn.com/id annotation to every document (not only ambiguous ones). */
  ids?: boolean;
}

export interface SecretNeeded {
  name: string;
  keys: string[];
  usedBy: string[];
  /** The secret already exists with every key. */
  exists: boolean;
}

export interface ExportResult {
  documents: ResourceDocument[];
  secretsNeeded: SecretNeeded[];
  warnings: string[];
  skippedKinds: Array<{ kind: string; reason: string }>;
}

const secretName = (kind: string, name: string) => {
  const s = slugify(`${kind}-${name}`, 90);
  return SECRET_NAME_RE.test(s) ? s : 'gitops-secret';
};

/**
 * Gives every live resource of the session a document name (`Kind/id` → name): its binding name, else its own name
 * when valid, else a slug. Declares the names for reference resolution; call `sealRefs` afterwards.
 */
export function assignDocumentNames(s: Session, bindings: Binding[]): Map<string, string> {
  const bindingOf = new Map<string, Binding>(bindings.map((b) => [`${b.kind}/${b.resourceId}`, b]));
  const docName = new Map<string, string>();
  for (const [kindName, items] of s.live) {
    const kind = getKind(kindName)!;
    const taken = new Set(bindings.filter((b) => b.kind === kindName).map((b) => b.name));
    for (const [id, item] of items) {
      const b = bindingOf.get(`${kindName}/${id}`);
      if (b) {
        docName.set(`${kindName}/${id}`, b.name);
        continue;
      }
      // Exported names are lowercase slugs, so they read the same in every file and URL.
      const own = String(kind.nameOf(item) ?? '');
      const name = uniqueName(NAME_RE.test(own) && own === own.toLowerCase() ? own : slugify(own || id), taken);
      docName.set(`${kindName}/${id}`, name);
      s.refs.declare(kindName, name, id);
    }
  }
  return docName;
}

/** Reads live resources and turns them into documents that apply cleanly (a round trip plans no changes). */
export async function exportResources(ctx: Ctx, io: KindIO, role: Role, opts: ExportOptions = {}): Promise<ExportResult> {
  const out: ExportResult = { documents: [], secretsNeeded: [], warnings: [], skippedKinds: [] };
  const requested = opts.kinds?.length ? opts.kinds : kindOrder();
  const wanted = new Set<string>();
  for (const name of requested) {
    const kind = getKind(name);
    if (!kind) out.skippedKinds.push({ kind: name, reason: 'Unknown kind' });
    else if (ROLE_RANK[role] < ROLE_RANK[kind.readRole]) {
      if (opts.kinds?.length) out.skippedKinds.push({ kind: name, reason: `Needs the ${kind.readRole} role` });
    }
    else wanted.add(kind.kind);
  }
  const include = opts.dependencies === false ? wanted : new Set([...kindClosure(wanted)].filter((k) => ROLE_RANK[role] >= ROLE_RANK[getKind(k)!.readRole]));
  const bindings = await ctx.db.select().from(gitopsBindings);
  const s = await openSession(ctx, io, kindClosure(include), bindings);
  for (const [kind, reason] of s.loadErrors) {
    if (include.has(kind)) out.skippedKinds.push({ kind, reason });
    include.delete(kind);
  }
  const bindingOf = new Map<string, Binding>(bindings.map((b) => [`${b.kind}/${b.resourceId}`, b]));
  const docName = assignDocumentNames(s, bindings);
  sealRefs(s);

  const filter = opts.resources?.length ? new Set(opts.resources) : null;
  const secrets = await ctx.db.select({ name: gitopsSecrets.name, keys: gitopsSecrets.keys }).from(gitopsSecrets);
  const existing = new Map(secrets.map((r) => [r.name, new Set(r.keys)]));
  const needed = new Map<string, SecretNeeded>();

  for (const kindName of kindOrder()) {
    if (!include.has(kindName)) continue;
    const kind = getKind(kindName)!;
    const items = [...(s.live.get(kindName)?.values() ?? [])];
    const nameCounts = new Map<string, number>();
    const folded = (it: unknown) => String(kind.nameOf(it) ?? '').toLowerCase();
    for (const it of items) nameCounts.set(folded(it), (nameCounts.get(folded(it)) ?? 0) + 1);
    const docs: ResourceDocument[] = [];
    for (const item of items) {
      const id = kind.idOf(item);
      const b = bindingOf.get(`${kindName}/${id}`) ?? null;
      if (opts.managedOnly && !b) continue;
      if (opts.sourceId !== undefined && (b?.sourceId ?? null) !== opts.sourceId) continue;
      if (opts.sourceId !== undefined && !b) continue;
      const name = docName.get(`${kindName}/${id}`)!;
      if (filter && !filter.has(`${kindName}/${id}`) && !filter.has(`${kindName}/${name}`)) continue;
      const sink: string[] = [];
      const spec = clone((await kind.toSpec(item, kindContext(s, sink))) as Record<string, unknown>);
      for (const w of sink) out.warnings.push(`${kindName}/${name}: ${w}`);
      for (const [k, v] of Object.entries(spec)) if (v === null || v === '' || v === undefined || (Array.isArray(v) && !v.length)) delete spec[k];

      // Secrets never leave Opsvorn: each becomes a reference to a stored secret, the one the resource was applied
      // with when it is managed by code.
      const paths = secretPathsFor(kind, [spec], Object.keys(b?.secretHashes ?? {}));
      const keysUsed = new Set<string>();
      const appliedRefs = new Map<string, { name: string; key: string }>();
      for (const raw of b?.secretRefs ?? []) {
        const ref = parseSecretRefEntry(raw);
        if (ref?.path) appliedRefs.set(pathToString(ref.path), ref);
      }
      for (const p of paths) {
        const v = getPath(spec, p);
        if (v === undefined || v === null || v === '' || isSecretRef(v)) continue;
        const applied = appliedRefs.get(pathToString(p));
        const sname = applied?.name ?? secretName(kindName, name);
        let key = applied?.key ?? slugify(String(p[p.length - 1]), 60);
        if (!applied && keysUsed.has(key)) key = slugify(p.filter((seg) => seg !== 'config').join('-'), 90);
        keysUsed.add(key);
        setPath(spec, p, { secretRef: { name: sname, key } });
        const entry = needed.get(sname) ?? { name: sname, keys: [], usedBy: [], exists: false };
        if (!entry.keys.includes(key)) entry.keys.push(key);
        const ref = `${kindName}/${name}`;
        if (!entry.usedBy.includes(ref)) entry.usedBy.push(ref);
        needed.set(sname, entry);
      }
      if (spec[kind.nameField] === name) delete spec[kind.nameField];

      const annotations: Record<string, string> = currentKeys(b?.annotations ?? {});
      delete annotations[ID_ANNOTATION];
      if (opts.ids || (!b && (nameCounts.get(folded(item)) ?? 0) > 1)) annotations[ID_ANNOTATION] = id;
      const labels = b?.labels ?? {};
      docs.push({
        apiVersion: apiVersionOf(kind),
        kind: kindName,
        metadata: { name, ...(Object.keys(labels).length ? { labels } : {}), ...(Object.keys(annotations).length ? { annotations } : {}) },
        spec: sortSpec(spec, kind.nameField),
      });
    }
    docs.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    out.documents.push(...docs);
  }
  out.secretsNeeded = [...needed.values()].map((n) => ({ ...n, exists: n.keys.every((k) => existing.get(n.name)?.has(k)) }));
  return out;
}

/** Puts the identifying and common fields first so exported YAML reads naturally. */
function sortSpec(spec: Record<string, unknown>, nameField: string): Record<string, unknown> {
  const first = [nameField, 'name', 'title', 'type', 'enabled', 'description'];
  const out: Record<string, unknown> = {};
  for (const k of first) if (k in spec) out[k] = spec[k];
  for (const [k, v] of Object.entries(spec)) if (!(k in out)) out[k] = v;
  return out;
}

export type ExportFormat = 'yaml' | 'json' | 'tar';

/** Serializes an export: one YAML stream, a JSON list, or a .tar.gz with one file per kind. */
export function renderExport(result: ExportResult, format: ExportFormat): { body: string | Buffer; contentType: string; filename: string } {
  if (format === 'json') {
    return { body: JSON.stringify({ apiVersion: API_VERSION, kind: 'List', items: result.documents }, null, 2), contentType: 'application/json', filename: 'opsvorn-config.json' };
  }
  if (format === 'tar') {
    const files = exportFiles(result).map((f) => ({ ...f, path: `opsvorn/${f.path}` }));
    return { body: writeTarGz(files), contentType: 'application/gzip', filename: 'opsvorn-config.tar.gz' };
  }
  return { body: toYaml(result.documents), contentType: 'application/yaml; charset=utf-8', filename: 'opsvorn-config.yaml' };
}

/** One YAML file per kind (`monitors.yaml`, ...) plus SECRETS.md when secrets are referenced. */
export function exportFiles(result: ExportResult): Array<{ path: string; content: string }> {
  const byKind = new Map<string, ResourceDocument[]>();
  for (const d of result.documents) byKind.set(d.kind, [...(byKind.get(d.kind) ?? []), d]);
  const files = [...byKind].map(([kind, docs]) => ({ path: `${getKind(kind)?.plural ?? kind.toLowerCase()}.yaml`, content: toYaml(docs) }));
  if (result.secretsNeeded.length) files.push({ path: 'SECRETS.md', content: secretsReadme(result.secretsNeeded) });
  return files;
}

function secretsReadme(list: SecretNeeded[]): string {
  const lines = [
    '# Secrets referenced by this export',
    '',
    'Secret values are never exported. Create these secrets in Opsvorn (Config as code → Secrets,',
    'or `opsvornctl secrets set <name> key=value`) before applying the documents elsewhere.',
    '',
  ];
  for (const s of list) lines.push(`- \`${s.name}\`: ${s.keys.map((k) => `\`${k}\``).join(', ')} (used by ${s.usedBy.join(', ')})${s.exists ? ' (exists)' : ''}`);
  return `${lines.join('\n')}\n`;
}

