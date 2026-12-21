// Maps on-call objects (alerts, incidents, monitors) to the telemetry services behind them, so tools
// and investigations know which traces, logs and metrics to look at.
import { inArray, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { serviceDefinitions } from '../db/schema';
import type { Ctx } from '../engine/context';
import { listServices } from '../telemetry/traces/stats';
import { HOUR } from './tool-kit';

const cache = new WeakMap<object, { at: number; names: string[] }>();

/** Telemetry service names seen recently (APM) or described in the service catalog. Cached for a minute. */
export async function knownServices(ctx: Ctx, now = Date.now()): Promise<string[]> {
  const hit = cache.get(ctx.db);
  if (hit && now - hit.at < 60_000) return hit.names;
  const names = new Set<string>();
  try {
    for (const s of await listServices(ctx, { from: now - 24 * HOUR, to: now })) names.add(s.service);
  } catch {
    // no span data yet
  }
  try {
    for (const r of rows<{ service: string }>(await ctx.db.execute(sql`select service from service_definitions limit 500`))) names.add(r.service);
  } catch {
    // catalog unavailable
  }
  const list = [...names].sort();
  cache.set(ctx.db, { at: now, names: list });
  return list;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Known services mentioned in free text (whole-word, case-insensitive), longest names first. */
export function servicesInText(text: string, known: string[]): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const name of [...known].sort((a, b) => b.length - a.length)) {
    if (name.length < 3) continue;
    const re = new RegExp(`(^|[^\\w-])${escapeRe(name.toLowerCase())}($|[^\\w-])`);
    if (re.test(lower) && !out.some((o) => o.includes(name))) out.push(name);
  }
  return out;
}

const SERVICE_TERM = /(?:^|[\s(])service:("?)([\w.\-/]+)\1/g;

function servicesInQuery(q: unknown): string[] {
  if (typeof q !== 'string') return [];
  return [...q.matchAll(SERVICE_TERM)].map((m) => m[2]!).filter((s) => !s.includes('*') && !s.startsWith('$'));
}

export interface ServiceHints {
  serviceIds?: Array<string | null | undefined>;
  meta?: Record<string, unknown> | null;
  monitorConfig?: Record<string, unknown> | null;
  tags?: string[];
  texts?: Array<string | null | undefined>;
}

/** Telemetry services related to an alert or incident (at most `max`). */
export async function telemetryServicesFor(ctx: Ctx, hints: ServiceHints, max = 3): Promise<string[]> {
  const out: string[] = [];
  const add = (s: unknown) => {
    if (typeof s === 'string' && s.trim() && !out.includes(s.trim())) out.push(s.trim());
  };
  const meta = hints.meta ?? {};
  add(meta.service);
  const group = meta.group;
  if (group && typeof group === 'object') add((group as Record<string, unknown>).service);
  const cfg = hints.monitorConfig ?? {};
  add(cfg.service);
  for (const q of Array.isArray(cfg.queries) ? cfg.queries : []) for (const s of servicesInQuery((q as Record<string, unknown>)?.query)) add(s);
  for (const s of servicesInQuery(cfg.query)) add(s);
  const ids = (hints.serviceIds ?? []).filter((v): v is string => Boolean(v));
  if (ids.length) {
    const defs = await ctx.db.select({ service: serviceDefinitions.service }).from(serviceDefinitions).where(inArray(serviceDefinitions.oncallServiceId, ids));
    for (const d of defs) add(d.service);
  }
  for (const t of hints.tags ?? []) {
    const m = /^service:(.+)$/.exec(t);
    if (m) add(m[1]);
  }
  if (out.length < max) {
    const text = (hints.texts ?? []).filter(Boolean).join('\n');
    if (text) for (const s of servicesInText(text, await knownServices(ctx))) add(s);
  }
  return out.slice(0, max);
}
