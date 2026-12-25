// Sentry SDK compatibility. Each error tracking project has a DSN (https://<public key>@<opsvorn>/<id>)
// that any Sentry SDK can send to: the store endpoint (/api/<id>/store/) takes one event, the envelope
// endpoint (/api/<id>/envelope/) takes events and release-health sessions. The DSN's public key maps to
// an ingest key: revoking that key (Settings, Intake) disables the DSN.
import { randomBytes } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { etProjects, ingestKeys } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { HttpError } from '../../lib/util';
import { authenticateKey, generateIngestKey, INGEST_KEY_PREFIX, invalidateIngestKey } from '../intake/keys';
import { ingestErrorEvents, type IngestResult } from './ingest';
import { InvalidEvent, jsonPayload, parseEnvelope, sentryEventToInput } from './normalize';
import { recordSessions, sentrySessionAggregates, sentrySessionUpdate, type SessionUpdate } from './releases';
import { isObj } from './util';

export type ProjectRow = typeof etProjects.$inferSelect;

export interface ErrorProject {
  id: number;
  name: string;
  service: string;
  env: string | null;
  platform: string | null;
  publicKey: string;
  dsn: string;
  /** False once its ingest key was revoked (the DSN then stops working until rotated). */
  active: boolean;
  ingestKeyId: string | null;
  ingestKeyName: string | null;
  eventCount: number;
  lastEventAt: number | null;
  createdAt: number;
}

