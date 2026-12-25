// One plugin manager per running Opsvorn app (Ctx). The plugins table is the source of truth: every
// server instance reconciles its loaded plugins with it (at boot, after each change it makes and every
// few seconds from the runtime loop), runs each enabled plugin's code in its own sandbox (started on
// first use) and serves the contributions to the process hub (checks, notifiers, actions, panels) and
// to the API (reviews, installs, data source queries, settings, logs and usage).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, desc, eq, gte, inArray, like, lt, sql } from 'drizzle-orm';
import { hasRole, type AuthUser } from '../auth';
import type { RunOutcome } from '../checks/index';
import { channels, monitors, pluginLogs, plugins, pluginUsage, pluginVersions, teams } from '../db/schema';
import type { Ctx } from '../engine/context';
import { HttpError, badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import type { OutMessage } from '../notify/messages';
import { teamsOfUser } from '../platform/teams';
import type { ProviderField, ProviderInfo } from '../shared/types';
import { VERSION } from '../version';
import { syncPluginActions } from './actions';
import { PluginActivity, type PluginLogLevel } from './activity';
import { createHostApi } from './host-api';
import {
  emitHubChange,
  hubSeq,
  joinHub,
  leaveHub,
  notifierType,
  type ActionRunOptions,
  type HubAction,
  type HubCheck,
  type HubMember,
  type HubNotifier,
  type HubPanel,
} from './hub';
import { coerce, isSecretProperty, maskSecrets, normalize, toFields, unmaskSecrets, validate, withDefaults } from './jsonschema';
import {
  NO_PERMISSIONS,
  addedPermissions,
  authorName,
  describeContributions,
  describePermissions,
  hasCode,
  parseManifest,
  permissionsOf,
  secretDescriptions,
  secretNames,
  toPermissions,
  type ContributionLine,
  type Manifest,
  type PermissionLine,
  type Permissions,
} from './manifest';
import { PackageError, readDirectory, readPackage, verifySignature, writePackage, type PluginPackage, type SignatureCheck } from './package';
import { packBlockers, packsOf, packsOwnedBy, removePluginPacks, syncPluginPacks } from './packs';
import { BRIDGE_FILE, PANEL_BRIDGE_SOURCE, injectBridge } from './panel-bridge';
import { toCheckOutcome, toDatasourceResult, type DatasourceResult } from './results';
import { PluginSandbox, SandboxError, type ContributionKind, type SandboxEvent, type SandboxStats } from './sandbox/host';
import { compareVersions, diffKind, satisfies } from './semver';
import { loadPluginsConfig, openSecrets, sealSecrets, trustKey, type SecretBag } from './store';
import { syncPluginProviders } from './notifiers';

export type PluginSourceKind = 'upload' | 'url' | 'registry' | 'dev';

export interface PluginSource {
  kind: PluginSourceKind;
  url?: string;
  registry?: string;
  /** Dev folder name (under OPSVORN_PLUGINS_DEV_DIR). */
  folder?: string;
}

export type AutoUpdate = 'off' | 'patch' | 'minor' | 'major';
export const AUTO_UPDATE = ['off', 'patch', 'minor', 'major'] as const;

const PANEL_WINDOW_MS = 6 * 3_600_000;
const REVIEW_TTL_MS = 10 * 60_000;
const MAX_REVIEWS = 20;
const KEEP_VERSIONS = 5;
const IDLE_STOP_MS = 15 * 60_000;
const LOAD_RETRY_MS = 60_000;
const NOTIFY_TIMEOUT_MS = 30_000;
const DATASOURCE_TIMEOUT_MS = 30_000;
const MAX_ACTION_TIMEOUT_MS = 5 * 60_000;
const ERROR_THROTTLE_MS = 5_000;
const ICON_MAX_BYTES = 64 * 1024;
const MAX_SECRET_LENGTH = 10_000;
const RETIRE_WAIT_MS = 30_000;

const KIND_SINGULAR: Record<ContributionKind, string> = { checks: 'check', notifiers: 'notifier', datasources: 'datasource', actions: 'action' };

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export const contentTypeOf = (file: string) => CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

interface Loaded {
  id: string;
  revision: number;
  enabled: boolean;
  name: string;
  version: string;
  manifest: Manifest;
  /** What an admin approved. */
  permissions: Permissions;
  files: Map<string, Buffer>;
  sha256: string;
  /** Plain and secret settings merged, with defaults (what the plugin sees as ctx.settings). */
  settings: Record<string, unknown>;
  settingsKey: string;
  bag: SecretBag;
  teams: string[];
  sandbox: PluginSandbox | null;
  lastUsed: number;
  errorAt: number;
}

interface PendingReview {
  at: number;
  buf: Buffer;
  pkg: PluginPackage;
  source: PluginSource;
}

export interface PluginReview {
  token: string;
  source: PluginSource;
  sha256: string;
  size: number;
  manifest: {
    id: string;
    name: string;
    version: string;
    description: string;
    author: string;
    homepage: string | null;
    repository: string | null;
    license: string | null;
    categories: string[];
    keywords: string[];
    opsvorn: string;
    icon: string | null;
  };
  contributions: ContributionLine[];
  permissions: PermissionLine[];
  requested: Permissions;
  signature: SignatureCheck;
  compatible: boolean;
  opsvornVersion: string;
  installed: { version: string; enabled: boolean } | null;
  upgrade: { from: string; to: string; kind: 'major' | 'minor' | 'patch' | 'none' | 'downgrade'; addedPermissions: PermissionLine[] } | null;
  packs: Array<{ id: string; name: string; version: string; ok: boolean; errors: string[]; warnings: string[] }>;
  blockers: string[];
  warnings: string[];
  /** The publisher key is not trusted yet: installing needs trustKey (or unsigned plugins allowed). */
  needsTrust: boolean;
  canInstall: boolean;
}

export interface InstallRequest {
  token: string;
  /** The permissions the admin approved (must cover what the package asks for). */
  permissions?: unknown;
  /** Trust the publisher key the package is signed with. */
  trustKey?: boolean;
  /** Enable a new install right away (default true; upgrades keep the current state). */
  enable?: boolean;
  /** Skip the permission approval (dev reloads and auto-updates that add no permissions). */
  autoApprove?: boolean;
}

export interface InstallResult {
  plugin: PluginSummary;
  upgraded: boolean;
  from: string | null;
  /** The plugin's code failed to start (the install itself succeeded). */
  loadError: string | null;
}

export type PluginStatus = 'running' | 'ready' | 'disabled' | 'error' | 'backoff' | 'killswitch' | 'needs-config' | 'loading';

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string | null;
  categories: string[];
  enabled: boolean;
  status: PluginStatus;
  statusText: string;
  icon: string | null;
  contributions: ContributionLine[];
  permissions: PermissionLine[];
  signature: { status: string; publisher?: string; keyId?: string };
  source: PluginSource;
  teams: string[];
  autoUpdate: AutoUpdate;
  lastError: string | null;
  lastErrorAt: string | null;
  installedAt: string;
  updatedAt: string;
  usage24h: { calls: number; errors: number; avgMs: number };
  needsConfig: string | null;
  compatible: boolean;
  opsvorn: string;
}

export interface FieldInfo extends ProviderField {
  secret?: boolean;
  /** Boolean fields: the value that applies when none is set (forms show it instead of off). */
  default?: boolean;
}

export interface PluginDetail extends PluginSummary {
  manifest: Manifest;
  readme: string | null;
  settings: { values: Record<string, unknown>; fields: FieldInfo[] };
  secrets: Array<{ name: string; description: string; set: boolean }>;
  versions: Array<{
    version: string;
    sha256: string;
    size: number;
    installedAt: string;
    signature: Record<string, unknown>;
    source: Record<string, unknown>;
    active: boolean;
    compatible: boolean;
    /** What the version asks for, and what it asks for beyond the approved permissions (a rollback must re-approve those). */
    requested: Permissions | null;
    addedPermissions: PermissionLine[];
  }>;
  usage: Array<{ contribution: string; calls: number; errors: number; avgMs: number }>;
  checks: Array<{ id: string; name: string; description: string; fields: FieldInfo[]; timeoutMs: number }>;
  notifiers: Array<{ id: string; name: string; description: string; type: string }>;
  datasources: Array<{ id: string; name: string; description: string; returns: string; fields: FieldInfo[] }>;
  panels: Array<{ id: string; title: string; description: string; height: number; placement: string[]; url: string | null }>;
  actions: Array<{ id: string; type: string; name: string; description: string; dangerous: boolean; output: string[]; fields: FieldInfo[] }>;
  packs: string[];
  usedBy: { monitors: Array<{ id: string; name: string }>; channels: Array<{ id: string; name: string }> };
  sandbox: SandboxStats | null;
  loadError: string | null;
  approved: Permissions;
}

