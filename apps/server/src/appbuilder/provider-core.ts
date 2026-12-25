// What an app query provider is on the server: its public metadata (shared/appbuilder.ts), an
// optional zod input schema, the access it needs and the function that runs it. Built-in providers
// live in providers-*.ts; plugins call registerActionProvider / registerQueryProvider.
import type { z } from 'zod';
import { hasRole, userCan, type AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import { HttpError } from '../lib/util';
import { recordAudit } from '../platform/audit';
import type { ProviderField, ProviderInfo, ProviderKind } from '../shared/appbuilder';
import { stringify } from '../shared/appbuilder-expr';
import type { Role } from '../shared/types';
import type { ResolvedConnection } from '../workflows/connections';

/** A failure the app user should see (bad input, missing object, refused by the target). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly output?: unknown,
  ) {
    super(message);
  }
}

/** The member whose authority runs a query: the user, or the approver of an approved action. */
export interface ProviderActor {
  id: string;
  name: string;
  email: string;
  role: Role;
  teamIds: readonly string[];
  auth: AuthUser;
}

export interface ProviderCall {
  ctx: Ctx;
  user: ProviderActor;
  /** Who asked for an approved action (the actor is then the approver). */
  requester: { id: string | null; name: string } | null;
  /** Validated inputs (fields coerced to their types). */
  inputs: Record<string, unknown>;
  connection: ResolvedConnection | null;
  signal: AbortSignal;
  timeoutMs: number;
  app: { id: string; name: string; version: number };
  query: { id: string };
  /** The alert or incident the app was opened from. */
  context: { alertId: number | null; incidentId: string | null };
  /** The alert, incident, service and params the app was opened with (`context` in expressions). */
  contextValue?: unknown;
  /** Console lines returned with the result (the JavaScript provider adds what its code printed). */
  logs?: string[];
  /** Channel written to alert and incident timelines: `app "Checkout console"`. */
  via: string;
  approvalId: string | null;
  /** Client of the request that ran the query (null for approvals decided later and background runs). */
  request: { ip: string | null; userAgent: string | null } | null;
}

export interface ServerProvider extends ProviderInfo {
  /** Extra validation after the fields are coerced (plugins can declare their whole shape here). */
  inputSchema?: z.ZodType;
  /** Access when a kindFromField provider acts (http.request with POST…); defaults to `permission`/responder. */
  actionPermission?: string;
  actionMinRole?: Role;
  run(call: ProviderCall): Promise<unknown>;
}

/** Registration shape for plugins: only id, label and run are required. */
export type ProviderRegistration = Omit<ServerProvider, 'kind' | 'fields' | 'description' | 'category'> &
  Partial<Pick<ServerProvider, 'fields' | 'description' | 'category'>>;

// ------------------------------------------------------------------ access

/** Permission and built-in role a provider needs for one kind of use. */
export function providerAccess(p: ServerProvider, kind: ProviderKind): { permission: string; minRole: Role } {
  if (kind === 'action') return { permission: p.actionPermission ?? p.permission ?? 'apps.run', minRole: p.actionMinRole ?? p.minRole ?? 'responder' };
  return { permission: p.permission ?? 'apps.run', minRole: p.minRole ?? 'viewer' };
}

/**
 * Why `user` may not run the provider (null when allowed). Custom roles and scoped API keys need
 * the permission; built-in roles need the role the matching API route asks for. Team API keys can
 * only change what their team owns, so they never run app actions.
 */
export function providerDenial(user: AuthUser, p: ServerProvider, kind: ProviderKind): string | null {
  if (kind === 'action' && user.teamId) return 'Team API keys cannot run app actions';
  const { permission, minRole } = providerAccess(p, kind);
  if (user.restricted) return userCan(user, permission) ? null : `You need the ${permission} permission to run ${p.label}`;
  return hasRole(user, minRole) ? null : `${p.label} needs the ${minRole} role or higher`;
}

// ------------------------------------------------------------------ input coercion

const TEXT_MAX = 100_000;
const LIST_MAX = 1000;
const KV_MAX = 200;

const isEmpty = (v: unknown) => v === undefined || v === null || v === '';

function asText(v: unknown, f: ProviderField): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new ProviderError(`${f.label} must be text`);
}

function asNumber(v: unknown, f: ProviderField): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n)) throw new ProviderError(`${f.label} must be a number (got ${stringify(v).slice(0, 40)})`);
  return n;
}

