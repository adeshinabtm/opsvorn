import { inflateRawSync } from 'node:zlib';
import { and, inArray, sql } from 'drizzle-orm';
import { appsecOsvCache, appsecVulnPackages, appsecVulns } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { osvSeverity } from './cvss';
import { OSV_ECOSYSTEMS } from './parsers';
import { setOsvState } from './settings';
import type { AppsecSettings } from './types';
import { comparatorFor, describeRanges, fixedVersionFor, isAffected, normalizeName, type OsvAffected } from './versions';
import { guardedFetch } from '../../lib/outbound';

// OSV.dev client (querybatch + vulnerability records, cached in the database), offline imports of
// OSV dumps (JSON, JSONL or the per-ecosystem all.zip), and local matching of package versions.

export interface OsvResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type OsvFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<OsvResponse>;

let fetchOverride: OsvFetch | null = null;

/** Replaces the HTTP client used for OSV (tests); null restores the guarded fetch. */
export function setOsvFetch(fn: OsvFetch | null): void {
  fetchOverride = fn;
}

const osvFetch: OsvFetch = (url, init) => (fetchOverride ?? (guardedFetch as unknown as OsvFetch))(url, init);

const BATCH = 500;
const DETAIL_CONCURRENCY = 6;
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 10;

type J = Record<string, unknown>;
const asObj = (x: unknown): J => (x && typeof x === 'object' && !Array.isArray(x) ? (x as J) : {});
const asArr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const asStr = (x: unknown): string => (typeof x === 'string' ? x : '');

export interface PkgRef {
  ecosystem: string;
  name: string;
  version: string;
}

export const pkgKey = (p: PkgRef) => `${p.ecosystem}|${p.name}|${p.version}`;
const baseEco = (eco: string) => eco.split(':')[0]!;

// ----------------------------------------------------------------------------------- storing records

export interface StoredVuln {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  severity: string;
  cvssScore: number | null;
  cvssVector: string | null;
  affected: Array<Record<string, unknown>>;
  references: Array<{ type: string; url: string }>;
  published: Date | null;
  modified: Date | null;
  withdrawn: Date | null;
  source: string;
}

