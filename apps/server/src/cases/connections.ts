import crypto from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { caseConnections } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, notFound } from '../lib/util';
import {
  AUTO_SEVERITIES,
  CONNECTION_FIELDS,
  CONNECTION_KINDS,
  type CaseConnection,
  type ConnectionField,
  type ConnectionKind,
} from '../shared/cases';
import { openValue, sealValue } from '../telemetry/intake/secrets';

export type ConnectionRow = typeof caseConnections.$inferSelect;

/** A connection ready to use: config with defaults applied and secrets decrypted. */
export interface OpenConnection {
  row: ConnectionRow;
  kind: ConnectionKind;
  config: Record<string, any>;
  secrets: Record<string, string>;
}

export const newHookToken = () => crypto.randomBytes(18).toString('base64url');

const fieldsOf = (kind: ConnectionKind) => CONNECTION_FIELDS[kind];

function withDefaults(kind: ConnectionKind, config: Record<string, unknown>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const f of fieldsOf(kind)) {
    if (f.secret) continue;
    const v = config[f.key];
    out[f.key] = v === undefined || v === null || v === '' ? (f.default ?? (f.type === 'boolean' ? false : '')) : v;
  }
  return out;
}

export function openSecrets(ctx: Ctx, row: ConnectionRow): Record<string, string> {
  if (!row.secrets) return {};
  try {
    return JSON.parse(openValue(ctx.secret, row.secrets)) as Record<string, string>;
  } catch (err) {
    throw badRequest(`The saved credentials of "${row.name}" could not be decrypted (${errorMessage(err)}); enter them again`);
  }
}

export function openConnection(ctx: Ctx, row: ConnectionRow): OpenConnection {
  const kind = row.kind as ConnectionKind;
  return { row, kind, config: withDefaults(kind, row.config ?? {}), secrets: openSecrets(ctx, row) };
}