function asBool(v: unknown, f: ProviderField): boolean {
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  throw new ProviderError(`${f.label} must be true or false`);
}

function asList(v: unknown, f: ProviderField): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : [v];
  if (raw.length > LIST_MAX) throw new ProviderError(`${f.label} has more than ${LIST_MAX} entries`);
  return raw
    .map((x) => {
      if (x && typeof x === 'object') {
        // Rows picked in a table: use their id.
        const id = (x as { id?: unknown }).id;
        if (typeof id === 'string' || typeof id === 'number') return String(id);
        throw new ProviderError(`${f.label} must be a list of values`);
      }
      return x === undefined || x === null ? '' : String(x).trim();
    })
    .filter(Boolean);
}

function asKeyValue(v: unknown, f: ProviderField): Record<string, string> {
  let obj: unknown = v;
  if (typeof v === 'string') {
    try {
      obj = JSON.parse(v);
    } catch {
      throw new ProviderError(`${f.label} must be key/value pairs`);
    }
  }
  const out: Record<string, string> = {};
  const put = (k: unknown, x: unknown) => {
    const key = String(k ?? '').trim();
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    out[key] = x === undefined || x === null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x);
  };
  if (Array.isArray(obj)) for (const e of obj) e && typeof e === 'object' ? put((e as { key?: unknown }).key, (e as { value?: unknown }).value) : undefined;
  else if (obj && typeof obj === 'object') for (const [k, x] of Object.entries(obj)) put(k, x);
  else throw new ProviderError(`${f.label} must be key/value pairs`);
  if (Object.keys(out).length > KV_MAX) throw new ProviderError(`${f.label} has more than ${KV_MAX} entries`);
  return out;
}

function asJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (/^[[{"]/.test(t) || t === 'true' || t === 'false' || t === 'null' || /^-?\d[\d.eE+-]*$/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return v;
    }
  }
  return v;
}

function coerceField(v: unknown, f: ProviderField): unknown {
  switch (f.type) {
    case 'number':
      return asNumber(v, f);
    case 'boolean':
      return asBool(v, f);
    case 'list':
      return asList(v, f);
    case 'keyvalue':
      return asKeyValue(v, f);
    case 'json':
      return asJson(v);
    case 'select': {
      const s = asText(v, f).trim();
      const match = f.options?.find((o) => o.value === s) ?? f.options?.find((o) => o.value.toLowerCase() === s.toLowerCase());
      if (!match) throw new ProviderError(`${f.label} must be one of ${(f.options ?? []).map((o) => o.value || '(none)').join(', ')}`);
      return match.value;
    }
    default: {
      const s = asText(v, f);
      if (s.length > TEXT_MAX) throw new ProviderError(`${f.label} is too long`);
      return s;
    }
  }
}

/**
 * Inputs a provider runs with: declared fields only, defaults applied, values coerced to the
 * field types and checked against the provider's zod schema. Throws ProviderError.
 */
export function validateInputs(p: ServerProvider, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of p.fields) {
    let v = Object.prototype.hasOwnProperty.call(raw, f.key) ? raw[f.key] : undefined;
    if (isEmpty(v) && f.default !== undefined) v = structuredClone(f.default);
    if (isEmpty(v) || (Array.isArray(v) && !v.length && f.required)) {
      if (f.required) throw new ProviderError(`${f.label} is required`);
      continue;
    }
    const value = coerceField(v, f);
    if (f.required && (value === '' || (Array.isArray(value) && !value.length))) throw new ProviderError(`${f.label} is required`);
    out[f.key] = value;
  }
  if (p.inputSchema) {
    const res = p.inputSchema.safeParse(out);
    if (!res.success) {
      const issue = res.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
      throw new ProviderError(`Invalid input: ${where}${issue?.message ?? 'invalid'}`);
    }
    if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) return res.data as Record<string, unknown>;
  }
  return out;
}

/** Field keys a provider marks secret (redacted with the usual secret-looking keys). */
export const secretFields = (p: ServerProvider | undefined): Set<string> => new Set((p?.fields ?? []).filter((f) => f.secret).map((f) => f.key));

// ------------------------------------------------------------------ helpers for providers

