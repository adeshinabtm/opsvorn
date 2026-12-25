// Third-party components: mirror another company's Statuspage-compatible page (its /api/v2/summary.json).
import { inArray, lt } from 'drizzle-orm';
import { statusPageExternal, statusPages } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { PublicState } from '../shared/statuspages';
import { stateFromCompat } from './state';

export type ExternalRow = typeof statusPageExternal.$inferSelect;

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const STALE_MS = 2 * 60_000;
const PER_RUN = 50;

/** `https://www.githubstatus.com/api/v2/summary.json` → `https://www.githubstatus.com`; null unless http(s). */
export function externalBase(input: string | null | undefined): string | null {
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/api\/v2(\/[a-z_-]+\.json)?\/?$/i, '').replace(/\/(index\.json)?$/i, '');
  return url.toString().replace(/\/$/, '');
}

export interface ExternalSummary {
  name: string | null;
  indicator: string | null;
  description: string | null;
  components: Array<{ name: string; status: string }>;
}

interface SummaryJson {
  page?: { name?: unknown };
  status?: { indicator?: unknown; description?: unknown };
  components?: Array<{ name?: unknown; status?: unknown }>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** Fetches and parses a page's summary.json. */
export async function fetchExternal(base: string): Promise<ExternalSummary> {
  const res = await fetch(`${base}/api/v2/summary.json`, {
    headers: { accept: 'application/json', 'user-agent': 'Opsvorn-StatusPage/1 (+third-party component)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${base}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('Response is too large');
  let body: SummaryJson;
  try {
    body = JSON.parse(text) as SummaryJson;
  } catch {
    throw new Error('Response is not JSON: is this a Statuspage-compatible page?');
  }
  const indicator = str(body.status?.indicator);
  if (!indicator) throw new Error('Response has no status.indicator: is this a Statuspage-compatible page?');
  return {
    name: str(body.page?.name),
    indicator,
    description: str(body.status?.description),
    components: (Array.isArray(body.components) ? body.components : [])
      .map((c) => ({ name: str(c.name) ?? '', status: str(c.status) ?? 'operational' }))
      .filter((c) => c.name)
      .slice(0, 500),
  };
}

/** Polls one page and stores the result; a failed poll keeps the last good data and records the error. */
export async function pollExternal(ctx: Ctx, base: string): Promise<ExternalRow> {
  const now = new Date();
  try {
    const s = await fetchExternal(base);
    const values = { ...s, error: null, checkedAt: now };
    const [row] = await ctx.db
      .insert(statusPageExternal)
      .values({ url: base, ...values })
      .onConflictDoUpdate({ target: statusPageExternal.url, set: values })
      .returning();
    return row!;
  } catch (err) {
    const error = errorMessage(err).slice(0, 500);
    const [row] = await ctx.db
      .insert(statusPageExternal)
      .values({ url: base, error, checkedAt: now })
      .onConflictDoUpdate({ target: statusPageExternal.url, set: { error, checkedAt: now } })
      .returning();
    return row!;
  }
}

/** State of a third-party component: one of the page's components by name, else the page's overall indicator. */
export function externalState(row: ExternalRow | undefined, componentName?: string | null): PublicState {
  if (!row?.indicator) return 'unknown';
  const name = componentName?.trim().toLowerCase();
  if (!name) return stateFromCompat(row.indicator);
  const c = row.components.find((x) => x.name.trim().toLowerCase() === name);
  return c ? stateFromCompat(c.status) : 'unknown';
}

export async function externalRows(ctx: Ctx, bases: string[]): Promise<Map<string, ExternalRow>> {
  if (!bases.length) return new Map();
  const list = await ctx.db.select().from(statusPageExternal).where(inArray(statusPageExternal.url, bases));
  return new Map(list.map((r) => [r.url, r]));
}

/** Leader loop: re-polls every followed page at most every two minutes; returns how many were polled. */
export async function refreshExternal(ctx: Ctx): Promise<number> {
  const pages = await ctx.db.select({ components: statusPages.components }).from(statusPages);
  const bases = [...new Set(pages.flatMap((p) => p.components.map((c) => externalBase(c.external?.url)).filter((u): u is string => Boolean(u))))];
  if (!bases.length) return 0;
  const known = await externalRows(ctx, bases);
  const cutoff = Date.now() - STALE_MS;
  const due = bases.filter((b) => !known.has(b) || known.get(b)!.checkedAt.getTime() < cutoff).slice(0, PER_RUN);
  for (let i = 0; i < due.length; i += 4) await Promise.all(due.slice(i, i + 4).map((b) => pollExternal(ctx, b)));
  return due.length;
}

/** Drops cached pages nobody follows any more. */
export async function pruneExternal(ctx: Ctx): Promise<void> {
  const pages = await ctx.db.select({ components: statusPages.components }).from(statusPages);
  const followed = new Set(pages.flatMap((p) => p.components.map((c) => externalBase(c.external?.url)).filter(Boolean)));
  const old = await ctx.db
    .select({ url: statusPageExternal.url })
    .from(statusPageExternal)
    .where(lt(statusPageExternal.checkedAt, new Date(Date.now() - 86_400_000)));
  const gone = old.map((r) => r.url).filter((u) => !followed.has(u));
  if (gone.length) await ctx.db.delete(statusPageExternal).where(inArray(statusPageExternal.url, gone));
}