const date = (v: unknown): Date | null => {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Converts an OSV JSON record to a row (affected entries trimmed to what matching and the UI need). */
export function osvRecordToRow(raw: unknown, source: 'osv' | 'import'): StoredVuln | null {
  const rec = asObj(raw);
  const id = asStr(rec.id).trim();
  if (!id || id.length > 200) return null;
  const sev = osvSeverity(rec as never);
  const details = asStr(rec.details);
  const summary = asStr(rec.summary) || details.split('\n').find((l) => l.trim())?.trim().slice(0, 300) || id;
  const affected = asArr(rec.affected).map((a) => {
    const o = asObj(a);
    const pkg = asObj(o.package);
    const out: Record<string, unknown> = { package: { ecosystem: asStr(pkg.ecosystem), name: asStr(pkg.name), purl: asStr(pkg.purl) || undefined } };
    if (Array.isArray(o.ranges)) out.ranges = asArr(o.ranges).map((r) => ({ type: asStr(asObj(r).type), events: asArr(asObj(r).events).slice(0, 200) }));
    if (Array.isArray(o.versions)) out.versions = asArr(o.versions).map(asStr).filter(Boolean).slice(0, 5000);
    const es = asObj(o.ecosystem_specific);
    const ds = asObj(o.database_specific);
    if (es.severity) out.ecosystem_specific = { severity: es.severity };
    if (ds.severity) out.database_specific = { severity: ds.severity };
    return out;
  });
  return {
    id,
    aliases: asArr(rec.aliases).map(asStr).filter(Boolean).slice(0, 50),
    summary: summary.slice(0, 1000),
    details: details.slice(0, 20_000),
    severity: sev.severity,
    cvssScore: sev.score,
    cvssVector: sev.vector,
    affected,
    references: asArr(rec.references)
      .map((r) => ({ type: asStr(asObj(r).type) || 'WEB', url: asStr(asObj(r).url) }))
      .filter((r) => /^https?:\/\//.test(r.url))
      .slice(0, 50),
    published: date(rec.published),
    modified: date(rec.modified),
    withdrawn: date(rec.withdrawn),
    source,
  };
}

/** Upserts vulnerability records and their package index. */
export async function storeVulns(ctx: Ctx, records: StoredVuln[]): Promise<number> {
  const byId = new Map(records.map((r) => [r.id, r]));
  const list = [...byId.values()];
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    await ctx.db
      .insert(appsecVulns)
      .values(chunk.map((r) => ({ ...r, fetchedAt: new Date() })))
      .onConflictDoUpdate({
        target: appsecVulns.id,
        set: {
          aliases: sql`excluded.aliases`,
          summary: sql`excluded.summary`,
          details: sql`excluded.details`,
          severity: sql`excluded.severity`,
          cvssScore: sql`excluded.cvss_score`,
          cvssVector: sql`excluded.cvss_vector`,
          affected: sql`excluded.affected`,
          references: sql`excluded.references`,
          published: sql`excluded.published`,
          modified: sql`excluded.modified`,
          withdrawn: sql`excluded.withdrawn`,
          source: sql`excluded.source`,
          fetchedAt: sql`excluded.fetched_at`,
        },
      });
    const ids = chunk.map((r) => r.id);
    await ctx.db.delete(appsecVulnPackages).where(inArray(appsecVulnPackages.vulnId, ids));
    const pkgRows = new Map<string, { vulnId: string; ecosystem: string; name: string }>();
    for (const r of chunk) {
      for (const a of r.affected) {
        const pkg = asObj(a.package);
        const eco = baseEco(asStr(pkg.ecosystem));
        const name = normalizeName(eco, asStr(pkg.name));
        if (eco && name) pkgRows.set(`${r.id}|${eco}|${name}`, { vulnId: r.id, ecosystem: eco, name });
      }
    }
    const pr = [...pkgRows.values()];
    for (let j = 0; j < pr.length; j += BATCH) await ctx.db.insert(appsecVulnPackages).values(pr.slice(j, j + BATCH)).onConflictDoNothing();
  }
  return list.length;
}

// ------------------------------------------------------------------------------------------ querying

export interface OsvQueryResult {
  ids: Map<string, string[]>;
  queried: number;
  cached: number;
  fetched: number;
  error: string | null;
}

async function postJson(url: string, body: unknown): Promise<J> {
  const res = await osvFetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`OSV ${url.replace(/^https?:\/\/[^/]+/, '')} returned HTTP ${res.status}`);
  return asObj(await res.json());
}

async function getJson(url: string): Promise<J | null> {
  const res = await osvFetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`OSV ${url.replace(/^https?:\/\/[^/]+/, '')} returned HTTP ${res.status}`);
  return asObj(await res.json());
}

/**
 * Asks OSV which vulnerabilities affect each package version (cached for settings.osvCacheHours),
 * then downloads records that are new or modified. Failures are reported, never thrown.
 */
