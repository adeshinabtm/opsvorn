// opsvorn-plugin.json: identity, compatibility, permissions and contributions. Parsed with zod so a
// plugin author gets every problem at once, each with the path of the offending field.
import { z } from 'zod';
import { emptySchema, objectSchema, type ObjectSchema, propertyKeys } from './jsonschema';
import { isRange, isVersion } from './semver';

export const MANIFEST_FILE = 'opsvorn-plugin.json';
export const SIGNATURE_FILE = 'opsvorn-signature.json';

/** publisher.name, lowercase. The dot keeps plugin URLs (/plugins/:id/ui/…) apart from app pages. */
export const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
export const CONTRIBUTION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST_PATTERN_RE = /^(?:\*|(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::(?:\d{1,5}|\*))?$/;
/** Channel types are at most 50 characters: "plugin:" + id + ":" + notifier id. */
export const MAX_NOTIFIER_KEY = 42;

const relPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === ''), 'Must be a relative path inside the package (no "..")');

const contributionId = z.string().regex(CONTRIBUTION_ID_RE, 'Use lowercase letters, digits and dashes').max(32);
const label = z.string().trim().min(1).max(80);
const blurb = z.string().max(500).default('');

const checkSchema = z
  .object({
    id: contributionId,
    name: label,
    description: blurb,
    config: objectSchema.default(emptySchema),
    /** Per-run limit (the monitor's own timeout still applies). */
    timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  })
  .strict();

const notifierSchema = z
  .object({
    id: contributionId,
    name: label,
    description: blurb,
    /** Channel picker group (default "Plugins"). */
    category: z.string().trim().min(1).max(40).default('Plugins'),
    config: objectSchema.default(emptySchema),
  })
  .strict();

const datasourceSchema = z
  .object({
    id: contributionId,
    name: label,
    description: blurb,
    /** The query editor's fields. */
    query: objectSchema.default(emptySchema),
    returns: z.enum(['series', 'table', 'auto']).default('auto'),
  })
  .strict();

const panelSchema = z
  .object({
    id: contributionId,
    title: label,
    description: blurb,
    /** HTML page inside the package, served from /plugins/<id>/ui/<path>. */
    path: relPath.refine((p) => p.startsWith('ui/') && /\.html?$/.test(p), 'Panels must point to an .html file under ui/'),
    height: z.number().int().min(80).max(2000).default(320),
    placement: z.array(z.enum(['plugin', 'dashboard'])).min(1).default(() => ['plugin' as const, 'dashboard' as const]),
  })
  .strict();

const actionSchema = z
  .object({
    id: contributionId,
    name: label,
    description: blurb,
    input: objectSchema.default(emptySchema),
    /** Keys of the result object later workflow steps can reference ({{steps.<id>.output.<key>}}). */
    output: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'Output keys are identifiers'))
      .max(30)
      .default(() => []),
    /** Shown with a warning; workflows ask for confirmation in manual runs. */
    dangerous: z.boolean().default(false),
  })
  .strict();

const packSchema = z
  .object({
    id: contributionId,
    /** Integration pack definition (JSON) inside the package. */
    path: relPath.refine((p) => p.endsWith('.json'), 'Packs are JSON files'),
  })
  .strict();

const secretSchema = z.union([
  z.string().regex(SECRET_NAME_RE, 'Secret names are UPPER_SNAKE_CASE'),
  z
    .object({
      name: z.string().regex(SECRET_NAME_RE, 'Secret names are UPPER_SNAKE_CASE'),
      description: z.string().max(300).default(''),
    })
    .strict(),
]);

const permissionsSchema = z
  .object({
    network: z
      .array(z.string().trim().toLowerCase().regex(HOST_PATTERN_RE, 'Use a host name (api.example.com), a wildcard (*.example.com), host:port or "*"'))
      .max(50)
      .default(() => []),
    secrets: z.array(secretSchema).max(20).default(() => []),
    storage: z.boolean().default(false),
    metrics: z.boolean().default(false),
  })
  .strict();

const authorSchema = z.union([
  z.string().trim().min(1).max(120),
  z
    .object({
      name: z.string().trim().min(1).max(120),
      email: z.string().max(200).optional(),
      url: z.string().url().max(500).optional(),
    })
    .strict(),
]);

