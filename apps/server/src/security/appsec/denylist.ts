import { asc, count, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { appsecDenylist, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { createHash } from 'node:crypto';
import { rows } from '../../api/helpers';
import { badRequest, notFound } from '../../lib/util';
import { cidrContains, normalizeCidr, parseCidr, parseIp } from './ip';
import type { AppsecSettings, DenylistEntry } from './types';

// The edge denylist: addresses and CIDR blocks that proxies (nginx, Envoy, HAProxy, WAFs) pull from
// GET /appsec/v1/denylist and block. Opt-in: nothing is served until settings.denylist.enabled is on.

const MIN_PREFIX = { 4: 8, 6: 32 } as const;

export interface DenylistInput {
  value: string;
  reason?: string;
  expiresAt?: Date | null;
  signalId?: string | null;
  source: 'manual' | 'auto';
  userId: string | null;
}

/** Validates and canonicalizes a denylist value; refuses blocks wider than /8 (IPv4) or /32 (IPv6). */
export function denylistValue(raw: string): string {
  const v = normalizeCidr(raw.trim());
  if (!v) throw badRequest(`"${raw.slice(0, 60)}" is not an IP address or CIDR block`);
  const net = parseCidr(v)!;
  if (net.prefix < MIN_PREFIX[net.version]) throw badRequest(`refusing to block more than a /${MIN_PREFIX[net.version]} (${v})`);
  return v;
}

function toEntry(r: typeof appsecDenylist.$inferSelect, createdBy: string | null, hits: number): DenylistEntry {
  return {
    id: r.id,
    value: r.value,
    reason: r.reason,
    expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
    signalId: r.signalId,
    source: r.source === 'auto' ? 'auto' : 'manual',
    createdBy,
    createdAt: r.createdAt.toISOString(),
    hits24h: hits,
  };
}

/** Adds an entry, or updates the existing entry for the same value. Auto entries never override manual ones. */
export async function addDenylistEntry(ctx: Ctx, input: DenylistInput): Promise<{ entry: typeof appsecDenylist.$inferSelect; created: boolean }> {
  const value = denylistValue(input.value);
  if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) throw badRequest('the expiry must be in the future');
  const reason = (input.reason ?? '').trim().slice(0, 500);
  return ctx.mutex.run(`appsec-deny:${value}`, async () => {
    const [existing] = await ctx.db.select().from(appsecDenylist).where(eq(appsecDenylist.value, value));
    if (!existing) {
      const [row] = await ctx.db
        .insert(appsecDenylist)
        .values({ value, reason, expiresAt: input.expiresAt ?? null, signalId: input.signalId ?? null, source: input.source, createdBy: input.userId })
        .returning();
      return { entry: row!, created: true };
    }
    if (input.source === 'auto' && existing.source === 'manual') return { entry: existing, created: false };
    // Auto blocks only ever extend; manual blocks without an explicit expiry keep the current one.
    const expiresAt =
      input.source === 'auto'
        ? existing.expiresAt && input.expiresAt
          ? new Date(Math.max(existing.expiresAt.getTime(), input.expiresAt.getTime()))
          : null
        : input.expiresAt === undefined
          ? existing.expiresAt
          : input.expiresAt;
    const [row] = await ctx.db
      .update(appsecDenylist)
      .set({ reason: reason || existing.reason, expiresAt, signalId: input.signalId ?? existing.signalId, source: input.source === 'manual' ? 'manual' : existing.source, ...(input.source === 'manual' ? { createdBy: input.userId } : {}) })
      .where(eq(appsecDenylist.id, existing.id))
      .returning();
    return { entry: row!, created: false };
  });
}

export async function updateDenylistEntry(ctx: Ctx, id: string, patch: { reason?: string; expiresAt?: Date | null }): Promise<void> {
  if (patch.expiresAt && patch.expiresAt.getTime() <= Date.now()) throw badRequest('the expiry must be in the future');
  const set: Partial<typeof appsecDenylist.$inferInsert> = {};
  if (patch.reason !== undefined) set.reason = patch.reason.trim().slice(0, 500);
  if (patch.expiresAt !== undefined) set.expiresAt = patch.expiresAt;
  if (!Object.keys(set).length) return;
  const res = await ctx.db.update(appsecDenylist).set(set).where(eq(appsecDenylist.id, id)).returning({ id: appsecDenylist.id });
  if (!res.length) throw notFound('denylist entry');
}

export async function removeDenylistEntry(ctx: Ctx, id: string): Promise<typeof appsecDenylist.$inferSelect> {
  const [row] = await ctx.db.delete(appsecDenylist).where(eq(appsecDenylist.id, id)).returning();
  if (!row) throw notFound('denylist entry');
  return row;
}

const active = (now: Date) => or(isNull(appsecDenylist.expiresAt), sql`${appsecDenylist.expiresAt} > ${now.toISOString()}::timestamptz`);

export async function pruneDenylist(ctx: Ctx, now = new Date()): Promise<number> {
  const res = await ctx.db.delete(appsecDenylist).where(sql`${appsecDenylist.expiresAt} is not null and ${appsecDenylist.expiresAt} <= ${now.toISOString()}::timestamptz`).returning({ id: appsecDenylist.id });
  return res.length;
}

/** Active entries with the number of attack events their addresses produced in the last 24 hours. */
export async function listDenylist(ctx: Ctx, now = new Date()): Promise<DenylistEntry[]> {
  const list = await ctx.db
    .select({ d: appsecDenylist, name: users.name })
    .from(appsecDenylist)
    .leftJoin(users, eq(users.id, appsecDenylist.createdBy))
    .where(active(now))
    .orderBy(desc(appsecDenylist.createdAt), asc(appsecDenylist.value));
  const hits = rows<{ ip: string; n: number | string }>(
    await ctx.db.execute(sql`select ip, count(*)::int as n from appsec_attack_events where ts >= ${new Date(now.getTime() - 86_400_000).toISOString()}::timestamptz and ip <> '' group by ip`),
  );
  const parsedHits = hits.map((h) => ({ ip: parseIp(h.ip), n: Number(h.n) })).filter((h) => h.ip);
  return list.map((r) => {
    const net = parseCidr(r.d.value);
    const n = net ? parsedHits.filter((h) => cidrContains(net, h.ip!)).reduce((s, h) => s + h.n, 0) : 0;
    return toEntry(r.d, r.name, n);
  });
}

/** The active denylist entry covering an address, if any. */
export async function blockingEntry(ctx: Ctx, ip: string, now = new Date()): Promise<typeof appsecDenylist.$inferSelect | null> {
  const addr = parseIp(ip);
  if (!addr) return null;
  const list = await ctx.db.select().from(appsecDenylist).where(active(now));
  return list.find((e) => {
    const net = parseCidr(e.value);
    return !!net && cidrContains(net, addr);
  }) ?? null;
}

/** Blocked state for a set of addresses (exact or covered by a CIDR entry). */
export async function blockedSet(ctx: Ctx, ips: string[], now = new Date()): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ips.length) return out;
  const nets = (await ctx.db.select({ value: appsecDenylist.value }).from(appsecDenylist).where(active(now))).map((e) => parseCidr(e.value)).filter((n) => !!n);
  for (const ip of ips) {
    const addr = parseIp(ip);
    if (addr && nets.some((n) => cidrContains(n!, addr))) out.add(ip);
  }
  return out;
}