export async function queryOsv(ctx: Ctx, pkgs: PkgRef[], settings: AppsecSettings, opts: { force?: boolean } = {}): Promise<OsvQueryResult> {
  const result: OsvQueryResult = { ids: new Map(), queried: 0, cached: 0, fetched: 0, error: null };
  const unique = new Map<string, PkgRef>();
  for (const p of pkgs) if (OSV_ECOSYSTEMS.has(p.ecosystem)) unique.set(pkgKey(p), p);
  if (!unique.size) return result;
  const keys = [...unique.keys()];
  const freshAfter = Date.now() - settings.osvCacheHours * 3_600_000;
  const stale: PkgRef[] = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    const chunk = keys.slice(i, i + BATCH);
    const cached = await ctx.db.select().from(appsecOsvCache).where(inArray(appsecOsvCache.key, chunk));
    const byKey = new Map(cached.map((c) => [c.key, c]));
    for (const k of chunk) {
      const c = byKey.get(k);
      if (c) result.ids.set(k, c.vulnIds);
      if (c && !opts.force && c.fetchedAt.getTime() > freshAfter) result.cached++;
      else stale.push(unique.get(k)!);
    }
  }
  if (settings.osvMode === 'offline' || !stale.length) return result;
  const base = settings.osvUrl.replace(/\/+$/, '');
  const modified = new Map<string, string>();
  try {
    for (let i = 0; i < stale.length; i += BATCH) {
      const chunk = stale.slice(i, i + BATCH);
      const queries = chunk.map((p) => ({ package: { ecosystem: p.ecosystem, name: p.name }, version: p.version }));
      const res = await postJson(`${base}/v1/querybatch`, { queries });
      const results = asArr(res.results);
      const now = new Date();
      const cacheRows: Array<{ key: string; vulnIds: string[]; fetchedAt: Date }> = [];
      for (let j = 0; j < chunk.length; j++) {
        const r = asObj(results[j]);
        const ids = new Set<string>();
        const collect = (vulns: unknown) => {
          for (const v of asArr(vulns)) {
            const id = asStr(asObj(v).id);
            if (!id) continue;
            ids.add(id);
            const m = asStr(asObj(v).modified);
            if (m) modified.set(id, m);
          }
        };
        collect(r.vulns);
        let token = asStr(r.next_page_token);
        for (let page = 0; token && page < MAX_PAGES; page++) {
          const more = await postJson(`${base}/v1/query`, { ...queries[j], page_token: token });
          collect(more.vulns);
          token = asStr(more.next_page_token);
        }
        const key = pkgKey(chunk[j]!);
        result.ids.set(key, [...ids]);
        cacheRows.push({ key, vulnIds: [...ids], fetchedAt: now });
      }
      result.queried += chunk.length;
      await ctx.db
        .insert(appsecOsvCache)
        .values(cacheRows)
        .onConflictDoUpdate({ target: appsecOsvCache.key, set: { vulnIds: sql`excluded.vuln_ids`, fetchedAt: sql`excluded.fetched_at` } });
    }
    result.fetched = await fetchMissingVulns(ctx, base, modified);
  } catch (err) {
    result.error = errorMessage(err);
    ctx.log.warn(`appsec: OSV query failed: ${result.error}`);
  }
  return result;
}

/** Downloads records not stored yet, or whose OSV modification time moved past the stored one. */
async function fetchMissingVulns(ctx: Ctx, base: string, modified: Map<string, string>): Promise<number> {
  const ids = [...modified.keys()];
  const need: string[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    const have = await ctx.db.select({ id: appsecVulns.id, modified: appsecVulns.modified, source: appsecVulns.source }).from(appsecVulns).where(inArray(appsecVulns.id, chunk));
    const byId = new Map(have.map((h) => [h.id, h]));
    for (const id of chunk) {
      const h = byId.get(id);
      const m = date(modified.get(id));
      if (!h || (h.source === 'osv' && m && (!h.modified || m.getTime() > h.modified.getTime()))) need.push(id);
    }
  }
  const out: StoredVuln[] = [];
  let next = 0;
  const worker = async () => {
    while (next < need.length) {
      const id = need[next++]!;
      const rec = await getJson(`${base}/v1/vulns/${encodeURIComponent(id)}`);
      const row = rec && osvRecordToRow(rec, 'osv');
      if (row) out.push(row);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, need.length) }, worker));
  await storeVulns(ctx, out);
  return out.length;
}

// ------------------------------------------------------------------------------------------- matching

export interface VulnMatch {
  vuln: typeof appsecVulns.$inferSelect;
  affected: OsvAffected | null;
  fixed: string | null;
  ranges: string[];
}

/**
 * Vulnerabilities affecting each package version: ids OSV returned (online mode) plus local evaluation
 * of stored records for the package (imports, offline mode). Withdrawn records are skipped.
 */