const uniqueIds = (list: { id: string }[], kind: string, zctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  list.forEach((c, i) => {
    if (seen.has(c.id)) zctx.addIssue({ code: 'custom', message: `Duplicate ${kind} id "${c.id}"`, path: [i, 'id'] });
    seen.add(c.id);
  });
};

export const manifestSchema = z
  .object({
    $schema: z.string().max(300).optional(),
    id: z.string().max(40, 'At most 40 characters').regex(PLUGIN_ID_RE, 'Use publisher.name: lowercase letters, digits and dashes, with at least one dot (e.g. acme.json-check)'),
    name: label,
    version: z.string().refine(isVersion, 'Must be a semantic version such as 1.2.3'),
    description: blurb,
    author: authorSchema.optional(),
    homepage: z.string().url().max(500).optional(),
    repository: z.string().url().max(500).optional(),
    license: z.string().max(60).optional(),
    icon: relPath.refine((p) => /\.(svg|png)$/.test(p), 'Icons are .svg or .png files').optional(),
    categories: z.array(z.string().trim().min(1).max(30)).max(5).default(() => []),
    keywords: z.array(z.string().trim().min(1).max(30)).max(20).default(() => []),
    /** Opsvorn versions the plugin works with (npm-style range). */
    opsvorn: z.string().refine(isRange, 'Must be a version range such as ">=0.1.0" or "^1.0.0"').default('*'),
    /** One bundled JavaScript file (CommonJS: module.exports = definePlugin({...})). */
    entry: relPath.refine((p) => /\.c?js$/.test(p), 'The entry must be a .js file').default('index.js'),
    permissions: permissionsSchema.default(() => ({ network: [], secrets: [], storage: false, metrics: false })),
    /** Plugin-wide settings, edited on the plugin page. */
    settings: objectSchema.default(emptySchema),
    contributes: z
      .object({
        checks: z.array(checkSchema).max(20).default(() => []).superRefine((l, c) => uniqueIds(l, 'check', c)),
        notifiers: z.array(notifierSchema).max(10).default(() => []).superRefine((l, c) => uniqueIds(l, 'notifier', c)),
        datasources: z.array(datasourceSchema).max(10).default(() => []).superRefine((l, c) => uniqueIds(l, 'data source', c)),
        panels: z.array(panelSchema).max(10).default(() => []).superRefine((l, c) => uniqueIds(l, 'panel', c)),
        actions: z.array(actionSchema).max(20).default(() => []).superRefine((l, c) => uniqueIds(l, 'action', c)),
        packs: z.array(packSchema).max(5).default(() => []).superRefine((l, c) => uniqueIds(l, 'pack', c)),
      })
      .strict()
      .default(() => ({ checks: [], notifiers: [], datasources: [], panels: [], actions: [], packs: [] })),
  })
  .strict()
  .superRefine((m, zctx) => {
    const c = m.contributes;
    if (!c.checks.length && !c.notifiers.length && !c.datasources.length && !c.panels.length && !c.actions.length && !c.packs.length) {
      zctx.addIssue({ code: 'custom', message: 'Declare at least one contribution (checks, notifiers, datasources, panels, actions or packs)', path: ['contributes'] });
    }
    c.notifiers.forEach((n, i) => {
      if (m.id.length + n.id.length > MAX_NOTIFIER_KEY) {
        zctx.addIssue({ code: 'custom', message: `Plugin id and notifier id together must be at most ${MAX_NOTIFIER_KEY} characters`, path: ['contributes', 'notifiers', i, 'id'] });
      }
    });
    c.checks.forEach((check, i) => {
      for (const [key, p] of Object.entries(check.config.properties)) {
        const path = ['contributes', 'checks', i, 'config', 'properties', key];
        // A plugin monitor's config is { pluginId, checkType, ...check config }, stored unmasked.
        if (key === 'pluginId' || key === 'checkType') zctx.addIssue({ code: 'custom', message: `"${key}" is reserved in check configs`, path });
        if (p.writeOnly || p.format === 'password') {
          zctx.addIssue({ code: 'custom', message: 'Check configs are stored on the monitor and cannot hold secrets; declare one in permissions.secrets and read it with opsvorn.secrets.get', path });
        }
      }
    });
    // Data source queries live in dashboard widgets and action inputs in workflow steps, both stored
    // in plain JSON, so neither may declare secret fields either.
    const noSecrets = (schema: ObjectSchema, path: (string | number)[], where: string) => {
      for (const [key, p] of Object.entries(schema.properties)) {
        if (p.writeOnly || p.format === 'password') {
          zctx.addIssue({ code: 'custom', message: `${where} cannot hold secrets; declare one in permissions.secrets and read it with opsvorn.secrets.get`, path: [...path, 'properties', key] });
        }
      }
    };
    c.datasources.forEach((d, i) => noSecrets(d.query, ['contributes', 'datasources', i, 'query'], 'Data source queries are stored on dashboards and'));
    c.actions.forEach((a, i) => noSecrets(a.input, ['contributes', 'actions', i, 'input'], 'Action inputs are stored in workflows and'));
    const secretNames = m.permissions.secrets.map((s) => (typeof s === 'string' ? s : s.name));
    if (new Set(secretNames).size !== secretNames.length) zctx.addIssue({ code: 'custom', message: 'Duplicate secret name', path: ['permissions', 'secrets'] });
  });