// ------------------------------------------------------------------------------------- edge format

export type DenylistFormat = 'json' | 'text' | 'nginx' | 'envoy' | 'haproxy';

export interface DenylistDocument {
  etag: string;
  contentType: string;
  body: string;
}

export async function denylistDocument(ctx: Ctx, settings: AppsecSettings, format: DenylistFormat, now = new Date()): Promise<DenylistDocument> {
  const list = settings.denylist.enabled
    ? await ctx.db.select({ value: appsecDenylist.value, expiresAt: appsecDenylist.expiresAt, reason: appsecDenylist.reason }).from(appsecDenylist).where(active(now)).orderBy(asc(appsecDenylist.value))
    : [];
  const entries = list.map((e) => ({ value: e.value, expiresAt: e.expiresAt ? e.expiresAt.toISOString() : null }));
  const version = createHash('sha256')
    .update(JSON.stringify({ enabled: settings.denylist.enabled, entries }))
    .digest('hex')
    .slice(0, 16);
  const etag = `"${format}-${version}"`;
  const header = `# Opsvorn denylist ${version}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${settings.denylist.enabled ? '' : ' (enforcement disabled in Opsvorn)'}\n`;
  switch (format) {
    case 'text':
      return { etag, contentType: 'text/plain; charset=utf-8', body: entries.map((e) => e.value).join('\n') + (entries.length ? '\n' : '') };
    case 'nginx':
      return { etag, contentType: 'text/plain; charset=utf-8', body: header + entries.map((e) => `deny ${e.value};`).join('\n') + (entries.length ? '\n' : '') };
    case 'haproxy':
      return { etag, contentType: 'text/plain; charset=utf-8', body: header + entries.map((e) => e.value).join('\n') + (entries.length ? '\n' : '') };
    case 'envoy': {
      const principals = entries.map((e) => {
        const net = parseCidr(e.value)!;
        const addr = e.value.split('/')[0]!;
        return { remote_ip: { address_prefix: addr, prefix_len: net.prefix } };
      });
      const rules = principals.length ? { action: 'DENY', policies: { 'opsvorn-denylist': { permissions: [{ any: true }], principals } } } : { action: 'DENY', policies: {} };
      return { etag, contentType: 'application/json', body: JSON.stringify({ rules }, null, 2) };
    }
    default:
      return {
        etag,
        contentType: 'application/json',
        body: JSON.stringify({ enabled: settings.denylist.enabled, version, generatedAt: now.toISOString(), entries }),
      };
  }
}

/** Number of active entries (overview). */
export async function activeDenylistCount(ctx: Ctx, now = new Date()): Promise<number> {
  const [r] = await ctx.db.select({ n: count() }).from(appsecDenylist).where(active(now));
  return Number(r?.n ?? 0);
}