function checkField(f: ConnectionField, v: unknown): unknown {
  if (v === undefined || v === null) return undefined;
  switch (f.type) {
    case 'boolean':
      return v === true || v === 'true';
    case 'severity':
      if (!AUTO_SEVERITIES.includes(v as never)) throw badRequest(`${f.label}: unknown severity "${String(v)}"`);
      return v;
    case 'select':
      if (!f.options?.some((o) => o.value === v)) throw badRequest(`${f.label}: unknown option "${String(v)}"`);
      return v;
    case 'url': {
      const s = String(v).trim();
      if (!s) return '';
      let u: URL;
      try {
        u = new URL(s);
      } catch {
        throw badRequest(`${f.label}: not a valid URL`);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw badRequest(`${f.label}: use an http(s) URL`);
      return s.replace(/\/+$/, '');
    }
    default:
      return String(v).trim().slice(0, 2000);
  }
}

export interface ConnectionInput {
  kind?: ConnectionKind;
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** Strings replace a secret, null removes it, omitted keeps it. */
  secrets?: Record<string, string | null>;
}

function mergeConfig(kind: ConnectionKind, prev: Record<string, unknown>, input: Record<string, unknown> | undefined) {
  const out: Record<string, unknown> = {};
  for (const f of fieldsOf(kind)) {
    if (f.secret) continue;
    const v = input && f.key in input ? checkField(f, input[f.key]) : prev[f.key];
    if (v !== undefined && v !== '') out[f.key] = v;
  }
  return out;
}

function mergeSecrets(kind: ConnectionKind, prev: Record<string, string>, input: Record<string, string | null> | undefined) {
  const out: Record<string, string> = { ...prev };
  for (const f of fieldsOf(kind)) {
    if (!f.secret || !input || !(f.key in input)) continue;
    const v = input[f.key];
    if (v === null || v === '') delete out[f.key];
    else if (typeof v === 'string') out[f.key] = f.type === 'url' || f.key === 'webhookUrl' ? String(checkField({ ...f, type: 'url' }, v)) : v.trim();
  }
  for (const k of Object.keys(out)) if (!fieldsOf(kind).some((f) => f.secret && f.key === k)) delete out[k];
  return out;
}

function missingRequired(kind: ConnectionKind, config: Record<string, unknown>, secrets: Record<string, string>): string | null {
  for (const f of fieldsOf(kind)) {
    if (!f.required) continue;
    const v = f.secret ? secrets[f.key] : config[f.key];
    if (v === undefined || v === null || v === '') return f.label;
  }
  return null;
}

const sealSecrets = (ctx: Ctx, secrets: Record<string, string>) => (Object.keys(secrets).length ? sealValue(ctx.secret, JSON.stringify(secrets)) : null);

export async function createConnection(ctx: Ctx, input: ConnectionInput): Promise<ConnectionRow> {
  const kind = input.kind;
  if (!kind || !CONNECTION_KINDS.includes(kind)) throw badRequest('Unknown connection kind');
  const name = input.name?.trim();
  if (!name) throw badRequest('Name is required');
  const config = mergeConfig(kind, {}, input.config);
  const secrets = mergeSecrets(kind, {}, input.secrets);
  const missing = missingRequired(kind, config, secrets);
  if (missing) throw badRequest(`${missing} is required`);
  const [row] = await ctx.db
    .insert(caseConnections)
    .values({ kind, name, enabled: input.enabled ?? true, config, secrets: sealSecrets(ctx, secrets), hookToken: newHookToken() })
    .returning();
  return row!;
}

/** Config fields that change which account or workspace a connection signs in to. */
const IDENTITY_FIELDS = ['baseUrl', 'email', 'instanceUrl', 'username', 'apiUrl'];

export async function updateConnection(ctx: Ctx, row: ConnectionRow, input: ConnectionInput): Promise<ConnectionRow> {
  const kind = row.kind as ConnectionKind;
  const config = mergeConfig(kind, row.config ?? {}, input.config);
  const secrets = mergeSecrets(kind, openSecrets(ctx, row), input.secrets);
  const missing = missingRequired(kind, config, secrets);
  if (missing) throw badRequest(`${missing} is required`);
  const secretsChanged = Boolean(input.secrets && Object.keys(input.secrets).length);
  // Who we are signed in as (Jira account, Slack bot) is only known again after the next test or call.
  const prev = (row.config ?? {}) as Record<string, unknown>;
  const accountChanged = secretsChanged || IDENTITY_FIELDS.some((k) => config[k] !== prev[k]);
  const credentialsChanged = accountChanged || ['authType', 'urlTemplate'].some((k) => config[k] !== prev[k]);
  const [next] = await ctx.db
    .update(caseConnections)
    .set({
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      config,
      secrets: sealSecrets(ctx, secrets),
      ...(credentialsChanged ? { status: 'untested', lastError: null } : {}),
      ...(accountChanged ? { identity: {} } : {}),
      updatedAt: new Date(),
    })
    .where(eq(caseConnections.id, row.id))
    .returning();
  return next!;
}

export async function getConnection(ctx: Ctx, id: string): Promise<ConnectionRow> {
  const [row] = await ctx.db.select().from(caseConnections).where(eq(caseConnections.id, id));
  if (!row) throw notFound('Connection');
  return row;
}

export async function connectionsOfKind(ctx: Ctx, kind: ConnectionKind, enabledOnly = true): Promise<ConnectionRow[]> {
  return ctx.db
    .select()
    .from(caseConnections)
    .where(enabledOnly ? and(eq(caseConnections.kind, kind), eq(caseConnections.enabled, true)) : eq(caseConnections.kind, kind))
    .orderBy(asc(caseConnections.createdAt));
}

export async function listConnections(ctx: Ctx): Promise<ConnectionRow[]> {
  return ctx.db.select().from(caseConnections).orderBy(asc(caseConnections.kind), asc(caseConnections.name));
}

/** Records the outcome of a test or of a real call, so the settings page shows broken connections. */
export async function markConnection(ctx: Ctx, id: string, error: string | null, identity?: Record<string, unknown>): Promise<void> {
  await ctx.db
    .update(caseConnections)
    .set({ status: error ? 'error' : 'ok', lastError: error?.slice(0, 500) ?? null, checkedAt: new Date(), ...(identity ? { identity } : {}) })
    .where(eq(caseConnections.id, id));
}

export function hookUrls(ctx: Ctx, row: Pick<ConnectionRow, 'kind' | 'hookToken'>): Array<{ label: string; url: string }> {
  const base = ctx.config.baseUrl.replace(/\/$/, '');
  switch (row.kind) {
    case 'jira':
      return [{ label: 'Jira webhook URL', url: `${base}/cases/hooks/jira/${row.hookToken}` }];
    case 'servicenow':
      return [{ label: 'Business rule endpoint', url: `${base}/cases/hooks/servicenow/${row.hookToken}` }];
    case 'slack':
      return [
        { label: 'Slash command request URL', url: `${base}/integrations/slack/commands` },
        { label: 'Event subscriptions request URL', url: `${base}/integrations/slack/events` },
      ];
    default:
      return [];
  }
}

export function connectionView(ctx: Ctx, row: ConnectionRow): CaseConnection {
  let secretsSet: string[] = [];
  try {
    secretsSet = Object.keys(openSecrets(ctx, row));
  } catch {
    secretsSet = [];
  }
  return {
    id: row.id,
    kind: row.kind as ConnectionKind,
    name: row.name,
    enabled: row.enabled,
    config: withDefaults(row.kind as ConnectionKind, row.config ?? {}),
    secretsSet,
    status: row.status as CaseConnection['status'],
    lastError: row.lastError,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    identity: row.identity ?? {},
    hookUrls: hookUrls(ctx, row),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function rotateHookToken(ctx: Ctx, row: ConnectionRow): Promise<ConnectionRow> {
  const [next] = await ctx.db.update(caseConnections).set({ hookToken: newHookToken(), updatedAt: new Date() }).where(eq(caseConnections.id, row.id)).returning();
  return next!;
}

export async function connectionByHook(ctx: Ctx, kind: ConnectionKind, token: string): Promise<ConnectionRow | null> {
  if (!token || token.length > 100) return null;
  const [row] = await ctx.db
    .select()
    .from(caseConnections)
    .where(and(eq(caseConnections.kind, kind), eq(caseConnections.hookToken, token)));
  return row && row.enabled ? row : null;
}

/** Constant-time comparison of two strings. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