export async function matchPackages(ctx: Ctx, pkgs: PkgRef[], osvIds: Map<string, string[]>): Promise<Map<string, VulnMatch[]>> {
  const out = new Map<string, VulnMatch[]>();
  if (!pkgs.length) return out;
  const names = new Map<string, Set<string>>();
  for (const p of pkgs) {
    if (!names.has(p.ecosystem)) names.set(p.ecosystem, new Set());
    names.get(p.ecosystem)!.add(p.name);
  }
  const candidates = new Map<string, Set<string>>();
  for (const [eco, set] of names) {
    const list = [...set];
    for (let i = 0; i < list.length; i += BATCH) {
      const found = await ctx.db
        .select()
        .from(appsecVulnPackages)
        .where(and(sql`${appsecVulnPackages.ecosystem} = ${eco}`, inArray(appsecVulnPackages.name, list.slice(i, i + BATCH))));
      for (const f of found) {
        const k = `${eco}|${f.name}`;
        if (!candidates.has(k)) candidates.set(k, new Set());
        candidates.get(k)!.add(f.vulnId);
      }
    }
  }
  const allIds = new Set<string>();
  for (const s of candidates.values()) s.forEach((id) => allIds.add(id));
  for (const p of pkgs) (osvIds.get(pkgKey(p)) ?? []).forEach((id) => allIds.add(id));
  const vulns = new Map<string, typeof appsecVulns.$inferSelect>();
  const idList = [...allIds];
  for (let i = 0; i < idList.length; i += BATCH) {
    for (const v of await ctx.db.select().from(appsecVulns).where(inArray(appsecVulns.id, idList.slice(i, i + BATCH)))) vulns.set(v.id, v);
  }
  for (const p of pkgs) {
    const fromOsv = new Set(osvIds.get(pkgKey(p)) ?? []);
    const ids = new Set([...fromOsv, ...(candidates.get(`${p.ecosystem}|${p.name}`) ?? [])]);
    const matches: VulnMatch[] = [];
    for (const id of ids) {
      const v = vulns.get(id);
      if (!v || v.withdrawn) continue;
      const entries = (v.affected as OsvAffected[]).filter((a) => baseEco(a.package?.ecosystem ?? '') === p.ecosystem && normalizeName(p.ecosystem, a.package?.name ?? '') === p.name);
      const hit = entries.find((a) => isAffected(p.ecosystem, p.version, a));
      if (!hit && !fromOsv.has(id)) continue;
      const entry = hit ?? entries[0] ?? null;
      const fixes = entries.map((a) => fixedVersionFor(p.ecosystem, p.version, a)).filter((x): x is string => !!x);
      matches.push({ vuln: v, affected: entry, fixed: fixes.sort(comparatorFor(p.ecosystem))[0] ?? null, ranges: entry ? describeRanges(entry) : [] });
    }
    if (matches.length) out.set(pkgKey(p), matches);
  }
  return out;
}

// --------------------------------------------------------------------------------------------- imports

/** Minimal ZIP reader (stored and deflated entries, no ZIP64) for OSV's all.zip dumps. */
export function readZip(buf: Buffer, filter: (name: string) => boolean = () => true): Array<{ name: string; data: Buffer }> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new Error('ZIP64 archives are not supported; split the dump or import JSON');
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || !filter(name)) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('corrupt zip local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    if (method === 0) out.push({ name, data });
    else if (method === 8) out.push({ name, data: inflateRawSync(data) });
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
  }
  return out;
}

export const MAX_IMPORT_RECORDS = 250_000;

/** Parses an OSV dump: a zip of JSON records, a JSON array, {vulns: [...]}, a single record or JSON lines. */
export function parseOsvDump(input: Buffer | string): unknown[] {
  const buf = typeof input === 'string' ? Buffer.from(input) : input;
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const files = readZip(buf, (n) => n.endsWith('.json'));
    if (files.length > MAX_IMPORT_RECORDS) throw new Error(`the archive has more than ${MAX_IMPORT_RECORDS} records`);
    return files.map((f) => {
      try {
        return JSON.parse(f.data.toString('utf8'));
      } catch {
        throw new Error(`${f.name} is not valid JSON`);
      }
    });
  }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  try {
    const doc = JSON.parse(text) as unknown;
    if (Array.isArray(doc)) return doc;
    const o = asObj(doc);
    if (Array.isArray(o.vulns)) return o.vulns;
    return [doc];
  } catch {
    const out: unknown[] = [];
    for (const [i, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        throw new Error(`line ${i + 1} is not valid JSON`);
      }
      if (out.length > MAX_IMPORT_RECORDS) throw new Error(`more than ${MAX_IMPORT_RECORDS} records`);
    }
    return out;
  }
}

export async function importOsvDump(ctx: Ctx, input: Buffer | string): Promise<{ imported: number; skipped: number }> {
  const records = parseOsvDump(input);
  const rows = records.map((r) => osvRecordToRow(r, 'import')).filter((r): r is StoredVuln => !!r);
  await storeVulns(ctx, rows);
  // An import refreshes the advisory data, so it counts as a sync (the only kind in offline mode).
  if (rows.length) await setOsvState(ctx, { lastSyncAt: new Date().toISOString(), lastError: null });
  return { imported: rows.length, skipped: records.length - rows.length };
}
