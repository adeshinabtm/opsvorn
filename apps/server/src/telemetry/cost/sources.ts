// Scheduled export sources: one HTTPS URL, or a folder of exports in Amazon S3, Google Cloud
// Storage (HMAC keys through its S3-compatible API) or Azure Blob Storage. Each run lists the
// folder, groups files by the folder they are in (one export run = one import, so multi-part
// exports replace their days together) and imports the folders whose files changed.
import { asc, eq, sql } from 'drizzle-orm';
import { costSources } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, errorMessage, notFound } from '../../lib/util';
import {
  COST_SOURCE_KIND_LABELS,
  COST_SOURCE_SECRET_KEYS,
  type CostFormat,
  type CostImport,
  type CostSource,
  type CostSourceConfig,
  type CostSourceKind,
  type CostSourcePlan,
  type CostSourceRunResult,
} from '../../shared/cost';
import { CloudSecretsError, loadCloudAccount, mergeSecrets, openSecrets, sealSecrets } from '../cloud/accounts';
import { DEFAULT_DECODE_LIMITS, type DecodeLimits } from './decode';
import { commitImport, createImport, failImport, ingestFile, openDownload, redactUrl, responseError } from './ingest';
import { AZURE_STORAGE_VERSION, awsQuery, awsEncode, type AwsCredentials, signAzureSharedKey, signV4 } from './sigv4';

type SourceRow = typeof costSources.$inferSelect;

const DAY = 86_400_000;
const DEFAULT_LOOKBACK_DAYS = 62;
const LIST_TIMEOUT_MS = 60_000;
const MAX_LIST_PAGES = 20;
const MAX_FOLDERS_PER_RUN = 24;
const MAX_FILES_PER_FOLDER = 500;
/** A source still marked running after this long was interrupted (restart) and may run again. */
const STALE_RUN_MS = 2 * 3_600_000;
const ERROR_RETRY_MINUTES = 60;
const DATA_FILE = /\.(csv|csv\.gz|csv\.gzip|gz|tsv|txt)$/i;
const SKIPPED_FILE = /\.(parquet|snappy\.parquet|json|manifest)$/i;
/**
 * Folder names written once per export run (legacy AWS CUR assembly ids, Azure run ids, timestamped
 * versions). Older runs stay next to the latest one, and only the latest counts.
 */
const RUN_FOLDER = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{8}T\d{6}Z?|\d{4}-\d{2}-\d{2}T\d{2}[\d:.]*Z?(?:[-_].*)?)$/i;

export interface RemoteObject {
  key: string;
  etag: string;
  modified: number;
  size: number;
}

interface Store {
  list(prefix: string): Promise<{ objects: RemoteObject[]; truncated: boolean }>;
  open(key: string, limits: DecodeLimits): Promise<AsyncIterable<Uint8Array>>;
}

