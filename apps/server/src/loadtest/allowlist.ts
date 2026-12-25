// The target allowlist: load tests may only send requests to hosts on it. A host gets on the list
// when an admin adds it explicitly (internal hosts, the demo shop) or proves control of it with a DNS
// TXT record `opsvorn-loadtest=<token>` (on the host or _opsvorn-loadtest.<host>) or a file at
// /.well-known/opsvorn-loadtest.txt containing the token. Runs are checked before they are queued and
// the engine checks every request and redirect again.
import dns from 'node:dns/promises';
import { asc, eq } from 'drizzle-orm';
import type { AuthUser } from '../auth';
import { loadTestTargets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { randomToken } from '../lib/crypto';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import { hostAllowed, walkSteps, type AllowlistEntry, type LoadTestConfig, type TargetMethod } from '../shared/loadtest';
import { scriptOrigins } from './k6';
import { renderStatic } from './template';

export const VERIFY_FILE_PATH = '/.well-known/opsvorn-loadtest.txt';
export const DNS_PREFIX = '_opsvorn-loadtest';
const VERIFY_TIMEOUT_MS = 5000;
const MAX_FILE_BYTES = 4096;

type TargetRow = typeof loadTestTargets.$inferSelect;

const HOST_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*)(?::(\d{1,5}))?$/i;

/** "https://Shop.Example.com/path" → "shop.example.com"; keeps an explicit port. Throws a 400 for garbage. */
export function normalizeHost(input: string): string {
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.replace(/^[^@/]*@/, '');
  s = s.split(/[/?#]/)[0] ?? '';
  s = s.replace(/^\*\./, '').replace(/\.$/, '');
  const m = HOST_RE.exec(s);
  if (!s || !m || s.length > 255) throw badRequest(`"${input}" is not a host name like shop.example.com or 10.0.0.5:8080`);
  if (m[1] !== undefined && (Number(m[1]) < 1 || Number(m[1]) > 65535)) throw badRequest(`"${input}" has an invalid port`);
  return s;
}

export function hostOnly(host: string): string {
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
}

export function toEntry(r: TargetRow): AllowlistEntry {
  return {
    id: r.id,
    host: r.host,
    method: r.method as TargetMethod,
    token: r.token,
    verified: r.verified,
    verifiedAt: r.verifiedAt?.toISOString() ?? null,
    lastCheckedAt: r.lastCheckedAt?.toISOString() ?? null,
    lastError: r.lastError,
    note: r.note,
    createdByName: r.createdByName,
    createdAt: r.createdAt.toISOString(),
  };
}

export async function listTargets(ctx: Ctx): Promise<AllowlistEntry[]> {
  const list = await ctx.db.select().from(loadTestTargets).orderBy(asc(loadTestTargets.host));
  return list.map(toEntry);
}

/** The verified host patterns runs may target. */
export async function allowedPatterns(ctx: Ctx): Promise<string[]> {
  const list = await ctx.db.select({ host: loadTestTargets.host }).from(loadTestTargets).where(eq(loadTestTargets.verified, true));
  return list.map((r) => r.host);
}

export async function createTarget(
  ctx: Ctx,
  input: { host: string; method: TargetMethod; note?: string },
  user: Pick<AuthUser, 'id' | 'name'> | null,
): Promise<AllowlistEntry> {
  const host = normalizeHost(input.host);
  const manual = input.method === 'manual';
  const [existing] = await ctx.db.select({ id: loadTestTargets.id }).from(loadTestTargets).where(eq(loadTestTargets.host, host));
  if (existing) throw conflict(`${host} is already on the allowlist`);
  const now = new Date();
  const [row] = await ctx.db
    .insert(loadTestTargets)
    .values({
      host,
      method: input.method,
      token: randomToken(16),
      verified: manual,
      verifiedAt: manual ? now : null,
      lastCheckedAt: manual ? now : null,
      note: (input.note ?? '').slice(0, 500),
      createdBy: user?.id ?? null,
      createdByName: user?.name ?? null,
    })
    .returning();
  return toEntry(row!);
}

export async function updateTarget(ctx: Ctx, id: string, patch: { note?: string; method?: TargetMethod }): Promise<AllowlistEntry> {
  const [row] = await ctx.db.select().from(loadTestTargets).where(eq(loadTestTargets.id, id));
  if (!row) throw notFound('Allowlist entry');
  const values: Partial<TargetRow> = {};
  if (patch.note !== undefined) values.note = patch.note.slice(0, 500);
  if (patch.method && patch.method !== row.method) {
    values.method = patch.method;
    // Switching to manual approval verifies at once; switching to a proof method needs a new check.
    values.verified = patch.method === 'manual';
    values.verifiedAt = patch.method === 'manual' ? new Date() : null;
    values.lastError = null;
  }
  if (!Object.keys(values).length) return toEntry(row);
  const [updated] = await ctx.db.update(loadTestTargets).set(values).where(eq(loadTestTargets.id, id)).returning();
  return toEntry(updated!);
}

export async function deleteTarget(ctx: Ctx, id: string): Promise<AllowlistEntry> {
  const [row] = await ctx.db.delete(loadTestTargets).where(eq(loadTestTargets.id, id)).returning();
  if (!row) throw notFound('Allowlist entry');
  return toEntry(row);
}

async function dnsProof(host: string, token: string): Promise<string | null> {
  const want = `opsvorn-loadtest=${token}`;
  const name = hostOnly(host).replace(/^\[|\]$/g, '');
  const seen: string[] = [];
  for (const candidate of [`${DNS_PREFIX}.${name}`, name]) {
    try {
      const records = await Promise.race([
        dns.resolveTxt(candidate),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), VERIFY_TIMEOUT_MS).unref()),
      ]);
      const texts = records.map((chunks) => chunks.join(''));
      if (texts.some((t) => t.trim() === want)) return null;
      seen.push(...texts.filter((t) => t.startsWith('opsvorn-loadtest=')));
    } catch {
      /* try the next name */
    }
  }
  return seen.length
    ? `Found ${seen.map((t) => `"${t}"`).join(', ')} but not "${want}"`
    : `No TXT record "${want}" on ${DNS_PREFIX}.${name} or ${name}`;
}