export const text = (inputs: Record<string, unknown>, key: string): string => (typeof inputs[key] === 'string' ? (inputs[key] as string).trim() : '');
export const numberOr = (inputs: Record<string, unknown>, key: string, def: number): number => (typeof inputs[key] === 'number' ? (inputs[key] as number) : def);
export const listOf = (inputs: Record<string, unknown>, key: string): string[] => (Array.isArray(inputs[key]) ? (inputs[key] as string[]) : []);
export const flag = (inputs: Record<string, unknown>, key: string): boolean => inputs[key] === true;
export const clamp = (n: number, min: number, max: number) => Math.min(Math.max(Math.round(n), min), max);

/** Errors of Opsvorn's own functions: 4xx become messages for the app user. */
export function userError(err: unknown): unknown {
  if (err instanceof HttpError && err.statusCode < 500) return new ProviderError(err.message);
  return err;
}

export async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw userError(err);
  }
}

/**
 * The audit entry the matching API route writes (`pause` on `monitor`…), as the acting member, with
 * the app (and the approval) in its meta so the audit explorer shows where the change came from.
 */
export async function auditAs(call: ProviderCall, action: string, entityType: string, entityId: string | number | null, meta: Record<string, unknown> = {}): Promise<void> {
  await recordAudit(call.ctx.db, {
    userId: call.user.id,
    action,
    entityType,
    entityId,
    meta: {
      ...meta,
      app: { id: call.app.id, name: call.app.name, version: call.app.version, query: call.query.id },
      ...(call.approvalId ? { approvalId: call.approvalId, requestedBy: call.requester?.name ?? null } : {}),
    },
    ip: call.request?.ip ?? null,
    userAgent: call.request?.userAgent ?? null,
    via: 'app',
  });
}

/** Alert number from 42, "42" or "#42". */
export function alertRef(v: unknown, fallback: number | null): number {
  const s = (typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '').trim().replace(/^#/, '');
  if (!s) {
    if (fallback) return fallback;
    throw new ProviderError('Choose an alert (the app was not opened from one)');
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new ProviderError(`"${s}" is not an alert number`);
  return n;
}

const RANGE_RE = /^(\d{1,4})\s*(m|h|d|w)$/i;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** Time range from "1h"/"7d", or from ISO `from`/`to` inputs (a dateRange component value works too). */
export function timeRange(inputs: Record<string, unknown>, defRange: string, maxMs: number): { from: number; to: number } {
  const now = Date.now();
  const rawRange = inputs.range;
  if (rawRange && typeof rawRange === 'object' && !Array.isArray(rawRange)) {
    // A Time range component: its relative range stays current on refreshes, absolute ones are fixed.
    const r = rawRange as { from?: unknown; to?: unknown; range?: unknown };
    if (typeof r.range === 'string' && RANGE_RE.test(r.range.trim())) return timeRange({ range: r.range }, defRange, maxMs);
    return timeRange({ from: r.from, to: r.to }, defRange, maxMs);
  }
  if (rawRange !== undefined && rawRange !== null && rawRange !== '' && typeof rawRange !== 'string') {
    throw new ProviderError(`"${String(rawRange).slice(0, 40)}" is not a time range (use 15m, 1h, 24h or 7d)`);
  }
  const fromIso = typeof inputs.from === 'string' && inputs.from ? Date.parse(inputs.from) : NaN;
  const toIso = typeof inputs.to === 'string' && inputs.to ? Date.parse(inputs.to) : NaN;
  if (Number.isFinite(fromIso)) {
    const to = Number.isFinite(toIso) ? Math.min(toIso, now) : now;
    if (!(to > fromIso)) throw new ProviderError('The time range ends before it starts');
    return { from: Math.max(fromIso, to - maxMs), to };
  }
  const m = RANGE_RE.exec(typeof rawRange === 'string' && rawRange.trim() ? rawRange.trim() : defRange);
  if (!m) throw new ProviderError(`"${String(rawRange)}" is not a time range (use 15m, 1h, 24h or 7d)`);
  const span = Math.min(Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!, maxMs);
  if (span <= 0) throw new ProviderError('The time range is empty');
  return { from: now - span, to: now };
}

/** Plain field builders, so provider declarations stay short. */
export const F = {
  text: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'template', ...extra }),
  number: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'number', ...extra }),
  bool: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'boolean', ...extra }),
  list: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'list', ...extra }),
  json: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'json', ...extra }),
  kv: (key: string, label: string, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label, type: 'keyvalue', ...extra }),
  select: (key: string, label: string, values: string[], extra: Partial<ProviderField> = {}): ProviderField => ({
    key,
    label,
    type: 'select',
    options: values.map((v) => ({ value: v, label: v || 'Any' })),
    ...extra,
  }),
};