export interface DatasourceRequest {
  query?: Record<string, unknown>;
  from: number;
  to: number;
  maxDataPoints?: number;
}

export interface Actor {
  id: string | null;
}

export interface DevPlugin {
  folder: string;
  id: string | null;
  name: string | null;
  version: string | null;
  error: string | null;
  installed: boolean;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Form fields of a schema, with secret fields flagged. */
function fieldsOf(schema: Manifest['settings']): FieldInfo[] {
  return toFields(schema).map((f) => {
    const p = schema.properties[f.key]!;
    const out: FieldInfo = isSecretProperty(p) ? { ...f, secret: true } : f;
    if (p.type === 'boolean' && typeof p.default === 'boolean') out.default = p.default;
    return out;
  });
}

function sourceOf(raw: unknown): PluginSource {
  const r = (raw ?? {}) as Record<string, unknown>;
  const kind = ['upload', 'url', 'registry', 'dev'].includes(String(r.kind)) ? (r.kind as PluginSourceKind) : 'upload';
  const out: PluginSource = { kind };
  if (typeof r.url === 'string') out.url = r.url;
  if (typeof r.registry === 'string') out.registry = r.registry;
  if (typeof r.folder === 'string') out.folder = r.folder;
  return out;
}

function signatureSummary(raw: unknown): PluginSummary['signature'] {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: PluginSummary['signature'] = { status: typeof r.status === 'string' ? r.status : 'unsigned' };
  if (typeof r.publisher === 'string') out.publisher = r.publisher;
  if (typeof r.keyId === 'string') out.keyId = r.keyId;
  return out;
}

const storedSignature = (s: SignatureCheck): Record<string, unknown> => ({
  status: s.status,
  ...(s.keyId ? { keyId: s.keyId } : {}),
  ...(s.publisher ? { publisher: s.publisher } : {}),
});

function iconDataUrl(m: Manifest, files: Map<string, Buffer>): string | null {
  if (!m.icon) return null;
  const data = files.get(m.icon);
  if (!data || data.length > ICON_MAX_BYTES) return null;
  return `data:${m.icon.endsWith('.svg') ? 'image/svg+xml' : 'image/png'};base64,${data.toString('base64')}`;
}

const asAutoUpdate = (v: unknown): AutoUpdate => ((AUTO_UPDATE as readonly string[]).includes(String(v)) ? (v as AutoUpdate) : 'off');

export const devDir = (): string | null => {
  const dir = process.env.OPSVORN_PLUGINS_DEV_DIR?.trim();
  return dir ? path.resolve(dir) : null;
};

const managers = new WeakMap<Ctx, PluginManager>();

/** The plugin manager of an app (one per Ctx). */
export function getPluginManager(ctx: Ctx): PluginManager {
  let m = managers.get(ctx);
  if (!m) {
    m = new PluginManager(ctx);
    managers.set(ctx, m);
  }
  return m;
}

export class PluginManager implements HubMember {
  readonly seq = hubSeq();
  readonly activity: PluginActivity;
  /** OPSVORN_PLUGINS_DISABLED=1: nothing runs, installs and settings still work. */
  readonly killed = process.env.OPSVORN_PLUGINS_DISABLED === '1';
  private loaded = new Map<string, Loaded>();
  private failed = new Map<string, { revision: number; error: string; at: number }>();
  private retiring = new Set<PluginSandbox>();
  private reviews = new Map<string, PendingReview>();
  private privateHosts: string[] = [];
  private readying: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly ctx: Ctx) {
    this.activity = new PluginActivity(ctx);
  }

  // ---------------------------------------------------------------- lifecycle