async function fileProof(host: string, token: string): Promise<string | null> {
  const errors: string[] = [];
  for (const scheme of ['https', 'http']) {
    const url = `${scheme}://${host}${VERIFY_FILE_PATH}`;
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
      if (!res.ok || !res.body) {
        errors.push(`${url} answered ${res.status}`);
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const reader = res.body.getReader();
      let text = '';
      while (text.length < MAX_FILE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
      await reader.cancel().catch(() => {});
      if (text.includes(token)) return null;
      errors.push(`${url} does not contain the token`);
    } catch (err) {
      errors.push(`${url}: ${errorMessage(err)}`);
    }
  }
  return errors.join('; ');
}

/** Checks a DNS or file proof now and records the outcome. Manual entries are always verified. */
export async function verifyTarget(ctx: Ctx, id: string): Promise<AllowlistEntry> {
  const [row] = await ctx.db.select().from(loadTestTargets).where(eq(loadTestTargets.id, id));
  if (!row) throw notFound('Allowlist entry');
  const error = row.method === 'manual' ? null : row.method === 'dns' ? await dnsProof(row.host, row.token) : await fileProof(row.host, row.token);
  const now = new Date();
  const [updated] = await ctx.db
    .update(loadTestTargets)
    .set({ verified: !error, verifiedAt: error ? row.verifiedAt : now, lastCheckedAt: now, lastError: error })
    .where(eq(loadTestTargets.id, id))
    .returning();
  return toEntry(updated!);
}

type Targets = Pick<LoadTestConfig, 'baseUrl' | 'variables' | 'scenarios' | 'script'>;

/**
 * Hosts a test's static URLs point at: steps, the base URL and the URL literals in a k6 script.
 * Templated and computed hosts are skipped: the engine checks every request anyway.
 */
export function targetHosts(config: Targets): Array<{ host: string; port: string; url: string }> {
  const vars = config.variables ?? {};
  const urls: string[] = [];
  if (config.baseUrl) urls.push(config.baseUrl);
  for (const sc of config.scenarios ?? []) {
    for (const { step } of walkSteps(sc.flow ?? [])) if ('url' in step && step.url) urls.push(step.url);
  }
  if (typeof config.script === 'string') urls.push(...scriptOrigins(config.script, { ...(config.baseUrl ? { BASE_URL: config.baseUrl } : {}), ...vars }));
  const base = renderStatic(config.baseUrl ?? '', vars);
  const out = new Map<string, { host: string; port: string; url: string }>();
  for (const raw of urls) {
    const text = renderStatic(raw, vars);
    let url: URL;
    try {
      url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? new URL(text) : new URL(text, base || undefined);
    } catch {
      continue;
    }
    if (url.hostname.includes('{{') || url.hostname.includes('%7B%7B')) continue;
    const port = url.port;
    const key = `${url.hostname}:${port}`;
    if (!out.has(key)) out.set(key, { host: url.hostname, port, url: `${url.protocol}//${url.host}` });
  }
  return [...out.values()];
}

/** Hosts the test would reach that are not allowlisted. */
export function blockedHosts(config: Targets, patterns: string[]): string[] {
  return targetHosts(config)
    .filter((t) => !hostAllowed(t.host, t.port, patterns))
    .map((t) => (t.port ? `${t.host}:${t.port}` : t.host));
}

/** Throws a 400 naming the hosts that are not on the allowlist. */
export async function assertTargetsAllowed(ctx: Ctx, config: Targets, patterns?: string[]): Promise<string[]> {
  const allow = patterns ?? (await allowedPatterns(ctx));
  const blocked = blockedHosts(config, allow);
  if (blocked.length) {
    throw badRequest(
      `${blocked.join(', ')} ${blocked.length === 1 ? 'is' : 'are'} not on the load testing allowlist. An admin can add ${blocked.length === 1 ? 'it' : 'them'} under Load tests → Allowlist (verified by DNS TXT record, a /.well-known file, or explicit approval).`,
    );
  }
  return allow;
}
