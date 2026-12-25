// Registries for what app queries can call: providers (built-in ones from providers-*.ts, plugin
// ones from registerActionProvider / registerQueryProvider) and connection providers (stored
// credentials; the default one is the workflow connections store).
import { asc } from 'drizzle-orm';
import { workflowConnections } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { AppConnectionInfo, ProviderInfo } from '../shared/appbuilder';
import { ConnectionError, loadConnection, type ResolvedConnection } from '../workflows/connections';
import { ProviderError, type ProviderRegistration, type ServerProvider } from './provider-core';
import { NET_PROVIDERS } from './providers-net';
import { TELEMETRY_PROVIDERS } from './providers-telemetry';
import { OPSVORN_PROVIDERS } from './providers-opsvorn';

const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/i;

const providers = new Map<string, ServerProvider>();
const builtin = new Set<string>();
let infoCache: { list: ProviderInfo[]; map: Map<string, ProviderInfo> } | null = null;

function add(p: ServerProvider, isBuiltin: boolean): ServerProvider {
  if (!PROVIDER_ID_RE.test(p.id)) throw new Error(`Provider id "${p.id}" must be dotted, like "acme.restart"`);
  if (providers.has(p.id)) throw new Error(`Provider "${p.id}" is already registered`);
  if (typeof p.run !== 'function') throw new Error(`Provider "${p.id}" has no run function`);
  const keys = new Set<string>();
  for (const f of p.fields) {
    if (keys.has(f.key)) throw new Error(`Provider "${p.id}" declares field "${f.key}" twice`);
    keys.add(f.key);
  }
  providers.set(p.id, p);
  if (isBuiltin) builtin.add(p.id);
  infoCache = null;
  return p;
}

for (const p of [...OPSVORN_PROVIDERS, ...TELEMETRY_PROVIDERS, ...NET_PROVIDERS]) add(p, true);

function fromRegistration(reg: ProviderRegistration, kind: ServerProvider['kind']): ServerProvider {
  return {
    ...reg,
    kind,
    description: reg.description ?? '',
    category: reg.category ?? 'Plugins',
    fields: reg.fields ?? [],
  };
}

/**
 * Adds an action (something that changes state) apps can call. Plugins and feature areas use this;
 * the runner applies confirmation, approval, permissions, timeouts and audit around `run`.
 */
export function registerActionProvider(reg: ProviderRegistration): ServerProvider {
  return add(fromRegistration(reg, 'action'), false);
}

/** Adds a read-only data source apps can query (runs on load, on input change or on an interval). */
export function registerQueryProvider(reg: ProviderRegistration): ServerProvider {
  return add(fromRegistration(reg, 'query'), false);
}

/** Removes a registered plugin provider (built-ins stay). */
export function unregisterProvider(id: string): boolean {
  if (builtin.has(id) || !providers.delete(id)) return false;
  infoCache = null;
  return true;
}

export const getProvider = (id: string): ServerProvider | undefined => providers.get(id);

function publicInfo(p: ServerProvider): ProviderInfo {
  const info: ProviderInfo = { id: p.id, label: p.label, description: p.description, category: p.category, kind: p.kind, fields: p.fields };
  if (p.connectionKinds) info.connectionKinds = p.connectionKinds;
  if (p.permission) info.permission = p.permission;
  if (p.minRole) info.minRole = p.minRole;
  if (p.kindFromField) info.kindFromField = p.kindFromField;
  return info;
}

function infos() {
  if (!infoCache) {
    const list = [...providers.values()].map(publicInfo);
    infoCache = { list, map: new Map(list.map((p) => [p.id, p])) };
  }
  return infoCache;
}

/** Public descriptions (no run functions or schemas) for the editor and the linter. */
export const providerList = (): ProviderInfo[] => infos().list;
export const providerMap = (): ReadonlyMap<string, ProviderInfo> => infos().map;

// ------------------------------------------------------------------ connections

export interface ConnectionProvider {
  /** Registry id, shown as the connection source. */
  id: string;
  label: string;
  /** Connection kinds it can hold (http, kubernetes…). */
  kinds: string[];
  list(ctx: Ctx): Promise<Array<Omit<AppConnectionInfo, 'source'>>>;
  /** The connection with its secrets, or null when this registry does not have it. */
  load(ctx: Ctx, id: string): Promise<ResolvedConnection | null>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const workflowConnectionProvider: ConnectionProvider = {
  id: 'workflows',
  label: 'Workflow connections',
  kinds: ['http', 'github', 'kubernetes', 'aws', 'slack'],
  async list(ctx) {
    const rows = await ctx.db
      .select({ id: workflowConnections.id, name: workflowConnections.name, kind: workflowConnections.kind, description: workflowConnections.description })
      .from(workflowConnections)
      .orderBy(asc(workflowConnections.name));
    return rows;
  },
  async load(ctx, id) {
    if (!UUID_RE.test(id)) return null;
    try {
      return await loadConnection(ctx, id);
    } catch (err) {
      if (err instanceof ConnectionError && /no longer exists/.test(err.message)) return null;
      throw err;
    }
  },
};

const connectionProviders: ConnectionProvider[] = [workflowConnectionProvider];

/** Adds a credential store (a secrets manager integration, a plugin…) next to workflow connections. */
export function registerConnectionProvider(p: ConnectionProvider): void {
  if (connectionProviders.some((c) => c.id === p.id)) throw new Error(`Connection provider "${p.id}" is already registered`);
  connectionProviders.push(p);
}

export function unregisterConnectionProvider(id: string): boolean {
  const i = connectionProviders.findIndex((c) => c.id === id);
  if (i <= 0) return false;
  connectionProviders.splice(i, 1);
  return true;
}

/** Every connection apps can use, optionally of some kinds. */
export async function listConnections(ctx: Ctx, kinds?: string[]): Promise<AppConnectionInfo[]> {
  const out: AppConnectionInfo[] = [];
  for (const cp of connectionProviders) {
    if (kinds?.length && !cp.kinds.some((k) => kinds.includes(k))) continue;
    try {
      for (const c of await cp.list(ctx)) if (!kinds?.length || kinds.includes(c.kind)) out.push({ ...c, source: cp.id });
    } catch {
      // A broken plugin store must not hide the others.
    }
  }
  return out;
}

/** Loads a connection with its secrets; `kinds` checks that it fits the provider. */
export async function resolveConnection(ctx: Ctx, id: string, kinds?: string[]): Promise<ResolvedConnection> {
  for (const cp of connectionProviders) {
    const conn = await cp.load(ctx, id);
    if (!conn) continue;
    if (kinds?.length && !kinds.includes(conn.kind)) throw new ProviderError(`"${conn.name}" is a ${conn.kind} connection; this query needs ${kinds.join(' or ')}`);
    return conn;
  }
  throw new ProviderError('The connection no longer exists');
}