export type Manifest = z.infer<typeof manifestSchema>;
export type CheckContribution = Manifest['contributes']['checks'][number];
export type NotifierContribution = Manifest['contributes']['notifiers'][number];
export type DatasourceContribution = Manifest['contributes']['datasources'][number];
export type PanelContribution = Manifest['contributes']['panels'][number];
export type ActionContribution = Manifest['contributes']['actions'][number];

export interface Permissions {
  network: string[];
  secrets: string[];
  storage: boolean;
  metrics: boolean;
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; errors: string[] };

/** Records the author's property order in every schema (it survives a round trip through JSONB, the keys do not). */
function keepOrder(m: Manifest): Manifest {
  const fix = (schema: ObjectSchema) => {
    schema.order = propertyKeys(schema);
  };
  fix(m.settings);
  for (const c of m.contributes.checks) fix(c.config);
  for (const n of m.contributes.notifiers) fix(n.config);
  for (const d of m.contributes.datasources) fix(d.query);
  for (const a of m.contributes.actions) fix(a.input);
  return m;
}

/** Validates a parsed opsvorn-plugin.json; errors read "path: problem". */
export function parseManifest(raw: unknown): ManifestResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, errors: [`${MANIFEST_FILE} must contain a JSON object`] };
  const res = manifestSchema.safeParse(raw);
  if (res.success) return { ok: true, manifest: keepOrder(res.data) };
  const errors = res.error.issues.slice(0, 30).map((i) => {
    if (i.code === 'unrecognized_keys') return `${i.path.length ? `${i.path.join('.')}: ` : ''}unknown field${i.keys.length > 1 ? 's' : ''} ${i.keys.map((k) => `"${k}"`).join(', ')}`;
    return `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`;
  });
  return { ok: false, errors };
}

export function parseManifestText(text: string): ManifestResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`${MANIFEST_FILE} is not valid JSON: ${(err as Error).message}`] };
  }
  return parseManifest(raw);
}

export const secretNames = (m: Pick<Manifest, 'permissions'>): string[] => m.permissions.secrets.map((s) => (typeof s === 'string' ? s : s.name));

export function secretDescriptions(m: Pick<Manifest, 'permissions'>): Array<{ name: string; description: string }> {
  return m.permissions.secrets.map((s) => (typeof s === 'string' ? { name: s, description: '' } : { name: s.name, description: s.description }));
}

export function permissionsOf(m: Pick<Manifest, 'permissions'>): Permissions {
  return {
    network: [...new Set(m.permissions.network)].sort(),
    secrets: [...new Set(secretNames(m))].sort(),
    storage: m.permissions.storage,
    metrics: m.permissions.metrics,
  };
}

export const NO_PERMISSIONS: Permissions = { network: [], secrets: [], storage: false, metrics: false };

/** Normalizes a stored permissions object (from the database). */
export function toPermissions(raw: unknown): Permissions {
  const r = (raw ?? {}) as Partial<Permissions>;
  return {
    network: Array.isArray(r.network) ? r.network.filter((x): x is string => typeof x === 'string') : [],
    secrets: Array.isArray(r.secrets) ? r.secrets.filter((x): x is string => typeof x === 'string') : [],
    storage: r.storage === true,
    metrics: r.metrics === true,
  };
}

export interface PermissionLine {
  kind: 'network' | 'secret' | 'storage' | 'metrics';
  value: string;
  text: string;
}