export interface CostSourceInput {
  name: string;
  kind: CostSourceKind;
  format?: CostFormat | 'auto';
  config: CostSourceConfig;
  /** Strings replace, null removes, omitted keeps. */
  secrets?: Record<string, string | null>;
  scheduleMinutes?: number;
  enabled?: boolean;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toSource(ctx: Ctx, row: SourceRow): CostSource {
  let secretKeys: string[] = [];
  let lastError = row.lastError;
  try {
    secretKeys = Object.keys(openSecrets(ctx, row.secrets)).sort();
  } catch (err) {
    lastError = errorMessage(err);
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as CostSourceKind,
    format: row.format as CostFormat | 'auto',
    config: row.config as CostSourceConfig,
    secretKeys,
    scheduleMinutes: row.scheduleMinutes,
    enabled: row.enabled,
    lastStatus: row.lastStatus as CostSource['lastStatus'],
    lastError,
    lastRunAt: iso(row.lastRunAt),
    nextRunAt: iso(row.nextRunAt),
    objects: Object.keys(row.state.objects ?? {}).length,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listSources(ctx: Ctx): Promise<CostSource[]> {
  const list = await ctx.db.select().from(costSources).orderBy(asc(costSources.name));
  return list.map((r) => toSource(ctx, r));
}

async function loadSource(ctx: Ctx, id: string): Promise<SourceRow> {
  const [row] = await ctx.db.select().from(costSources).where(eq(costSources.id, id));
  if (!row) throw notFound('Source');
  return row;
}

export async function getSource(ctx: Ctx, id: string): Promise<CostSource> {
  return toSource(ctx, await loadSource(ctx, id));
}

function httpUrl(raw: string | undefined, what: string): string {
  const value = raw?.trim() ?? '';
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw badRequest(`${what} must be a URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest(`${what} must use http or https`);
  return value.replace(/\/+$/, '');
}

/** Checks the settings a kind needs and drops the ones it does not use. */
export function normalizeSourceConfig(kind: CostSourceKind, config: CostSourceConfig): CostSourceConfig {
  const text = (v: string | undefined) => v?.trim() || undefined;
  const lookbackDays = config.lookbackDays === undefined ? undefined : Math.min(400, Math.max(1, Math.floor(config.lookbackDays)));
  if (kind === 'url') return { url: httpUrl(config.url, 'The export URL') };
  if (kind === 's3' || kind === 'gcs') {
    const bucket = text(config.bucket);
    if (!bucket) throw badRequest('A bucket is required');
    if (!/^[a-z0-9][a-z0-9._-]{1,221}$/i.test(bucket)) throw badRequest('Invalid bucket name');
    return {
      bucket,
      prefix: text(config.prefix)?.replace(/^\/+/, ''),
      region: kind === 's3' ? text(config.region) : undefined,
      endpoint: config.endpoint?.trim() ? httpUrl(config.endpoint, 'The endpoint') : undefined,
      pathStyle: kind === 's3' && config.pathStyle !== undefined ? Boolean(config.pathStyle) : undefined,
      cloudAccountId: kind === 's3' ? text(config.cloudAccountId) : undefined,
      lookbackDays,
    };
  }
  const account = text(config.account);
  const container = text(config.container);
  if (!account || !/^[a-z0-9]{3,24}$/.test(account)) throw badRequest('A storage account name (3-24 lowercase letters and digits) is required');
  if (!container) throw badRequest('A container is required');
  return {
    account,
    container,
    prefix: text(config.prefix)?.replace(/^\/+/, ''),
    endpoint: config.endpoint?.trim() ? httpUrl(config.endpoint, 'The endpoint') : undefined,
    lookbackDays,
  };
}

function cleanSecrets(kind: CostSourceKind, secrets: Record<string, string>): Record<string, string> {
  const allowed = COST_SOURCE_SECRET_KEYS[kind];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(secrets)) if (allowed.includes(k) && v.trim()) out[k] = v.trim();
  if ((out.accessKeyId && !out.secretAccessKey) || (!out.accessKeyId && out.secretAccessKey)) {
    throw badRequest('Both the access key id and the secret access key are required');
  }
  if (kind === 'gcs' && !out.accessKeyId) throw badRequest('Google Cloud Storage needs an HMAC access key id and secret');
  return out;
}

/** Stored jsonb reorders keys and drops undefined ones, so compare sorted, defined entries. */
const canonicalConfig = (config: CostSourceConfig) =>
  JSON.stringify(
    Object.entries(config)
      .filter(([, v]) => v !== undefined && v !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

const scheduleOf = (minutes: number | undefined) => Math.min(10_080, Math.max(15, Math.floor(minutes ?? 1440)));

export async function createSource(ctx: Ctx, input: CostSourceInput, userId: string | null): Promise<CostSource> {
  const config = normalizeSourceConfig(input.kind, input.config);
  const secrets = cleanSecrets(input.kind, mergeSecrets({}, input.secrets));
  const [row] = await ctx.db
    .insert(costSources)
    .values({
      name: input.name.trim() || COST_SOURCE_KIND_LABELS[input.kind],
      kind: input.kind,
      format: input.format ?? 'auto',
      config: config as Record<string, unknown>,
      secrets: sealSecrets(ctx, secrets),
      scheduleMinutes: scheduleOf(input.scheduleMinutes),
      enabled: input.enabled ?? true,
      nextRunAt: new Date(),
      createdBy: userId,
    })
    .returning();
  return toSource(ctx, row!);
}

export async function updateSource(ctx: Ctx, id: string, patch: Partial<CostSourceInput>): Promise<CostSource> {
  const row = await loadSource(ctx, id);
  const kind = row.kind as CostSourceKind;
  if (patch.kind && patch.kind !== kind) throw badRequest('The kind of a source cannot change; create a new source');
  let stored: Record<string, string> = {};
  try {
    stored = openSecrets(ctx, row.secrets);
  } catch (err) {
    if (!(err instanceof CloudSecretsError)) throw err;
  }
  const config = patch.config ? normalizeSourceConfig(kind, patch.config) : (row.config as CostSourceConfig);
  const secrets = cleanSecrets(kind, mergeSecrets(stored, patch.secrets));
  const moved = canonicalConfig(config) !== canonicalConfig(row.config as CostSourceConfig);
  const [updated] = await ctx.db
    .update(costSources)
    .set({
      name: patch.name?.trim() || row.name,
      format: patch.format ?? row.format,
      config: config as Record<string, unknown>,
      secrets: sealSecrets(ctx, secrets),
      scheduleMinutes: patch.scheduleMinutes === undefined ? row.scheduleMinutes : scheduleOf(patch.scheduleMinutes),
      enabled: patch.enabled ?? row.enabled,
      // A different location starts over: its files have not been imported.
      ...(moved ? { state: {}, nextRunAt: new Date(), lastStatus: 'pending', lastError: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(costSources.id, id))
    .returning();
  return toSource(ctx, updated!);
}

/** Deletes a source; its imports and their data stay. */
export async function deleteSource(ctx: Ctx, id: string): Promise<void> {
  const res = await ctx.db.delete(costSources).where(eq(costSources.id, id)).returning({ id: costSources.id });
  if (!res.length) throw notFound('Source');
}

// ---------------------------------------------------------------- object stores

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== '#') return XML_ENTITIES[e.toLowerCase()] ?? m;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

const xmlTag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlText(m[1]!) : null;
};
const xmlBlocks = (xml: string, name: string) => xml.match(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'g')) ?? [];
const unquote = (etag: string) => etag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

async function getXml(url: URL, headers: Record<string, string>, label: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (err) {
    throw badRequest(`Listing ${label} failed: ${errorMessage(err)}`);
  }
  if (!res.ok) {
    const detail = await responseError(res);
    throw badRequest(`Listing ${label} failed: the server answered ${res.status}${detail ? ` (${detail})` : ''}`);
  }
  return res.text();
}

/** S3 ListObjectsV2 pages; also used for Google Cloud Storage's S3-compatible XML API. */
export function parseS3List(xml: string): { objects: RemoteObject[]; next: string | null; truncated: boolean } {
  const objects = xmlBlocks(xml, 'Contents').map((block) => ({
    key: xmlTag(block, 'Key') ?? '',
    etag: unquote(xmlTag(block, 'ETag') ?? ''),
    modified: Date.parse(xmlTag(block, 'LastModified') ?? '') || 0,
    size: Number(xmlTag(block, 'Size') ?? 0) || 0,
  }));
  return { objects: objects.filter((o) => o.key), next: xmlTag(xml, 'NextContinuationToken'), truncated: xmlTag(xml, 'IsTruncated') === 'true' };
}

export function parseAzureList(xml: string): { objects: RemoteObject[]; next: string | null } {
  const objects = xmlBlocks(xml, 'Blob').map((block) => ({
    key: xmlTag(block, 'Name') ?? '',
    etag: unquote(xmlTag(block, 'Etag') ?? ''),
    modified: Date.parse(xmlTag(block, 'Last-Modified') ?? '') || 0,
    size: Number(xmlTag(block, 'Content-Length') ?? 0) || 0,
  }));
  return { objects: objects.filter((o) => o.key), next: xmlTag(xml, 'NextMarker') || null };
}

function s3Store(kind: 's3' | 'gcs', config: CostSourceConfig, credentials: AwsCredentials | null): Store {
  const bucket = config.bucket!;
  const region = kind === 'gcs' ? 'auto' : config.region || 'us-east-1';
  const endpoint = new URL(config.endpoint || (kind === 'gcs' ? 'https://storage.googleapis.com' : `https://s3.${region}.amazonaws.com`));
  // Virtual-hosted URLs do not work with dots in bucket names (TLS) or with most custom endpoints.
  const pathStyle = kind === 'gcs' || bucket.includes('.') || (config.pathStyle ?? Boolean(config.endpoint));
  const base = endpoint.pathname.replace(/\/+$/, '');
  const urlFor = (key: string) =>
    pathStyle
      ? new URL(`${endpoint.protocol}//${endpoint.host}${base}/${awsEncode(bucket)}${key ? `/${awsEncode(key, true)}` : ''}`)
      : new URL(`${endpoint.protocol}//${bucket}.${endpoint.host}${base}/${awsEncode(key, true)}`);
  const headersFor = (url: URL) => (credentials ? signV4({ method: 'GET', url, region, service: 's3', credentials }) : {});
  const label = `${kind === 'gcs' ? 'gs' : 's3'}://${bucket}`;
  return {
    async list(prefix) {
      const objects: RemoteObject[] = [];
      let token: string | null = null;
      let startAfter: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const url = urlFor('');
        url.search = awsQuery({
          'continuation-token': token ?? undefined,
          'list-type': '2',
          'max-keys': '1000',
          prefix: prefix || undefined,
          'start-after': token ? undefined : startAfter,
        });
        const res = parseS3List(await getXml(url, headersFor(url), `${label}/${prefix}`));
        objects.push(...res.objects);
        if (!res.truncated) return { objects, truncated: false };
        token = res.next;
        startAfter = token ? undefined : res.objects.at(-1)?.key;
        if (!token && !startAfter) return { objects, truncated: false };
      }
      return { objects, truncated: true };
    },
    async open(key, limits) {
      const url = urlFor(key);
      const download = await openDownload(url, { headers: headersFor(url), limits, label: `${label}/${key}` });
      if (!download) throw badRequest(`Downloading ${label}/${key} failed: unexpected 304`);
      return download.body;
    },
  };
}

function azureStore(config: CostSourceConfig, secrets: Record<string, string>): Store {
  const account = config.account!;
  const container = config.container!;
  const endpoint = (config.endpoint || `https://${account}.blob.core.windows.net`).replace(/\/+$/, '');
  const sas = (secrets.sasToken ?? '').replace(/^\?/, '');
  const urlFor = (key: string, query: Record<string, string | undefined> = {}) => {
    const path = key ? `/${key.split('/').map(encodeURIComponent).join('/')}` : '';
    const url = new URL(`${endpoint}/${encodeURIComponent(container)}${path}`);
    const parts = Object.entries(query)
      .filter((e): e is [string, string] => e[1] !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    if (sas) parts.push(sas);
    url.search = parts.join('&');
    return url;
  };
  const headersFor = (url: URL): Record<string, string> =>
    secrets.accountKey && !sas ? signAzureSharedKey({ url, account, accountKey: secrets.accountKey }) : { 'x-ms-version': AZURE_STORAGE_VERSION };
  const label = `${account}/${container}`;
  return {
    async list(prefix) {
      const objects: RemoteObject[] = [];
      let marker: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const url = urlFor('', { comp: 'list', marker, maxresults: '1000', prefix: prefix || undefined, restype: 'container' });
        const res = parseAzureList(await getXml(url, headersFor(url), `${label}/${prefix}`));
        objects.push(...res.objects);
        if (!res.next) return { objects, truncated: false };
        marker = res.next;
      }
      return { objects, truncated: true };
    },
    async open(key, limits) {
      const url = urlFor(key);
      const download = await openDownload(url, { headers: headersFor(url), limits, label: `${label}/${key}` });
      if (!download) throw badRequest(`Downloading ${label}/${key} failed: unexpected 304`);
      return download.body;
    },
  };
}

const pick = (obj: Record<string, string>, ...keys: string[]) => keys.map((k) => obj[k]).find((v) => typeof v === 'string' && v.trim()) ?? '';

/** Access keys of a connected AWS account, for S3 sources that reuse them. */
async function cloudAccountCredentials(ctx: Ctx, id: string): Promise<{ credentials: AwsCredentials; region?: string }> {
  const account = await loadCloudAccount(ctx, id);
  if (!account) throw badRequest('The cloud account of this source no longer exists');
  if (account.provider !== 'aws') throw badRequest('Only AWS cloud accounts can be used for S3 sources');
  const secrets = openSecrets(ctx, account.secrets);
  const accessKeyId = pick(secrets, 'accessKeyId', 'access_key_id', 'awsAccessKeyId');
  const secretAccessKey = pick(secrets, 'secretAccessKey', 'secret_access_key', 'awsSecretAccessKey');
  if (!accessKeyId || !secretAccessKey) throw badRequest(`The cloud account "${account.name}" has no access keys; enter keys on the source instead`);
  const sessionToken = pick(secrets, 'sessionToken', 'session_token') || undefined;
  const region = typeof account.config.region === 'string' ? account.config.region : undefined;
  return { credentials: { accessKeyId, secretAccessKey, sessionToken }, region };
}

async function storeFor(ctx: Ctx, row: SourceRow): Promise<Store> {
  const kind = row.kind as CostSourceKind;
  const config = row.config as CostSourceConfig;
  const secrets = openSecrets(ctx, row.secrets);
  if (kind === 's3' || kind === 'gcs') {
    if (kind === 's3' && config.cloudAccountId && !secrets.accessKeyId) {
      const { credentials, region } = await cloudAccountCredentials(ctx, config.cloudAccountId);
      return s3Store(kind, { ...config, region: config.region || region }, credentials);
    }
    const credentials = secrets.accessKeyId ? { accessKeyId: secrets.accessKeyId, secretAccessKey: secrets.secretAccessKey ?? '', sessionToken: secrets.sessionToken } : null;
    return s3Store(kind, config, credentials);
  }
  if (kind === 'azure_blob') return azureStore(config, secrets);
  throw badRequest(`${COST_SOURCE_KIND_LABELS[kind] ?? kind} sources are not listed`);
}

export interface ExportFolder {
  folder: string;
  objects: RemoteObject[];
}

const parentOf = (key: string) => (key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '');
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * Groups export files by folder, keeping only the newest run folder among sibling run folders, and
 * sorts them by folder (billing periods in order).
 */
export function exportFolders(objects: RemoteObject[]): ExportFolder[] {
  const folders = new Map<string, RemoteObject[]>();
  for (const o of objects) {
    const folder = parentOf(o.key);
    const list = folders.get(folder);
    if (list) list.push(o);
    else folders.set(folder, [o]);
  }
  const latest = new Map<string, { folder: string; modified: number }>();
  for (const [folder, list] of folders) {
    if (!RUN_FOLDER.test(baseName(folder))) continue;
    const parent = parentOf(folder);
    const modified = Math.max(...list.map((o) => o.modified));
    const cur = latest.get(parent);
    if (!cur || modified > cur.modified || (modified === cur.modified && folder > cur.folder)) latest.set(parent, { folder, modified });
  }
  return [...folders]
    .filter(([folder]) => !RUN_FOLDER.test(baseName(folder)) || latest.get(parentOf(folder))?.folder === folder)
    .map(([folder, list]) => ({ folder, objects: list.sort((a, b) => a.key.localeCompare(b.key)) }))
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

interface Plan extends CostSourcePlan {
  selected: (ExportFolder & { changed: boolean })[];
}

async function planStore(row: SourceRow, store: Store, now: number): Promise<Plan> {
  const config = row.config as CostSourceConfig;
  const { objects, truncated } = await store.list(config.prefix ?? '');
  const lookbackFrom = now - (config.lookbackDays ?? DEFAULT_LOOKBACK_DAYS) * DAY;
  const warnings: string[] = [];
  if (truncated) warnings.push(`More than ${MAX_LIST_PAGES * 1000} objects under the prefix; narrow it down to the export folder`);
  const skipped = objects.filter((o) => SKIPPED_FILE.test(o.key) && !/manifest/i.test(o.key));
  if (skipped.some((o) => /parquet/i.test(o.key))) warnings.push('Parquet files are not supported; configure the export to write CSV (gzip is fine)');
  const data = objects.filter((o) => DATA_FILE.test(o.key) && o.modified >= lookbackFrom);
  const state = row.state.objects ?? {};
  const selected = exportFolders(data).map((f) => ({ ...f, changed: f.objects.some((o) => state[o.key] !== o.etag) }));
  return {
    listed: objects.length,
    warnings,
    folders: selected.map((f) => ({
      folder: f.folder || '/',
      files: f.objects.length,
      bytes: f.objects.reduce((s, o) => s + o.size, 0),
      modified: new Date(Math.max(...f.objects.map((o) => o.modified))).toISOString(),
      changed: f.changed,
    })),
    selected,
  };
}

/** Lists what a run would import, without importing. */
export async function inspectSource(ctx: Ctx, id: string, now = Date.now()): Promise<CostSourcePlan> {
  const row = await loadSource(ctx, id);
  if (row.kind === 'url') {
    const config = row.config as CostSourceConfig;
    return { listed: 1, warnings: [], folders: [{ folder: redactUrl(config.url ?? ''), files: 1, bytes: 0, modified: null, changed: true }] };
  }
  const { selected: _selected, ...plan } = await planStore(row, await storeFor(ctx, row), now);
  return plan;
}

async function importFolder(ctx: Ctx, row: SourceRow, store: Store, folder: ExportFolder, limits: DecodeLimits): Promise<CostImport> {
  const name = `${row.name}: ${folder.folder || '/'}`.slice(0, 300);
  const id = await createImport(ctx, { name, sourceId: row.id, userId: null });
  for (const o of folder.objects) {
    let body: AsyncIterable<Uint8Array>;
    try {
      body = await store.open(o.key, limits);
    } catch (err) {
      await failImport(ctx, id, err);
      throw err;
    }
    await ingestFile(ctx, id, body, { format: row.format as CostFormat | 'auto', fileName: o.key, limits });
  }
  return commitImport(ctx, id);
}

async function runUrl(ctx: Ctx, row: SourceRow, force: boolean, limits: DecodeLimits): Promise<{ imports: CostImport[]; skipped: number; objects: Record<string, string> }> {
  const config = row.config as CostSourceConfig;
  const url = new URL(config.url!);
  const secrets = openSecrets(ctx, row.secrets);
  const state = row.state.objects ?? {};
  const known = state[config.url!];
  const headers: Record<string, string> = {};
  if (secrets.authorization) headers.authorization = secrets.authorization;
  if (known && !force) headers['if-none-match'] = known.startsWith('W/') || known.startsWith('"') ? known : `"${known}"`;
  const download = await openDownload(url, { headers, limits });
  if (!download) return { imports: [], skipped: 1, objects: state };
  const id = await createImport(ctx, { name: row.name, sourceId: row.id, userId: null });
  await ingestFile(ctx, id, download.body, { format: row.format as CostFormat | 'auto', fileName: baseName(url.pathname) || url.host, limits });
  const imp = await commitImport(ctx, id);
  return { imports: [imp], skipped: 0, objects: download.etag ? { [config.url!]: unquote(download.etag) } : {} };
}

/** Imports what changed since the last run (everything with `force`). */
export async function runSource(ctx: Ctx, id: string, opts: { force?: boolean; now?: number; limits?: DecodeLimits } = {}): Promise<CostSourceRunResult> {
  return ctx.mutex.run(`cost:source:${id}`, async () => {
    const row = await loadSource(ctx, id);
    const started = new Date(opts.now ?? Date.now());
    const limits = opts.limits ?? DEFAULT_DECODE_LIMITS;
    await ctx.db.update(costSources).set({ lastStatus: 'running', lastRunAt: started }).where(eq(costSources.id, id));
    const result: CostSourceRunResult = { imports: [], skipped: 0, errors: [], warnings: [] };
    let objects: Record<string, string> = { ...(row.state.objects ?? {}) };
    try {
      if (row.kind === 'url') {
        const r = await runUrl(ctx, row, Boolean(opts.force), limits);
        result.imports = r.imports;
        result.skipped = r.skipped;
        objects = r.objects;
      } else {
        const store = await storeFor(ctx, row);
        const plan = await planStore(row, store, started.getTime());
        result.warnings = plan.warnings;
        // Keep the state bounded to what is still listed.
        const listed = new Set(plan.selected.flatMap((f) => f.objects.map((o) => o.key)));
        objects = Object.fromEntries(Object.entries(objects).filter(([k]) => listed.has(k)));
        const todo = plan.selected.filter((f) => opts.force || f.changed);
        result.skipped = plan.selected.length - todo.length;
        if (todo.length > MAX_FOLDERS_PER_RUN) result.warnings.push(`${todo.length - MAX_FOLDERS_PER_RUN} more changed folders are imported on the next runs`);
        for (const folder of todo.slice(0, MAX_FOLDERS_PER_RUN)) {
          if (folder.objects.length > MAX_FILES_PER_FOLDER) {
            result.errors.push(`${folder.folder || '/'}: more than ${MAX_FILES_PER_FOLDER} files in one folder`);
            continue;
          }
          try {
            result.imports.push(await importFolder(ctx, row, store, folder, limits));
            for (const o of folder.objects) objects[o.key] = o.etag;
          } catch (err) {
            result.errors.push(`${folder.folder || '/'}: ${errorMessage(err)}`);
          }
        }
      }
    } catch (err) {
      result.errors.push(errorMessage(err));
    }
    const failed = result.errors.length > 0;
    const minutes = failed ? Math.min(row.scheduleMinutes, ERROR_RETRY_MINUTES) : row.scheduleMinutes;
    await ctx.db
      .update(costSources)
      .set({
        lastStatus: failed ? 'error' : 'ok',
        lastError: failed ? result.errors.slice(0, 3).join('; ').slice(0, 1000) : null,
        nextRunAt: new Date(started.getTime() + minutes * 60_000),
        state: { ...row.state, objects },
      })
      .where(eq(costSources.id, id));
    return result;
  });
}

/** Runs the enabled sources that are due, one at a time; returns how many ran. */
export async function runDueSources(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select({ id: costSources.id, name: costSources.name })
    .from(costSources)
    .where(
      sql`${costSources.enabled} and (${costSources.nextRunAt} is null or ${costSources.nextRunAt} <= ${new Date(now)})
        and (${costSources.lastStatus} <> 'running' or ${costSources.lastRunAt} is null or ${costSources.lastRunAt} < ${new Date(now - STALE_RUN_MS)})`,
    )
    .orderBy(asc(costSources.nextRunAt))
    .limit(10);
  for (const s of due) {
    try {
      await runSource(ctx, s.id, { now });
    } catch (err) {
      ctx.log.warn(`cost: source ${s.name} failed: ${errorMessage(err)}`);
    }
  }
  return due.length;
}

/** For the API: rejects running a source that is already running in this process. */
export async function assertIdle(ctx: Ctx, id: string): Promise<void> {
  const row = await loadSource(ctx, id);
  if (row.lastStatus === 'running' && row.lastRunAt && Date.now() - row.lastRunAt.getTime() < STALE_RUN_MS) throw conflict('The source is already running');
}