  /** Joins the hub and loads the installed plugins (never rejects). */
  ready(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.readying) {
      joinHub(this);
      this.readying = this.reconcile().catch((err) => this.ctx.log.error(`Could not load plugins: ${errorMessage(err)}`));
    }
    return this.readying;
  }

  /** Loads, reloads and unloads plugins to match the database (coalesced: one run plus one queued). */
  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.queued) return this.queued;
    if (this.running) {
      this.queued = this.running
        .catch(() => undefined)
        .then(() => {
          this.queued = null;
          return this.reconcileNow();
        });
      return this.queued;
    }
    return this.reconcileNow();
  }

  private reconcileNow(): Promise<void> {
    const run = this.doReconcile().finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  private async doReconcile(): Promise<void> {
    if (this.closed) return;
    const cfg = await loadPluginsConfig(this.ctx);
    this.privateHosts = cfg.privateHosts;
    const rows = await this.ctx.db.select({ id: plugins.id, revision: plugins.revision }).from(plugins);
    let changed = false;
    const seen = new Set<string>();
    for (const r of rows) {
      seen.add(r.id);
      if (this.closed) return;
      const cur = this.loaded.get(r.id);
      if (cur && cur.revision === r.revision) continue;
      const failed = this.failed.get(r.id);
      if (failed && failed.revision === r.revision && Date.now() - failed.at < LOAD_RETRY_MS) continue;
      try {
        await this.load(r.id);
        this.failed.delete(r.id);
      } catch (err) {
        const error = errorMessage(err);
        if (failed?.error !== error) this.ctx.log.error(`Plugin ${r.id} could not be loaded: ${error}`);
        this.failed.set(r.id, { revision: r.revision, error, at: Date.now() });
        // Never keep serving an older revision the database no longer describes.
        if (cur) this.unload(r.id);
      }
      changed = true;
    }
    for (const id of [...this.loaded.keys()]) {
      if (seen.has(id)) continue;
      this.unload(id);
      changed = true;
    }
    for (const id of [...this.failed.keys()]) if (!seen.has(id)) this.failed.delete(id);
    if (changed) this.contributionsChanged();
  }

  /** Periodic work: reconcile and stop sandboxes nobody used for a while. */
  async tick(): Promise<void> {
    await this.reconcile();
    const now = Date.now();
    for (const p of this.loaded.values()) {
      if (!p.sandbox || now - p.lastUsed < IDLE_STOP_MS || p.sandbox.stats().inFlight > 0) continue;
      this.retire(p.sandbox);
      p.sandbox = null;
    }
  }

  private async load(id: string): Promise<void> {
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) {
      this.unload(id);
      return;
    }
    const prev = this.loaded.get(id);
    const [ver] = await this.ctx.db
      .select({ sha256: pluginVersions.sha256 })
      .from(pluginVersions)
      .where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, row.version)));
    if (!ver) throw new Error(`The package of version ${row.version} is missing`);
    let files: Map<string, Buffer>;
    let manifest: Manifest;
    if (prev && prev.sha256 === ver.sha256) {
      files = prev.files;
      manifest = prev.manifest;
    } else {
      const [pkgRow] = await this.ctx.db
        .select({ data: pluginVersions.package })
        .from(pluginVersions)
        .where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, row.version)));
      if (!pkgRow) throw new Error(`The package of version ${row.version} is missing`);
      const pkg = readPackage(Buffer.from(pkgRow.data));
      if (pkg.sha256 !== ver.sha256) throw new Error('The stored package does not match its checksum');
      if (pkg.manifest.id !== id || pkg.manifest.version !== row.version) throw new Error(`The stored package is ${pkg.manifest.id} ${pkg.manifest.version}`);
      files = pkg.files;
      manifest = pkg.manifest;
    }
    const bag = openSecrets(this.ctx, row.secrets);
    const settings = withDefaults(manifest.settings, coerce(manifest.settings, { ...(row.settings ?? {}), ...bag.settings }));
    const settingsKey = JSON.stringify(settings);
    const next: Loaded = {
      id,
      revision: row.revision,
      enabled: row.enabled,
      name: row.name,
      version: row.version,
      manifest,
      permissions: toPermissions(row.permissions),
      files,
      sha256: ver.sha256,
      settings,
      settingsKey,
      bag,
      teams: Array.isArray(row.teams) ? row.teams : [],
      sandbox: null,
      lastUsed: prev?.lastUsed ?? Date.now(),
      errorAt: prev?.errorAt ?? 0,
    };
    // Same code and settings: the running sandbox stays (permissions and secrets are read live).
    if (prev?.sandbox) {
      if (prev.sha256 === next.sha256 && prev.settingsKey === settingsKey && row.enabled && !this.killed) next.sandbox = prev.sandbox;
      else this.retire(prev.sandbox);
    }
    this.loaded.set(id, next);
  }

  private unload(id: string): void {
    const p = this.loaded.get(id);
    if (!p) return;
    this.loaded.delete(id);
    if (p.sandbox) this.retire(p.sandbox);
  }

  /** Stops a sandbox once its calls finished (at most RETIRE_WAIT_MS later). */
  private retire(sandbox: PluginSandbox): void {
    if (this.retiring.has(sandbox)) return;
    this.retiring.add(sandbox);
    const started = Date.now();
    const done = () => {
      void sandbox.stop().finally(() => this.retiring.delete(sandbox));
    };
    const poll = () => {
      if (sandbox.stats().inFlight === 0 || Date.now() - started > RETIRE_WAIT_MS || this.closed) done();
      else setTimeout(poll, 200).unref();
    };
    poll();
  }

  private contributionsChanged(): void {
    syncPluginProviders();
    syncPluginActions();
    emitHubChange();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    leaveHub(this);
    const sandboxes = [...this.loaded.values()].flatMap((p) => (p.sandbox ? [p.sandbox] : []));
    this.loaded.clear();
    this.contributionsChanged();
    await Promise.allSettled([...sandboxes, ...this.retiring].map((s) => s.stop()));
    this.retiring.clear();
    await this.running?.catch(() => undefined);
    await this.activity.close();
  }

  // ---------------------------------------------------------------- sandboxes

  private sandboxOf(p: Loaded): PluginSandbox {
    if (p.sandbox) return p.sandbox;
    const id = p.id;
    const entry = p.files.get(p.manifest.entry);
    const live = () => this.loaded.get(id);
    p.sandbox = new PluginSandbox({
      pluginId: id,
      version: p.version,
      code: entry ? entry.toString('utf8') : '',
      filename: `plugin:${id}/${p.manifest.entry}`,
      settings: p.settings,
      onHost: createHostApi({
        ctx: this.ctx,
        pluginId: id,
        permissions: () => {
          const cur = live();
          return cur?.enabled ? cur.permissions : NO_PERMISSIONS;
        },
        privateHosts: () => this.privateHosts,
        secret: async (name) => live()?.bag.secrets[name] ?? null,
        onCall: (op) => this.activity.record(id, `host:${op}`, 0, true),
      }),
      onLog: (level, message, attrs) => this.activity.log(id, level, message, attrs),
      onEvent: (event) => this.onSandboxEvent(id, event),
    });
    return p.sandbox;
  }

  private onSandboxEvent(id: string, event: SandboxEvent): void {
    this.activity.log(id, event.type === 'started' ? 'info' : 'error', event.message, { event: event.type });
    if (event.type === 'started') return;
    const p = this.loaded.get(id);
    if (!p || this.closed) return;
    const now = Date.now();
    // Timeouts can repeat on every call; crashes are already rate-limited by the sandbox's backoff.
    if (event.type === 'timeout') {
      if (now - p.errorAt < ERROR_THROTTLE_MS) return;
      p.errorAt = now;
    }
    // Not a revision bump: other instances need not reload for this.
    void this.ctx.db
      .update(plugins)
      .set({ lastError: event.message.slice(0, 1000), lastErrorAt: new Date(now) })
      .where(eq(plugins.id, id))
      .catch(() => undefined);
  }

  private enabledPlugin(id: string): Loaded {
    const p = this.loaded.get(id);
    if (!p || this.closed) throw notFound('Plugin');
    if (this.killed) throw new HttpError(503, 'Plugins are turned off on this server (OPSVORN_PLUGINS_DISABLED)');
    if (!p.enabled) throw new HttpError(409, `Plugin ${p.name} is disabled`);
    return p;
  }

  /** Calls one contribution in the plugin's sandbox and counts it. */
  private async invoke(id: string, kind: ContributionKind, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const p = this.enabledPlugin(id);
    const sandbox = this.sandboxOf(p);
    p.lastUsed = Date.now();
    const contribution = `${KIND_SINGULAR[kind]}:${name}`;
    const started = performance.now();
    try {
      const exported = await sandbox.start();
      if (!exported[kind].includes(name)) {
        throw new SandboxError('plugin', `The plugin's code does not export the ${KIND_SINGULAR[kind]} "${name}" (definePlugin({ ${kind}: { "${name}": … } }))`);
      }
      const result = await sandbox.call(kind, name, args, timeoutMs);
      this.activity.record(id, contribution, performance.now() - started, true);
      return result;
    } catch (err) {
      this.activity.record(id, contribution, performance.now() - started, false);
      throw err;
    }
  }

  // ---------------------------------------------------------------- hub member

  has(pluginId: string): boolean {
    return !this.closed && !this.killed && this.loaded.get(pluginId)?.enabled === true;
  }

  private enabledPlugins(): Loaded[] {
    if (this.closed || this.killed) return [];
    return [...this.loaded.values()].filter((p) => p.enabled).sort((a, b) => a.id.localeCompare(b.id));
  }

  notifiers(): HubNotifier[] {
    return this.enabledPlugins().flatMap((p) =>
      p.manifest.contributes.notifiers.map((n) => {
        const type = notifierType(p.id, n.id);
        const info: ProviderInfo = {
          type,
          label: n.name,
          fields: toFields(n.config),
          contactMethod: false,
          category: n.category,
          description: n.description || `From the ${p.name} plugin`,
        };
        return { type, pluginId: p.id, notifierId: n.id, info };
      }),
    );
  }

  checks(): HubCheck[] {
    return this.enabledPlugins().flatMap((p) =>
      p.manifest.contributes.checks.map((c) => ({
        pluginId: p.id,
        pluginName: p.name,
        version: p.version,
        checkId: c.id,
        name: c.name,
        description: c.description,
        config: c.config,
        timeoutMs: c.timeoutMs,
      })),
    );
  }

  actions(): HubAction[] {
    return this.enabledPlugins().flatMap((p) =>
      p.manifest.contributes.actions.map((a) => ({
        type: `plugin.${p.id}.${a.id}`,
        pluginId: p.id,
        pluginName: p.name,
        actionId: a.id,
        name: a.name,
        description: a.description,
        input: a.input,
        output: a.output,
        dangerous: a.dangerous,
      })),
    );
  }

  panels(): HubPanel[] {
    return this.enabledPlugins().flatMap((p) =>
      p.manifest.contributes.panels.map((x) => ({
        type: `plugin.${p.id}.${x.id}`,
        pluginId: p.id,
        pluginName: p.name,
        panelId: x.id,
        title: x.title,
        description: x.description,
        height: x.height,
        placement: x.placement,
      })),
    );
  }

  async runCheck(pluginId: string, checkId: string, config: Record<string, unknown>, timeoutMs: number): Promise<RunOutcome> {
    const started = performance.now();
    try {
      const p = this.enabledPlugin(pluginId);
      const check = p.manifest.contributes.checks.find((c) => c.id === checkId);
      if (!check) return { status: 'down', latencyMs: 0, message: `Plugin ${pluginId} has no check type "${checkId}"` };
      const res = normalize(check.config, config);
      if (!res.ok) return { status: 'down', latencyMs: 0, message: `Invalid check settings: ${res.error}` };
      const ms = Math.max(1000, Math.min(timeoutMs || check.timeoutMs, check.timeoutMs));
      const raw = await this.invoke(pluginId, 'checks', checkId, { config: res.value, ctx: { timeoutMs: ms } }, ms);
      return toCheckOutcome(raw, performance.now() - started);
    } catch (err) {
      const message = err instanceof SandboxError && err.code === 'timeout' ? `Timed out: ${err.message}` : `Plugin error: ${errorMessage(err)}`;
      return { status: 'down', latencyMs: Math.round(performance.now() - started), message: message.slice(0, 1000) };
    }
  }

  async sendNotification(pluginId: string, notifierId: string, config: Record<string, unknown>, msg: OutMessage): Promise<void> {
    const p = this.enabledPlugin(pluginId);
    const notifier = p.manifest.contributes.notifiers.find((n) => n.id === notifierId);
    if (!notifier) throw new Error(`Plugin ${pluginId} has no notifier "${notifierId}"`);
    const res = normalize(notifier.config, config);
    if (!res.ok) throw new Error(`Channel settings: ${res.error}`);
    const message = JSON.parse(JSON.stringify(msg)) as Record<string, unknown>;
    await this.invoke(pluginId, 'notifiers', notifierId, { config: res.value, message, ctx: { timeoutMs: NOTIFY_TIMEOUT_MS } }, NOTIFY_TIMEOUT_MS);
  }

  async runAction(pluginId: string, actionId: string, input: Record<string, unknown>, opts: ActionRunOptions): Promise<unknown> {
    const p = this.enabledPlugin(pluginId);
    const action = p.manifest.contributes.actions.find((a) => a.id === actionId);
    if (!action) throw new SandboxError('plugin', `Plugin ${pluginId} has no action "${actionId}"`);
    const res = normalize(action.input, input ?? {});
    if (!res.ok) throw new SandboxError('plugin', `Invalid input: ${res.error}`);
    const ms = Math.max(1000, Math.min(opts.timeoutMs || 60_000, MAX_ACTION_TIMEOUT_MS));
    const result = await this.invoke(pluginId, 'actions', actionId, { input: res.value, ctx: { timeoutMs: ms, run: opts.run ?? null } }, ms);
    if (result === undefined || result === null) return {};
    return typeof result === 'object' && !Array.isArray(result) ? result : { result };
  }

  async queryDatasource(pluginId: string, datasourceId: string, req: DatasourceRequest): Promise<DatasourceResult> {
    const p = this.enabledPlugin(pluginId);
    const ds = p.manifest.contributes.datasources.find((d) => d.id === datasourceId);
    if (!ds) throw notFound('Data source');
    const res = normalize(ds.query, req.query ?? {});
    if (!res.ok) throw badRequest(res.error);
    const from = Math.floor(req.from);
    const to = Math.floor(req.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw badRequest('The time range is invalid');
    const maxDataPoints = Math.max(1, Math.min(Math.floor(req.maxDataPoints ?? 300), 5000));
    const request = {
      query: res.value,
      range: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), fromMs: from, toMs: to },
      maxDataPoints,
      intervalMs: Math.max(1000, Math.floor((to - from) / maxDataPoints)),
    };
    const raw = await this.invoke(pluginId, 'datasources', datasourceId, { request, ctx: { timeoutMs: DATASOURCE_TIMEOUT_MS } }, DATASOURCE_TIMEOUT_MS);
    try {
      return toDatasourceResult(raw, ds.returns);
    } catch (err) {
      throw new SandboxError('plugin', errorMessage(err));
    }
  }

  // ---------------------------------------------------------------- panels

  private panelMac(id: string, version: string, exp: number): string {
    return crypto.createHmac('sha256', this.ctx.secret).update(`plugin-panel:${id}:${version}:${exp}`).digest('base64url').slice(0, 32);
  }

  /** Signed path prefix of a plugin's UI files: stable for a few hours, so frames do not reload. */
  panelBase(pluginId: string): string | null {
    const p = this.loaded.get(pluginId);
    if (!p || !p.enabled || this.killed || this.closed) return null;
    const exp = Math.ceil(Date.now() / PANEL_WINDOW_MS) * PANEL_WINDOW_MS + PANEL_WINDOW_MS;
    return `/plugins/${encodeURIComponent(pluginId)}/ui/~${exp.toString(36)}.${this.panelMac(pluginId, p.version, exp)}/`;
  }

  /** Plugin settings a panel may see (context.settings): every setting except secret ones. */
  panelSettings(pluginId: string): Record<string, unknown> {
    const p = this.loaded.get(pluginId);
    if (!p) return {};
    const props = p.manifest.settings.properties;
    return Object.fromEntries(Object.entries(p.settings).filter(([key]) => props[key] && !isSecretProperty(props[key])));
  }

  panelUrl(pluginId: string, panelId: string): string | null {
    const panel = this.loaded.get(pluginId)?.manifest.contributes.panels.find((x) => x.id === panelId);
    const base = panel ? this.panelBase(pluginId) : null;
    return base && panel ? base + panel.path.slice('ui/'.length) : null;
  }

  private panelTokenValid(p: Loaded, token: string): boolean {
    const m = /^~([0-9a-z]{1,12})\.([A-Za-z0-9_-]{32})$/.exec(token);
    if (!m) return false;
    const exp = parseInt(m[1]!, 36);
    const now = Date.now();
    if (!Number.isFinite(exp) || exp < now || exp > now + 3 * PANEL_WINDOW_MS) return false;
    const want = Buffer.from(this.panelMac(p.id, p.version, exp));
    const got = Buffer.from(m[2]!);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }

  /** A file of a plugin's ui/ folder for a signed panel URL (null: not found or not allowed). */
  async panelAsset(pluginId: string, token: string, rel: string): Promise<{ body: Buffer; type: string } | null> {
    let p = this.loaded.get(pluginId);
    if (!p) {
      // Installed on another instance a moment ago.
      await this.reconcile();
      p = this.loaded.get(pluginId);
    }
    if (!p || !p.enabled || this.killed || !this.panelTokenValid(p, token)) return null;
    if (rel.includes('\\') || rel.split('/').some((s) => s === '..' || s === '.')) return null;
    if (rel === BRIDGE_FILE || rel.endsWith(`/${BRIDGE_FILE}`)) return { body: Buffer.from(PANEL_BRIDGE_SOURCE), type: 'text/javascript; charset=utf-8' };
    const file = p.files.get(`ui/${rel}`);
    if (!file) return null;
    const type = contentTypeOf(rel);
    return { body: type.startsWith('text/html') ? Buffer.from(injectBridge(file.toString('utf8'))) : file, type };
  }

  /** The plugin's icon (served with a restrictive CSP by the API). */
  icon(pluginId: string): { body: Buffer; type: string } | null {
    const p = this.loaded.get(pluginId);
    const icon = p?.manifest.icon;
    const data = icon ? p.files.get(icon) : undefined;
    if (!icon || !data) return null;
    return { body: data, type: icon.endsWith('.svg') ? 'image/svg+xml' : 'image/png' };
  }

  // ---------------------------------------------------------------- access

  /** Which plugins a user may use (pickers, data source queries, panels): admins and team members. */
  async accessFilter(user: Pick<AuthUser, 'id' | 'role'> | null): Promise<(pluginId: string) => boolean> {
    if (!user || hasRole(user, 'admin')) return () => true;
    let handles: Set<string> | null = null;
    const restricted = [...this.loaded.values()].some((p) => p.teams.length > 0);
    if (restricted) handles = new Set((await teamsOfUser(this.ctx.db, user.id)).map((t) => t.handle));
    return (pluginId) => {
      const p = this.loaded.get(pluginId);
      if (!p) return false;
      return !p.teams.length || (handles !== null && p.teams.some((h) => handles!.has(h)));
    };
  }

  async canUse(user: Pick<AuthUser, 'id' | 'role'> | null, pluginId: string): Promise<boolean> {
    return (await this.accessFilter(user))(pluginId);
  }

  async assertCanUse(user: Pick<AuthUser, 'id' | 'role'> | null, pluginId: string): Promise<void> {
    if (!this.loaded.has(pluginId)) throw notFound('Plugin');
    if (!(await this.canUse(user, pluginId))) throw forbidden('This plugin is limited to other teams');
  }

  // ---------------------------------------------------------------- review and install

  private pruneReviews(): void {
    const now = Date.now();
    for (const [k, r] of this.reviews) if (now - r.at > REVIEW_TTL_MS) this.reviews.delete(k);
    while (this.reviews.size > MAX_REVIEWS) this.reviews.delete(this.reviews.keys().next().value!);
  }

  /** Reads a package and describes what installing it would do (cached for the install call). */
  async review(buf: Buffer, source: PluginSource): Promise<PluginReview> {
    let pkg: PluginPackage;
    try {
      pkg = readPackage(buf);
    } catch (err) {
      if (err instanceof PackageError) throw badRequest(err.message);
      throw err;
    }
    this.pruneReviews();
    this.reviews.delete(pkg.sha256);
    this.reviews.set(pkg.sha256, { at: Date.now(), buf, pkg, source });
    return this.describe(pkg, source);
  }

  private async describe(pkg: PluginPackage, source: PluginSource): Promise<PluginReview> {
    const m = pkg.manifest;
    const cfg = await loadPluginsConfig(this.ctx);
    const signature = verifySignature(pkg, cfg.trustedKeys);
    const compatible = satisfies(VERSION, m.opsvorn);
    const requested = permissionsOf(m);
    const [row] = await this.ctx.db
      .select({ version: plugins.version, enabled: plugins.enabled, permissions: plugins.permissions })
      .from(plugins)
      .where(eq(plugins.id, m.id));
    const packs = packsOf(m, pkg.files);
    const blockers: string[] = [];
    const warnings: string[] = [];
    const dev = source.kind === 'dev';
    if (signature.status === 'invalid') blockers.push(`The signature is invalid: ${signature.error ?? 'unknown error'}`);
    if (!compatible) blockers.push(`${m.name} ${m.version} needs Opsvorn ${m.opsvorn}; this server runs ${VERSION}`);
    if (signature.status === 'unsigned' && !cfg.allowUnsigned && !dev) blockers.push('The package is not signed, and this server only installs signed plugins (Settings → Allow unsigned plugins)');
    blockers.push(...(await packBlockers(this.ctx, m.id, packs)));
    if (row && row.version === m.version) warnings.push(`Version ${m.version} is already installed; installing it again replaces the package`);
    if (signature.status === 'untrusted') warnings.push(`Signed by an unknown publisher key (${signature.keyId})`);
    if (signature.status === 'unsigned' && (cfg.allowUnsigned || dev)) warnings.push('The package is not signed: nobody vouches for where it came from');
    if (requested.network.includes('*')) warnings.push('The plugin can make HTTP requests to any public host');
    const needsTrust = signature.status === 'untrusted' && !cfg.allowUnsigned && !dev;
    let upgrade: PluginReview['upgrade'] = null;
    if (row) {
      const cmp = compareVersions(m.version, row.version);
      upgrade = {
        from: row.version,
        to: m.version,
        kind: cmp < 0 ? 'downgrade' : diffKind(row.version, m.version),
        addedPermissions: addedPermissions(toPermissions(row.permissions), requested, m.id),
      };
    }
    return {
      token: pkg.sha256,
      source,
      sha256: pkg.sha256,
      size: pkg.size,
      manifest: {
        id: m.id,
        name: m.name,
        version: m.version,
        description: m.description,
        author: authorName(m),
        homepage: m.homepage ?? null,
        repository: m.repository ?? null,
        license: m.license ?? null,
        categories: m.categories,
        keywords: m.keywords,
        opsvorn: m.opsvorn,
        icon: iconDataUrl(m, pkg.files),
      },
      contributions: describeContributions(m),
      permissions: describePermissions(requested, m.id),
      requested,
      signature,
      compatible,
      opsvornVersion: VERSION,
      installed: row ? { version: row.version, enabled: row.enabled } : null,
      upgrade,
      packs: packs.map(({ definition: _d, ...rest }) => rest),
      blockers,
      warnings,
      needsTrust,
      canInstall: blockers.length === 0,
    };
  }

  /** Installs (or upgrades to) a reviewed package. */
  async install(req: InstallRequest, actor: Actor): Promise<InstallResult> {
    this.pruneReviews();
    const pending = this.reviews.get(req.token);
    if (!pending) throw new HttpError(410, 'The review expired or was made on another server; review the plugin again');
    const { pkg, source, buf } = pending;
    const m = pkg.manifest;
    const review = await this.describe(pkg, source);
    if (review.blockers.length) throw conflict(review.blockers[0]!);
    let signature = review.signature;
    const trusting = signature.status === 'untrusted' && req.trustKey === true;
    if (review.needsTrust && !trusting) throw conflict(`${m.name} is signed by an untrusted publisher key (${signature.keyId}); trust the key to install it`);
    const requested = review.requested;
    const approved = req.autoApprove ? requested : toPermissions(req.permissions);
    const missing = addedPermissions(approved, requested, m.id);
    if (missing.length) throw conflict(`Approve the plugin's permissions to install it: ${missing.map((l) => l.text).join('; ')}`);
    // Only trust the key once nothing else can refuse the install.
    if (trusting) {
      await trustKey(this.ctx, { id: signature.keyId!, name: signature.publisher ?? (authorName(m) || m.id), publicKey: signature.publicKey! });
      signature = { ...signature, status: 'trusted', publisher: authorName(m) || m.id };
    }

    const now = new Date();
    const packs = packsOf(m, pkg.files);
    const from = review.installed?.version ?? null;
    await this.ctx.db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: plugins.id }).from(plugins).where(eq(plugins.id, m.id));
      const common = {
        name: m.name,
        version: m.version,
        manifest: m as unknown as Record<string, unknown>,
        permissions: requested as unknown as Record<string, unknown>,
        source: source as unknown as Record<string, unknown>,
        signature: storedSignature(signature),
        lastError: null,
        lastErrorAt: null,
        updatedAt: now,
      };
      if (existing) {
        await tx
          .update(plugins)
          .set({ ...common, revision: sql`${plugins.revision} + 1` })
          .where(eq(plugins.id, m.id));
      } else {
        await tx.insert(plugins).values({ id: m.id, ...common, enabled: req.enable ?? true, installedBy: actor.id, installedAt: now });
      }
      const version = {
        sha256: pkg.sha256,
        size: buf.length,
        package: buf,
        manifest: m as unknown as Record<string, unknown>,
        signature: storedSignature(signature),
        source: source as unknown as Record<string, unknown>,
        installedBy: actor.id,
        installedAt: now,
      };
      await tx
        .insert(pluginVersions)
        .values({ pluginId: m.id, version: m.version, ...version })
        .onConflictDoUpdate({ target: [pluginVersions.pluginId, pluginVersions.version], set: version });
    });
    await this.pruneVersions(m.id, m.version);
    await syncPluginPacks(this.ctx, m.id, packs, actor.id);
    this.reviews.delete(req.token);
    await this.reconcile();
    const loadError = await this.trialStart(m.id);
    return { plugin: await this.summary(m.id), upgraded: from !== null, from, loadError };
  }

  /** Starts the plugin's code once so load errors show up right after installing. */
  private async trialStart(id: string): Promise<string | null> {
    const p = this.loaded.get(id);
    if (!p) return this.failed.get(id)?.error ?? null;
    if (!p.enabled || this.killed || !hasCode(p.manifest)) return null;
    try {
      const exported = await this.sandboxOf(p).start();
      const c = p.manifest.contributes;
      const missing = [
        ...c.checks.filter((x) => !exported.checks.includes(x.id)).map((x) => `check "${x.id}"`),
        ...c.notifiers.filter((x) => !exported.notifiers.includes(x.id)).map((x) => `notifier "${x.id}"`),
        ...c.datasources.filter((x) => !exported.datasources.includes(x.id)).map((x) => `data source "${x.id}"`),
        ...c.actions.filter((x) => !exported.actions.includes(x.id)).map((x) => `action "${x.id}"`),
      ];
      if (!missing.length) return null;
      const error = `The plugin's code does not export the ${missing.join(', ')} its manifest declares`;
      this.activity.log(id, 'error', error);
      return error;
    } catch (err) {
      return errorMessage(err);
    }
  }

  /** Keeps the newest versions (and the active one) for rollback. */
  private async pruneVersions(id: string, active: string): Promise<void> {
    const rows = await this.ctx.db
      .select({ id: pluginVersions.id, version: pluginVersions.version })
      .from(pluginVersions)
      .where(eq(pluginVersions.pluginId, id))
      .orderBy(desc(pluginVersions.installedAt));
    const drop = rows.filter((r, i) => i >= KEEP_VERSIONS && r.version !== active).map((r) => r.id);
    if (drop.length) await this.ctx.db.delete(pluginVersions).where(inArray(pluginVersions.id, drop));
  }

  /** Switches to a version installed before (re-approving any permissions it adds). */
  async rollback(id: string, version: string, approvedRaw: unknown, actor: Actor): Promise<InstallResult> {
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    if (row.version === version) throw badRequest(`Version ${version} is already active`);
    const [ver] = await this.ctx.db
      .select()
      .from(pluginVersions)
      .where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, version)));
    if (!ver) throw notFound('Version');
    let pkg: PluginPackage;
    try {
      pkg = readPackage(Buffer.from(ver.package));
    } catch (err) {
      throw badRequest(`The stored package of ${version} is unreadable: ${errorMessage(err)}`);
    }
    const m = pkg.manifest;
    if (!satisfies(VERSION, m.opsvorn)) throw conflict(`${m.name} ${version} needs Opsvorn ${m.opsvorn}; this server runs ${VERSION}`);
    const requested = permissionsOf(m);
    const current = toPermissions(row.permissions);
    const added = addedPermissions(current, requested, id);
    if (added.length) {
      const missing = addedPermissions(toPermissions(approvedRaw), requested, id).filter((l) => added.some((a) => a.kind === l.kind && a.value === l.value));
      if (missing.length) throw conflict(`Version ${version} needs more permissions; approve them to roll back: ${missing.map((l) => l.text).join('; ')}`);
    }
    const packs = packsOf(m, pkg.files);
    const blockers = await packBlockers(this.ctx, id, packs);
    if (blockers.length) throw conflict(blockers[0]!);
    await this.ctx.db
      .update(plugins)
      .set({
        name: m.name,
        version,
        manifest: m as unknown as Record<string, unknown>,
        permissions: requested as unknown as Record<string, unknown>,
        signature: ver.signature,
        source: ver.source,
        lastError: null,
        lastErrorAt: null,
        revision: sql`${plugins.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(plugins.id, id));
    await syncPluginPacks(this.ctx, id, packs, actor.id);
    await this.reconcile();
    const loadError = await this.trialStart(id);
    return { plugin: await this.summary(id), upgraded: true, from: row.version, loadError };
  }

  private async bump(id: string, set: Partial<typeof plugins.$inferInsert>): Promise<void> {
    const res = await this.ctx.db
      .update(plugins)
      .set({ ...set, revision: sql`${plugins.revision} + 1`, updatedAt: new Date() })
      .where(eq(plugins.id, id))
      .returning({ id: plugins.id });
    if (!res.length) throw notFound('Plugin');
    await this.reconcile();
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginSummary> {
    await this.bump(id, { enabled, ...(enabled ? { lastError: null, lastErrorAt: null } : {}) });
    if (enabled) await this.trialStart(id);
    return this.summary(id);
  }

  async setAutoUpdate(id: string, mode: AutoUpdate): Promise<PluginSummary> {
    await this.bump(id, { autoUpdate: mode });
    return this.summary(id);
  }

  async setTeams(id: string, handles: string[]): Promise<PluginSummary> {
    const want = [...new Set(handles.map((h) => h.trim().replace(/^team:/, '').toLowerCase()).filter(Boolean))];
    if (want.length) {
      const found = new Set((await this.ctx.db.select({ handle: teams.handle }).from(teams).where(inArray(teams.handle, want))).map((t) => t.handle));
      const unknown = want.filter((h) => !found.has(h));
      if (unknown.length) throw badRequest(`Unknown team ${unknown.map((h) => `team:${h}`).join(', ')}`);
    }
    await this.bump(id, { teams: want });
    return this.summary(id);
  }

  /** Saves plugin settings; secret settings sent back masked keep their stored value. */
  async updateSettings(id: string, input: Record<string, unknown>): Promise<PluginDetail> {
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    const parsed = parseManifest(row.manifest);
    if (!parsed.ok) throw badRequest(`The plugin's manifest is invalid: ${parsed.errors[0]}`);
    const schema = parsed.manifest.settings;
    const bag = openSecrets(this.ctx, row.secrets);
    const prev = { ...(row.settings ?? {}), ...bag.settings };
    const res = normalize(schema, unmaskSecrets(schema, input, prev));
    if (!res.ok) throw badRequest(res.error);
    const plain: Record<string, unknown> = {};
    const secret: Record<string, string> = {};
    for (const [key, value] of Object.entries(res.value)) {
      const p = schema.properties[key];
      if (p && isSecretProperty(p)) {
        if (value !== undefined && value !== null && value !== '') secret[key] = String(value);
      } else plain[key] = value;
    }
    await this.bump(id, { settings: plain, secrets: sealSecrets(this.ctx, { ...bag, settings: secret }) });
    return this.detail(id);
  }

  /** Sets (or clears, with null) one of the named secrets the plugin declares. */
  async setSecret(id: string, name: string, value: string | null): Promise<PluginDetail> {
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    const parsed = parseManifest(row.manifest);
    if (!parsed.ok) throw badRequest(`The plugin's manifest is invalid: ${parsed.errors[0]}`);
    if (!secretNames(parsed.manifest).includes(name)) throw badRequest(`${row.name} does not declare the secret ${name.slice(0, 64)}`);
    if (value !== null && (typeof value !== 'string' || !value.length || value.length > MAX_SECRET_LENGTH)) {
      throw badRequest(`Secret values are 1 to ${MAX_SECRET_LENGTH} characters`);
    }
    const bag = openSecrets(this.ctx, row.secrets);
    const secrets = { ...bag.secrets };
    if (value === null) delete secrets[name];
    else secrets[name] = value;
    await this.bump(id, { secrets: sealSecrets(this.ctx, { ...bag, secrets }) });
    return this.detail(id);
  }

  /** Monitors and channels that use the plugin. */
  async usedBy(id: string): Promise<PluginDetail['usedBy']> {
    const [mons, chans] = await Promise.all([
      this.ctx.db
        .select({ id: monitors.id, name: monitors.name })
        .from(monitors)
        .where(and(eq(monitors.type, 'plugin'), sql`${monitors.config}->>'pluginId' = ${id}`))
        .orderBy(asc(monitors.name))
        .limit(200),
      this.ctx.db
        .select({ id: channels.id, name: channels.name })
        .from(channels)
        .where(like(channels.type, `plugin:${id}:%`))
        .orderBy(asc(channels.name))
        .limit(200),
    ]);
    return { monitors: mons, channels: chans };
  }

  /** Removes a plugin and its versions, storage, logs and packs (refused while in use unless forced). */
  async uninstall(id: string, force: boolean): Promise<{ id: string; name: string; version: string }> {
    const [row] = await this.ctx.db.select({ id: plugins.id, name: plugins.name, version: plugins.version }).from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    if (!force) {
      const used = await this.usedBy(id);
      const names = [...used.monitors.map((x) => `monitor “${x.name}”`), ...used.channels.map((x) => `channel “${x.name}”`)];
      if (names.length) {
        const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
        throw conflict(`${row.name} is used by ${shown}; remove those first or uninstall anyway`);
      }
    }
    await this.activity.flush().catch(() => undefined);
    await this.ctx.db.delete(plugins).where(eq(plugins.id, id));
    this.activity.forget(id);
    await removePluginPacks(this.ctx, id);
    await this.reconcile();
    return row;
  }

  /** Restarts the plugin's sandbox (it starts again on the next call). */
  async restart(id: string): Promise<PluginSummary> {
    const p = this.enabledPlugin(id);
    if (p.sandbox) {
      this.retire(p.sandbox);
      p.sandbox = null;
    }
    p.errorAt = 0;
    const error = await this.trialStart(id);
    await this.ctx.db
      .update(plugins)
      .set({ lastError: error?.slice(0, 1000) ?? null, lastErrorAt: error ? new Date() : null })
      .where(eq(plugins.id, id));
    return this.summary(id);
  }

  // ---------------------------------------------------------------- dev mode

  /** Plugin folders under OPSVORN_PLUGINS_DEV_DIR. */
  devList(): { dir: string | null; plugins: DevPlugin[] } {
    const dir = devDir();
    if (!dir) return { dir: null, plugins: [] };
    let names: string[] = [];
    try {
      names = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort();
    } catch {
      return { dir, plugins: [] };
    }
    const out = names.flatMap((folder): DevPlugin[] => {
      const file = path.join(dir, folder, 'opsvorn-plugin.json');
      if (!fs.existsSync(file)) return [];
      try {
        const res = parseManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
        if (!res.ok) return [{ folder, id: null, name: null, version: null, error: res.errors[0] ?? 'Invalid manifest', installed: false }];
        return [{ folder, id: res.manifest.id, name: res.manifest.name, version: res.manifest.version, error: null, installed: this.loaded.has(res.manifest.id) }];
      } catch (err) {
        return [{ folder, id: null, name: null, version: null, error: errorMessage(err), installed: false }];
      }
    });
    return { dir, plugins: out };
  }

  /** Packs a dev folder and installs it (unsigned, permissions approved by the admin who loads it). */
  async devLoad(folder: string, actor: Actor): Promise<InstallResult> {
    const dir = devDir();
    if (!dir) throw badRequest('Developer mode is off (set OPSVORN_PLUGINS_DEV_DIR to a folder of plugins)');
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(folder) || folder.startsWith('.')) throw badRequest('Invalid folder name');
    const full = path.join(dir, folder);
    if (!fs.existsSync(path.join(full, 'opsvorn-plugin.json'))) throw notFound('Plugin folder');
    let buf: Buffer;
    try {
      buf = writePackage(readDirectory(full));
    } catch (err) {
      throw badRequest(errorMessage(err));
    }
    const review = await this.review(buf, { kind: 'dev', folder });
    if (review.blockers.length) throw badRequest(review.blockers[0]!);
    return this.install({ token: review.token, autoApprove: true }, actor);
  }

  // ---------------------------------------------------------------- reads

  private async usage24h(ids: string[]): Promise<Map<string, { calls: number; errors: number; totalMs: number }>> {
    if (!ids.length) return new Map();
    const since = new Date(Date.now() - 24 * 3_600_000);
    const rows = await this.ctx.db
      .select({
        pluginId: pluginUsage.pluginId,
        calls: sql<number>`coalesce(sum(${pluginUsage.calls}), 0)`,
        errors: sql<number>`coalesce(sum(${pluginUsage.errors}), 0)`,
        totalMs: sql<number>`coalesce(sum(${pluginUsage.totalMs}), 0)`,
      })
      .from(pluginUsage)
      .where(and(inArray(pluginUsage.pluginId, ids), gte(pluginUsage.hour, since), sql`${pluginUsage.contribution} not like 'host:%'`))
      .groupBy(pluginUsage.pluginId);
    return new Map(rows.map((r) => [r.pluginId, { calls: Number(r.calls), errors: Number(r.errors), totalMs: Number(r.totalMs) }]));
  }

  private statusOf(row: typeof plugins.$inferSelect, needsConfig: string | null): { status: PluginStatus; text: string } {
    if (!row.enabled) return { status: 'disabled', text: 'Disabled' };
    if (this.killed) return { status: 'killswitch', text: 'Plugins are turned off on this server (OPSVORN_PLUGINS_DISABLED)' };
    const failed = this.failed.get(row.id);
    if (failed) return { status: 'error', text: failed.error };
    const p = this.loaded.get(row.id);
    if (!p || p.revision !== row.revision) return { status: 'loading', text: 'Loading' };
    if (needsConfig) return { status: 'needs-config', text: needsConfig };
    const stats = p.sandbox?.stats();
    if (stats?.state === 'backoff') return { status: 'backoff', text: stats.lastError ? `Crashed: ${stats.lastError}` : 'Restarting after a crash' };
    if (stats?.state === 'ready' || stats?.state === 'starting') return { status: 'running', text: stats.state === 'starting' ? 'Starting' : 'Running' };
    return { status: 'ready', text: hasCode(p.manifest) ? 'Ready (starts on first use)' : 'Ready' };
  }

  private toSummary(row: typeof plugins.$inferSelect, usage: { calls: number; errors: number; totalMs: number } | undefined): PluginSummary {
    const parsed = parseManifest(row.manifest);
    const m = parsed.ok ? parsed.manifest : null;
    const loaded = this.loaded.get(row.id);
    let needsConfig: string | null = null;
    if (m) {
      const bag = loaded && loaded.revision === row.revision ? loaded.bag : openSecrets(this.ctx, row.secrets);
      const settingsError = validate(m.settings, withDefaults(m.settings, coerce(m.settings, { ...(row.settings ?? {}), ...bag.settings })));
      const missingSecret = secretNames(m).find((n) => !bag.secrets[n]);
      needsConfig = settingsError ? `Settings: ${settingsError}` : missingSecret ? `Set the secret ${missingSecret}` : null;
    }
    const st = this.statusOf(row, needsConfig);
    const u = usage ?? { calls: 0, errors: 0, totalMs: 0 };
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      description: m?.description ?? '',
      author: m ? authorName(m) : '',
      homepage: m?.homepage ?? null,
      categories: m?.categories ?? [],
      enabled: row.enabled,
      status: st.status,
      statusText: st.text,
      icon: m?.icon ? `/api/v1/plugins/${encodeURIComponent(row.id)}/icon?v=${encodeURIComponent(row.version)}` : null,
      contributions: m ? describeContributions(m) : [],
      permissions: describePermissions(toPermissions(row.permissions), row.id),
      signature: signatureSummary(row.signature),
      source: sourceOf(row.source),
      teams: Array.isArray(row.teams) ? row.teams : [],
      autoUpdate: asAutoUpdate(row.autoUpdate),
      lastError: row.lastError,
      lastErrorAt: iso(row.lastErrorAt),
      installedAt: row.installedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      usage24h: { calls: u.calls, errors: u.errors, avgMs: u.calls ? Math.round((u.totalMs / u.calls) * 10) / 10 : 0 },
      needsConfig,
      compatible: m ? satisfies(VERSION, m.opsvorn) : false,
      opsvorn: m?.opsvorn ?? '*',
    };
  }

  /** Installed plugins (the ones the user may use, unless an admin asks). */
  async list(user: Pick<AuthUser, 'id' | 'role'> | null = null): Promise<PluginSummary[]> {
    await this.activity.flush().catch(() => undefined);
    const rows = await this.ctx.db.select().from(plugins).orderBy(asc(plugins.name));
    const allowed = await this.accessFilter(user);
    const visible = rows.filter((r) => !r.teams?.length || allowed(r.id) || !this.loaded.has(r.id));
    const usage = await this.usage24h(visible.map((r) => r.id));
    return visible.map((r) => this.toSummary(r, usage.get(r.id)));
  }

  async summary(id: string): Promise<PluginSummary> {
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    const usage = await this.usage24h([id]);
    return this.toSummary(row, usage.get(id));
  }

  async detail(id: string): Promise<PluginDetail> {
    await this.activity.flush().catch(() => undefined);
    const [row] = await this.ctx.db.select().from(plugins).where(eq(plugins.id, id));
    if (!row) throw notFound('Plugin');
    const parsed = parseManifest(row.manifest);
    if (!parsed.ok) throw badRequest(`The plugin's manifest is invalid: ${parsed.errors[0]}`);
    const m = parsed.manifest;
    const [usage24, versions, usageRows, usedBy, ownedPacks] = await Promise.all([
      this.usage24h([id]),
      this.ctx.db
        .select({
          version: pluginVersions.version,
          sha256: pluginVersions.sha256,
          size: pluginVersions.size,
          installedAt: pluginVersions.installedAt,
          signature: pluginVersions.signature,
          source: pluginVersions.source,
          manifest: pluginVersions.manifest,
        })
        .from(pluginVersions)
        .where(eq(pluginVersions.pluginId, id))
        .orderBy(desc(pluginVersions.installedAt)),
      this.ctx.db
        .select({
          contribution: pluginUsage.contribution,
          calls: sql<number>`coalesce(sum(${pluginUsage.calls}), 0)`,
          errors: sql<number>`coalesce(sum(${pluginUsage.errors}), 0)`,
          totalMs: sql<number>`coalesce(sum(${pluginUsage.totalMs}), 0)`,
        })
        .from(pluginUsage)
        .where(and(eq(pluginUsage.pluginId, id), gte(pluginUsage.hour, new Date(Date.now() - 24 * 3_600_000))))
        .groupBy(pluginUsage.contribution),
      this.usedBy(id),
      packsOwnedBy(this.ctx, id),
    ]);
    const summary = this.toSummary(row, usage24.get(id));
    const approved = toPermissions(row.permissions);
    const loaded = this.loaded.get(id);
    const bag = loaded && loaded.revision === row.revision ? loaded.bag : openSecrets(this.ctx, row.secrets);
    const values = maskSecrets(m.settings, withDefaults(m.settings, { ...(row.settings ?? {}), ...bag.settings }));
    const readmeFile = loaded?.files.get('README.md') ?? loaded?.files.get('readme.md');
    return {
      ...summary,
      manifest: m,
      readme: readmeFile ? readmeFile.toString('utf8').slice(0, 100_000) : null,
      settings: { values, fields: fieldsOf(m.settings) },
      secrets: secretDescriptions(m).map((s) => ({ ...s, set: Boolean(bag.secrets[s.name]) })),
      versions: versions.map((v) => {
        const vm = parseManifest(v.manifest);
        return {
          version: v.version,
          sha256: v.sha256,
          size: v.size,
          installedAt: v.installedAt.toISOString(),
          signature: v.signature,
          source: v.source,
          active: v.version === row.version,
          compatible: vm.ok ? satisfies(VERSION, vm.manifest.opsvorn) : false,
          requested: vm.ok ? permissionsOf(vm.manifest) : null,
          addedPermissions: vm.ok && v.version !== row.version ? addedPermissions(approved, permissionsOf(vm.manifest), id) : [],
        };
      }),
      usage: usageRows
        .map((u) => ({ contribution: u.contribution, calls: Number(u.calls), errors: Number(u.errors), avgMs: Number(u.calls) ? Math.round((Number(u.totalMs) / Number(u.calls)) * 10) / 10 : 0 }))
        .sort((a, b) => b.calls - a.calls),
      checks: m.contributes.checks.map((c) => ({ id: c.id, name: c.name, description: c.description, fields: fieldsOf(c.config), timeoutMs: c.timeoutMs })),
      notifiers: m.contributes.notifiers.map((n) => ({ id: n.id, name: n.name, description: n.description, type: notifierType(id, n.id) })),
      datasources: m.contributes.datasources.map((d) => ({ id: d.id, name: d.name, description: d.description, returns: d.returns, fields: fieldsOf(d.query) })),
      panels: m.contributes.panels.map((x) => ({
        id: x.id,
        title: x.title,
        description: x.description,
        height: x.height,
        placement: x.placement,
        url: row.enabled ? this.panelUrl(id, x.id) : null,
      })),
      actions: m.contributes.actions.map((a) => ({ id: a.id, type: `plugin.${id}.${a.id}`, name: a.name, description: a.description, dangerous: a.dangerous, output: a.output, fields: fieldsOf(a.input) })),
      packs: ownedPacks,
      usedBy,
      sandbox: loaded?.sandbox?.stats() ?? null,
      loadError: this.failed.get(id)?.error ?? null,
      approved,
    };
  }

  async logs(id: string, opts: { level?: PluginLogLevel; before?: number; limit?: number }): Promise<Array<{ id: number; level: string; message: string; attrs: Record<string, unknown> | null; instance: string; at: string }>> {
    await this.activity.flush().catch(() => undefined);
    const levels: Record<PluginLogLevel, string[]> = { debug: ['debug', 'info', 'warn', 'error'], info: ['info', 'warn', 'error'], warn: ['warn', 'error'], error: ['error'] };
    const where = [eq(pluginLogs.pluginId, id)];
    if (opts.level && opts.level !== 'debug') where.push(inArray(pluginLogs.level, levels[opts.level]));
    if (opts.before) where.push(lt(pluginLogs.id, opts.before));
    const rows = await this.ctx.db
      .select()
      .from(pluginLogs)
      .where(and(...where))
      .orderBy(desc(pluginLogs.id))
      .limit(Math.max(1, Math.min(opts.limit ?? 100, 500)));
    return rows.map((r) => ({ id: r.id, level: r.level, message: r.message, attrs: r.attrs ?? null, instance: r.instance, at: r.createdAt.toISOString() }));
  }

  async usage(id: string, hours: number): Promise<{ hours: number; series: Array<{ hour: string; calls: number; errors: number; avgMs: number }>; byContribution: Array<{ contribution: string; calls: number; errors: number; avgMs: number }> }> {
    await this.activity.flush().catch(() => undefined);
    const h = Math.max(1, Math.min(Math.floor(hours), 24 * 30));
    const since = new Date(Math.floor((Date.now() - h * 3_600_000) / 3_600_000) * 3_600_000);
    const rows = await this.ctx.db
      .select()
      .from(pluginUsage)
      .where(and(eq(pluginUsage.pluginId, id), gte(pluginUsage.hour, since)));
    const byHour = new Map<number, { calls: number; errors: number; totalMs: number }>();
    const byContribution = new Map<string, { calls: number; errors: number; totalMs: number }>();
    for (const r of rows) {
      const add = (map: Map<string | number, { calls: number; errors: number; totalMs: number }>, key: string | number) => {
        const cur = map.get(key) ?? { calls: 0, errors: 0, totalMs: 0 };
        cur.calls += r.calls;
        cur.errors += r.errors;
        cur.totalMs += r.totalMs;
        map.set(key, cur);
      };
      add(byContribution as Map<string | number, { calls: number; errors: number; totalMs: number }>, r.contribution);
      if (!r.contribution.startsWith('host:')) add(byHour as Map<string | number, { calls: number; errors: number; totalMs: number }>, r.hour.getTime());
    }
    const avg = (u: { calls: number; totalMs: number }) => (u.calls ? Math.round((u.totalMs / u.calls) * 10) / 10 : 0);
    const series: Array<{ hour: string; calls: number; errors: number; avgMs: number }> = [];
    for (let t = since.getTime(); t <= Date.now(); t += 3_600_000) {
      const u = byHour.get(t) ?? { calls: 0, errors: 0, totalMs: 0 };
      series.push({ hour: new Date(t).toISOString(), calls: u.calls, errors: u.errors, avgMs: avg(u) });
    }
    return {
      hours: h,
      series,
      byContribution: [...byContribution].map(([contribution, u]) => ({ contribution, calls: u.calls, errors: u.errors, avgMs: avg(u) })).sort((a, b) => b.calls - a.calls),
    };
  }

  /** Versions of installed plugins, for the marketplace. */
  installedVersions(): Map<string, { version: string; enabled: boolean }> {
    return new Map([...this.loaded.values()].map((p) => [p.id, { version: p.version, enabled: p.enabled }]));
  }

  /** Every check, notifier, data source, panel and action the user may use, for pickers. */
  async contributions(user: Pick<AuthUser, 'id' | 'role'> | null): Promise<{
    checks: Array<HubCheck & { fields: FieldInfo[] }>;
    notifiers: Array<HubNotifier>;
    datasources: Array<{ key: string; pluginId: string; pluginName: string; datasourceId: string; name: string; description: string; returns: string; fields: FieldInfo[] }>;
    panels: Array<HubPanel & { url: string | null; settings: Record<string, unknown> }>;
    actions: HubAction[];
  }> {
    const allowed = await this.accessFilter(user);
    const mine = this.enabledPlugins().filter((p) => allowed(p.id));
    const ids = new Set(mine.map((p) => p.id));
    return {
      checks: this.checks()
        .filter((c) => ids.has(c.pluginId))
        .map((c) => ({ ...c, fields: fieldsOf(c.config) })),
      notifiers: this.notifiers().filter((n) => ids.has(n.pluginId)),
      datasources: mine.flatMap((p) =>
        p.manifest.contributes.datasources.map((d) => ({
          key: `${p.id}/${d.id}`,
          pluginId: p.id,
          pluginName: p.name,
          datasourceId: d.id,
          name: d.name,
          description: d.description,
          returns: d.returns,
          fields: fieldsOf(d.query),
        })),
      ),
      panels: this.panels()
        .filter((x) => ids.has(x.pluginId))
        .map((x) => ({ ...x, url: this.panelUrl(x.pluginId, x.panelId), settings: this.panelSettings(x.pluginId) })),
      actions: this.actions().filter((a) => ids.has(a.pluginId)),
    };
  }

  /** Installed plugins with an auto-update channel and their registry source. */
  async autoUpdateCandidates(): Promise<Array<{ id: string; version: string; mode: AutoUpdate; source: PluginSource; permissions: Permissions }>> {
    const rows = await this.ctx.db
      .select({ id: plugins.id, version: plugins.version, autoUpdate: plugins.autoUpdate, source: plugins.source, permissions: plugins.permissions })
      .from(plugins);
    return rows
      .map((r) => ({ id: r.id, version: r.version, mode: asAutoUpdate(r.autoUpdate), source: sourceOf(r.source), permissions: toPermissions(r.permissions) }))
      .filter((r) => r.mode !== 'off' && r.source.kind === 'registry' && r.source.registry);
  }
}