/** The capability review: one sentence per permission. */
export function describePermissions(p: Permissions, pluginId?: string): PermissionLine[] {
  const lines: PermissionLine[] = [];
  for (const host of p.network) {
    lines.push({ kind: 'network', value: host, text: host === '*' ? 'Can make HTTP requests to any public host' : `Can make HTTP requests to ${host}` });
  }
  for (const name of p.secrets) lines.push({ kind: 'secret', value: name, text: `Can read secret ${name}` });
  if (p.storage) lines.push({ kind: 'storage', value: 'storage', text: 'Can store data in its own key-value storage' });
  if (p.metrics) lines.push({ kind: 'metrics', value: 'metrics', text: `Can write metrics (tagged plugin:${pluginId ?? '<id>'})` });
  return lines;
}

/** Permissions in `next` that `prev` did not grant (an upgrade with any needs re-approval). */
export function addedPermissions(prev: Permissions, next: Permissions, pluginId?: string): PermissionLine[] {
  const added: Permissions = {
    network: next.network.filter((h) => !hostCovered(prev.network, h)),
    secrets: next.secrets.filter((s) => !prev.secrets.includes(s)),
    storage: next.storage && !prev.storage,
    metrics: next.metrics && !prev.metrics,
  };
  return describePermissions(added, pluginId);
}

/** Whether an approved pattern list already covers a requested pattern. */
function hostCovered(approved: string[], pattern: string): boolean {
  if (approved.includes('*') || approved.includes(pattern)) return true;
  const { host, port } = splitPattern(pattern);
  if (host.startsWith('*.')) return approved.some((a) => a === host || a === `${host}:*`);
  return hostAllowed(approved, host, port === '*' || port === undefined ? undefined : Number(port));
}

function splitPattern(pattern: string): { host: string; port: string | undefined } {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+|\*))?$/.exec(pattern);
  if (!m) return { host: pattern, port: undefined };
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port: m[2] };
}

/**
 * Whether the network permission allows a host. Patterns: "*" (any host), "api.example.com" (any
 * port), "api.example.com:8443", "api.example.com:*", "*.example.com" (subdomains only).
 * `port` undefined means "any port" and only matches patterns without a fixed port.
 */
export function hostAllowed(patterns: string[], hostname: string, port: number | undefined): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return patterns.some((pattern) => {
    if (pattern === '*') return true;
    const p = splitPattern(pattern);
    if (p.port !== undefined && p.port !== '*' && (port === undefined || Number(p.port) !== port)) return false;
    if (p.host.startsWith('*.')) return host.endsWith(p.host.slice(1)) && host.length > p.host.length - 1;
    return p.host === host;
  });
}

export interface ContributionLine {
  kind: 'check' | 'notifier' | 'datasource' | 'panel' | 'action' | 'pack';
  id: string;
  name: string;
  text: string;
}

export function describeContributions(m: Manifest): ContributionLine[] {
  const c = m.contributes;
  return [
    ...c.checks.map((x) => ({ kind: 'check' as const, id: x.id, name: x.name, text: `Adds the monitor type “${x.name}”` })),
    ...c.notifiers.map((x) => ({ kind: 'notifier' as const, id: x.id, name: x.name, text: `Adds the notification channel “${x.name}”` })),
    ...c.datasources.map((x) => ({ kind: 'datasource' as const, id: x.id, name: x.name, text: `Adds the data source “${x.name}”` })),
    ...c.panels.map((x) => ({ kind: 'panel' as const, id: x.id, name: x.title, text: `Adds the UI panel “${x.title}” (runs in a sandboxed frame)` })),
    ...c.actions.map((x) => ({ kind: 'action' as const, id: x.id, name: x.name, text: `Adds the action “${x.name}” for workflows and apps` })),
    ...c.packs.map((x) => ({ kind: 'pack' as const, id: x.id, name: x.id, text: `Ships the integration pack “${x.id}”` })),
  ];
}

/** Whether the plugin runs code (checks, notifiers, data sources or actions); panels and packs alone need no entry file. */
export const hasCode = (m: Pick<Manifest, 'contributes'>): boolean =>
  m.contributes.checks.length + m.contributes.notifiers.length + m.contributes.datasources.length + m.contributes.actions.length > 0;

export const authorName = (m: Pick<Manifest, 'author'>): string => (typeof m.author === 'string' ? m.author : (m.author?.name ?? ''));

export type { ObjectSchema };
