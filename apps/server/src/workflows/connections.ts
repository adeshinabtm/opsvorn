// Workflow connections: credentials for HTTP, GitHub, Kubernetes, AWS and Slack steps. Settings
// are plain JSON; secret fields are sealed together with sealValue (AES-256-GCM, key derived from
// the instance secret) and never leave the server.
import { eq } from 'drizzle-orm';
import { workflowConnections, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { allSteps, CONNECTION_INFO, fieldVisible, type ConnectionKind, type ConnectionSummary, type WorkflowDefinition } from '../shared/workflows';
import { openValue, sealValue } from '../telemetry/intake/secrets';

export type ConnectionRow = typeof workflowConnections.$inferSelect;

export interface ResolvedConnection {
  id: string;
  name: string;
  kind: ConnectionKind;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
}

export class ConnectionError extends Error {}

const SEALED = 'enc:v1:';

export function sealSecrets(secret: string, values: Record<string, string>): string | null {
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'string' && v !== ''));
  if (!Object.keys(clean).length) return null;
  return sealValue(secret, JSON.stringify(clean));
}

export function openSecrets(secret: string, stored: string | null | undefined): Record<string, string> {
  if (!stored) return {};
  if (!stored.startsWith(SEALED)) throw new ConnectionError('The connection secrets are in an unknown format; enter them again');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(openValue(secret, stored)) as Record<string, unknown>;
  } catch {
    throw new ConnectionError('The connection secrets could not be decrypted (the instance secret changed); edit the connection and enter them again');
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/** Known, typed settings of a kind with defaults applied; unknown keys are dropped. */
export function normalizeConfig(kind: ConnectionKind, input: Record<string, unknown>): Record<string, unknown> {
  const info = CONNECTION_INFO[kind];
  const out: Record<string, unknown> = {};
  for (const f of info.fields) {
    let v = input[f.key];
    if (v === undefined || v === null || v === '') v = f.default;
    if (v === undefined || v === null) continue;
    if (f.type === 'boolean') out[f.key] = v === true || v === 'true';
    else {
      const s = String(v).trim();
      if (f.type === 'select' && f.options && !f.options.some((o) => o.value === s)) continue;
      if (s) out[f.key] = f.type === 'text' ? String(v).slice(0, 20_000) : s.slice(0, 2000);
    }
  }
  return out;
}

/**
 * Secret values to store: a string replaces the saved value, null clears it, and a missing key
 * keeps it (the web form leaves untouched secrets out).
 */
export function mergeSecrets(kind: ConnectionKind, input: Record<string, string | null> | undefined, previous: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of CONNECTION_INFO[kind].secrets) {
    const v = input?.[f.key];
    if (v === null) continue;
    if (typeof v === 'string' && v.trim() !== '') out[f.key] = v.trim();
    else if (previous[f.key]) out[f.key] = previous[f.key]!;
  }
  return out;
}

/** Required settings and secrets that are missing (only fields that apply to the chosen options). */
export function missingFields(kind: ConnectionKind, config: Record<string, unknown>, secrets: Record<string, string>): string[] {
  const info = CONNECTION_INFO[kind];
  const missing: string[] = [];
  for (const f of info.fields) if (f.required && fieldVisible(f, config, info.fields) && (config[f.key] === undefined || config[f.key] === '')) missing.push(f.label);
  for (const f of info.secrets) if (f.required && fieldVisible(f, config, info.fields) && !secrets[f.key]) missing.push(f.label);
  return missing;
}

export function connectionIdsOf(def: Pick<WorkflowDefinition, 'steps'>): string[] {
  const ids = new Set<string>();
  for (const s of allSteps(def)) if (s.kind === 'action' && s.connectionId) ids.add(s.connectionId);
  return [...ids];
}

/** Number of workflows using each connection (current versions). */
export async function connectionUsage(ctx: Ctx): Promise<Map<string, number>> {
  const list = await ctx.db.select({ definition: workflows.definition }).from(workflows);
  const counts = new Map<string, number>();
  for (const w of list) for (const id of connectionIdsOf(w.definition)) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

export function presentConnection(ctx: Ctx, row: ConnectionRow, usedBy: number): ConnectionSummary {
  let secrets: string[] = [];
  try {
    secrets = Object.keys(openSecrets(ctx.secret, row.secret));
  } catch {
    secrets = [];
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ConnectionKind,
    description: row.description,
    config: row.config,
    secrets,
    usedBy,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Loads a connection with its secrets for a step; `kind` checks that it fits the action. */
export async function loadConnection(ctx: Ctx, id: string, kind?: ConnectionKind): Promise<ResolvedConnection> {
  const [row] = await ctx.db.select().from(workflowConnections).where(eq(workflowConnections.id, id));
  if (!row) throw new ConnectionError('The connection no longer exists');
  if (kind && row.kind !== kind) throw new ConnectionError(`"${row.name}" is a ${row.kind} connection, this step needs a ${kind} connection`);
  const secrets = openSecrets(ctx.secret, row.secret);
  await ctx.db
    .update(workflowConnections)
    .set({ lastUsedAt: new Date() })
    .where(eq(workflowConnections.id, id))
    .catch(() => undefined);
  return { id: row.id, name: row.name, kind: row.kind as ConnectionKind, config: row.config, secrets };
}