/** "https://<public key>@opsvorn.example.com/<id>" (a path in the base URL is kept). */
export function dsnFor(baseUrl: string, p: Pick<ProjectRow, 'id' | 'publicKey'>): string {
  const u = new URL(baseUrl);
  u.username = p.publicKey;
  u.password = '';
  const path = u.pathname.replace(/\/+$/, '');
  u.pathname = `${path}/${p.id}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

export const newPublicKey = () => randomBytes(16).toString('hex');

export async function listProjects(ctx: Ctx): Promise<ErrorProject[]> {
  const list = await ctx.db
    .select({ p: etProjects, keyName: ingestKeys.name })
    .from(etProjects)
    .leftJoin(ingestKeys, eq(ingestKeys.id, etProjects.ingestKeyId))
    .orderBy(asc(etProjects.id));
  return list.map((r) => toProject(ctx, r.p, r.keyName));
}

export async function getProject(ctx: Ctx, id: number): Promise<ErrorProject | null> {
  const [r] = await ctx.db.select({ p: etProjects, keyName: ingestKeys.name }).from(etProjects).leftJoin(ingestKeys, eq(ingestKeys.id, etProjects.ingestKeyId)).where(eq(etProjects.id, id));
  return r ? toProject(ctx, r.p, r.keyName) : null;
}

function toProject(ctx: Pick<Ctx, 'config'>, p: ProjectRow, keyName: string | null): ErrorProject {
  return {
    id: p.id,
    name: p.name,
    service: p.service,
    env: p.env,
    platform: p.platform,
    publicKey: p.publicKey,
    dsn: dsnFor(ctx.config.baseUrl, p),
    active: p.ingestKeyId !== null,
    ingestKeyId: p.ingestKeyId,
    ingestKeyName: keyName,
    eventCount: p.eventCount,
    lastEventAt: p.lastEventAt?.getTime() ?? null,
    createdAt: p.createdAt.getTime(),
  };
}

export interface ProjectInput {
  name: string;
  service: string;
  env?: string | null;
  platform?: string | null;
  /** An existing ingest key to tie the DSN to; by default a dedicated key is created. */
  ingestKeyId?: string | null;
}

export async function createProject(ctx: Ctx, input: ProjectInput, userId: string | null): Promise<ErrorProject> {
  let keyId = input.ingestKeyId ?? null;
  if (keyId) {
    const [k] = await ctx.db.select({ id: ingestKeys.id }).from(ingestKeys).where(eq(ingestKeys.id, keyId));
    if (!k) throw new HttpError(400, 'Ingest key not found');
  } else {
    // A dedicated key whose token is never shown: the DSN's public key stands in for it.
    const { prefix, hash } = generateIngestKey();
    const [k] = await ctx.db.insert(ingestKeys).values({ name: `Error tracking DSN: ${input.name}`.slice(0, 200), prefix, keyHash: hash, createdBy: userId }).returning({ id: ingestKeys.id });
    keyId = k!.id;
  }
  const [row] = await ctx.db
    .insert(etProjects)
    .values({ name: input.name, service: input.service, env: input.env ?? null, platform: input.platform ?? null, publicKey: newPublicKey(), ingestKeyId: keyId, createdBy: userId })
    .returning({ id: etProjects.id });
  invalidateProjects(ctx);
  return (await getProject(ctx, row!.id))!;
}

export async function updateProject(ctx: Ctx, id: number, patch: Partial<Omit<ProjectInput, 'ingestKeyId'>>): Promise<ErrorProject | null> {
  const set: Partial<typeof etProjects.$inferInsert> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.service !== undefined) set.service = patch.service;
  if (patch.env !== undefined) set.env = patch.env;
  if (patch.platform !== undefined) set.platform = patch.platform;
  if (Object.keys(set).length) await ctx.db.update(etProjects).set(set).where(eq(etProjects.id, id));
  invalidateProjects(ctx);
  return getProject(ctx, id);
}

/** New public key (the old DSN stops working); re-creates the ingest key when it was revoked. */
export async function rotateProjectKey(ctx: Ctx, id: number, userId: string | null): Promise<ErrorProject | null> {
  const [p] = await ctx.db.select().from(etProjects).where(eq(etProjects.id, id));
  if (!p) return null;
  let keyId = p.ingestKeyId;
  if (!keyId) {
    const { prefix, hash } = generateIngestKey();
    const [k] = await ctx.db.insert(ingestKeys).values({ name: `Error tracking DSN: ${p.name}`.slice(0, 200), prefix, keyHash: hash, createdBy: userId }).returning({ id: ingestKeys.id });
    keyId = k!.id;
  }
  await ctx.db.update(etProjects).set({ publicKey: newPublicKey(), ingestKeyId: keyId }).where(eq(etProjects.id, id));
  invalidateProjects(ctx);
  return getProject(ctx, id);
}

/** Deletes a project and the dedicated ingest key it created. */
export async function deleteProject(ctx: Ctx, id: number): Promise<boolean> {
  const [p] = await ctx.db.delete(etProjects).where(eq(etProjects.id, id)).returning();
  if (!p) return false;
  invalidateProjects(ctx);
  if (p.ingestKeyId) {
    const [k] = await ctx.db
      .delete(ingestKeys)
      .where(and(eq(ingestKeys.id, p.ingestKeyId), sql`${ingestKeys.name} like 'Error tracking DSN: %'`, sql`not exists (select 1 from et_projects o where o.ingest_key_id = ${p.ingestKeyId}::uuid)`))
      .returning({ keyHash: ingestKeys.keyHash });
    if (k) invalidateIngestKey(ctx, k.keyHash);
  }
  return true;
}

// ---------------------------------------------------------------- auth

/** Parses "Sentry sentry_key=abc, sentry_version=7, sentry_client=x" into its fields. */
export function parseSentryAuth(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = header.replace(/^\s*sentry\s+/i, '');
  for (const part of body.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    if (k) out[k] = v;
  }
  return out;
}

/** The public key of a DSN ("https://<key>@host/1"), or null. */
export function keyOfDsn(dsn: unknown): { key: string; projectId: string | null } | null {
  if (typeof dsn !== 'string' || !dsn) return null;
  try {
    const u = new URL(dsn);
    if (!u.username) return null;
    const id = u.pathname.split('/').filter(Boolean).pop() ?? null;
    return { key: decodeURIComponent(u.username), projectId: id };
  } catch {
    return null;
  }
}

type HeaderBag = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The DSN key a Sentry SDK sent: X-Sentry-Auth, Authorization ("Sentry …" or "DSN …"), or ?sentry_key=. */
export function sentryKeyOf(headers: HeaderBag, query: unknown): string | null {
  const xs = first(headers['x-sentry-auth']);
  if (xs) {
    const k = parseSentryAuth(xs).sentry_key;
    if (k) return k;
  }
  const auth = first(headers.authorization);
  if (auth) {
    if (/^\s*sentry\s/i.test(auth)) {
      const k = parseSentryAuth(auth).sentry_key;
      if (k) return k;
    }
    const dsn = /^\s*dsn\s+(\S+)/i.exec(auth);
    if (dsn) {
      const k = keyOfDsn(dsn[1]);
      if (k) return k.key;
    }
  }
  if (isObj(query) && typeof query.sentry_key === 'string' && query.sentry_key) return query.sentry_key;
  return null;
}

interface CachedProject {
  row: ProjectRow | null;
  at: number;
}
const PROJECT_TTL_MS = 30_000;
const projectCaches = new WeakMap<object, Map<string, CachedProject>>();

function projectCache(ctx: Pick<Ctx, 'db'>): Map<string, CachedProject> {
  let c = projectCaches.get(ctx.db);
  if (!c) projectCaches.set(ctx.db, (c = new Map()));
  return c;
}

/** Forgets cached DSN lookups (after project or ingest key changes). */
export function invalidateProjects(ctx: Pick<Ctx, 'db'>): void {
  projectCache(ctx).clear();
}

/**
 * The project a Sentry request is for, from its numeric id and DSN key; 401 when the key is wrong or
 * its ingest key was revoked. An Opsvorn ingest key (vgi_…) is accepted as the DSN key too.
 */
export async function authenticateProject(ctx: Ctx, projectId: string, key: string | null): Promise<ProjectRow> {
  if (!/^\d{1,9}$/.test(projectId)) throw new HttpError(400, 'Invalid project id: Sentry DSNs end with a numeric project id');
  if (!key) throw new HttpError(401, 'Missing DSN key: send X-Sentry-Auth (sentry_key=…) or ?sentry_key=');
  const id = Number(projectId);
  if (key.startsWith(INGEST_KEY_PREFIX)) {
    await authenticateKey(ctx, key);
    const [row] = await ctx.db.select().from(etProjects).where(eq(etProjects.id, id));
    if (!row) throw new HttpError(404, `Project ${id} not found`);
    return row;
  }
  const cacheKey = `${id}:${key}`;
  const now = Date.now();
  const cache = projectCache(ctx);
  let hit = cache.get(cacheKey);
  if (!hit || now - hit.at > PROJECT_TTL_MS) {
    const [row] = await ctx.db
      .select({ p: etProjects })
      .from(etProjects)
      .innerJoin(ingestKeys, eq(ingestKeys.id, etProjects.ingestKeyId))
      .where(and(eq(etProjects.id, id), eq(etProjects.publicKey, key)));
    hit = { row: row?.p ?? null, at: now };
    if (cache.size > 1000) cache.clear();
    cache.set(cacheKey, hit);
  }
  if (!hit.row) throw new HttpError(401, 'Invalid or revoked DSN');
  return hit.row;
}

// ---------------------------------------------------------------- store and envelope

export interface SentryIntakeResult {
  /** The id Sentry SDKs expect back (the event's). */
  id: string | null;
  events: number;
  sessions: number;
  /** Items that were skipped (transactions, attachments, client reports, …). */
  ignored: number;
  result: IngestResult | null;
}

const defaultsOf = (p: ProjectRow) => ({ service: p.service, env: p.env, platform: p.platform });

/** One event posted to the store endpoint. */
export async function ingestSentryStore(ctx: Ctx, project: ProjectRow, body: unknown, now = Date.now()): Promise<SentryIntakeResult> {
  if (!isObj(body)) throw new HttpError(400, 'Expected a JSON event object');
  const input = sentryEventToInput(body, defaultsOf(project));
  const result = await ingestErrorEvents(ctx, [input], { source: 'sdk', projectId: project.id, now });
  if (result.rejected) throw new HttpError(400, result.errors?.[0] ?? 'Invalid event');
  return { id: result.events[0]?.eventId ?? input.eventId ?? null, events: result.accepted, sessions: 0, ignored: 0, result };
}

/** Items Opsvorn takes from envelopes; everything else is acknowledged and dropped. */
export const ENVELOPE_ITEM_TYPES = ['event', 'session', 'sessions'] as const;

/** An envelope: events become error events, sessions feed release health. */
export async function ingestSentryEnvelope(ctx: Ctx, project: ProjectRow, buf: Buffer, now = Date.now()): Promise<SentryIntakeResult> {
  let env;
  try {
    env = parseEnvelope(buf);
  } catch (err) {
    throw new HttpError(400, err instanceof InvalidEvent ? err.message : 'Invalid envelope');
  }
  const inputs = [];
  const sessions: SessionUpdate[] = [];
  let ignored = 0;
  for (const item of env.items) {
    if (item.type === 'event') {
      const p = jsonPayload(item);
      if (!p) {
        ignored++;
        continue;
      }
      if (!p.event_id && typeof env.headers.event_id === 'string') p.event_id = env.headers.event_id;
      inputs.push(sentryEventToInput(p, defaultsOf(project)));
    } else if (item.type === 'session') {
      const p = jsonPayload(item);
      const u = p ? sentrySessionUpdate(p, project.service, project.env, now) : null;
      if (u) sessions.push(u);
      else ignored++;
    } else if (item.type === 'sessions') {
      const p = jsonPayload(item);
      const list = p ? sentrySessionAggregates(p, project.service, project.env, now) : [];
      if (list.length) sessions.push(...list);
      else ignored++;
    } else ignored++;
  }
  const result = inputs.length ? await ingestErrorEvents(ctx, inputs, { source: 'sdk', projectId: project.id, now }) : null;
  if (sessions.length) await recordSessions(ctx, sessions);
  const id = typeof env.headers.event_id === 'string' ? env.headers.event_id : (result?.events[0]?.eventId ?? null);
  return { id, events: result?.accepted ?? 0, sessions: sessions.length, ignored, result };
}

/** The DSN key in an envelope header ("dsn"), for SDKs that tunnel envelopes without auth headers. */
export function envelopeDsnKey(buf: Buffer): { key: string; projectId: string | null } | null {
  const nl = buf.indexOf(0x0a);
  const line = (nl < 0 ? buf : buf.subarray(0, nl)).toString('utf8');
  try {
    const h = JSON.parse(line) as unknown;
    return isObj(h) ? keyOfDsn(h.dsn) : null;
  } catch {
    return null;
  }
}

/** Events per second per project before the intake answers 429 (OPSVORN_ERRORS_RATE_LIMIT). */
export function errorsRateLimit(): number {
  const n = Number(process.env.OPSVORN_ERRORS_RATE_LIMIT);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 200;
}
