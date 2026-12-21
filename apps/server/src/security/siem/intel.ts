// Threat intelligence: indicator lists (IPs, networks, domains), CSV import and log matching.
import { and, asc, eq, gt, ilike, inArray, sql } from 'drizzle-orm';
import { siemIntelIndicators, siemIntelLists } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import type { IntelIndicatorKind, SiemIntelImportResult, SiemIntelIndicator, SiemIntelList, SiemIntelMatch, SiemSeverity } from '../../shared/siem';
import { cidrContains, formatCidr, formatIp, parseCidr, parseIp, type Cidr } from './geo';

export const MAX_INDICATORS_PER_LIST = 100_000;
const MAX_IMPORT_LINES = 50_000;
const CHUNK = 500;

/** Canonical form and kind of an indicator, or an error message. */
export function normalizeIndicator(raw: string): { value: string; kind: IntelIndicatorKind } | { error: string } {
  let s = raw.trim();
  if (!s) return { error: 'empty value' };
  // Defanged indicators from threat reports: 1.2.3[.]4, evil[.]com, hxxp://
  s = s.replace(/\[\.\]|\(\.\)|\{\.\}/g, '.').replace(/^hxxps?:\/\//i, '').replace(/^https?:\/\//i, '');
  if (s.includes('/') && /^[\da-f:.]+\/\d{1,3}$/i.test(s)) {
    const c = parseCidr(s);
    if (!c) return { error: `invalid network "${raw.trim()}"` };
    const width = c.version === 4 ? 32 : 128;
    if (c.prefix === width) return { value: formatIp({ version: c.version, value: c.network }), kind: 'ip' };
    if (c.prefix < (c.version === 4 ? 8 : 16)) return { error: `network "${raw.trim()}" is too broad` };
    return { value: formatCidr(c), kind: 'cidr' };
  }
  const ip = parseIp(s);
  if (ip) return { value: formatIp(ip), kind: 'ip' };
  const host = s.split(/[/:?#]/)[0]!.replace(/\.$/, '').toLowerCase();
  if (host.length <= 253 && /^(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)) {
    return { value: host.replace(/^\*\./, ''), kind: 'domain' };
  }
  return { error: `"${raw.trim().slice(0, 100)}" is not an IP address, network or domain` };
}

/** Splits one CSV line (RFC 4180 quoting). */
export function splitCsvLine(line: string, delimiter = ','): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"' && cur.trim() === '') {
      quoted = true;
      cur = '';
    } else if (ch === delimiter) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

export interface ParsedIndicator {
  line: number;
  value: string;
  kind: IntelIndicatorKind;
  threat: string;
  confidence: number | null;
  description: string;
}

const HEADER_NAMES = new Set(['value', 'indicator', 'ioc', 'ip', 'domain', 'address', 'network', 'cidr']);

/**
 * Parses an indicator list: one indicator per line, optionally followed by threat, confidence
 * (0–100) and description columns. A header row is detected and lets the columns come in any order.
 * Blank lines and lines starting with # are ignored.
 */
export function parseIndicatorCsv(text: string): { items: ParsedIndicator[]; errors: { line: number; message: string }[]; total: number } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const items: ParsedIndicator[] = [];
  const errors: { line: number; message: string }[] = [];
  let total = 0;
  let cols = { value: 0, threat: 1, confidence: 2, description: 3 };
  let delimiter = ',';
  let first = true;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('//')) continue;
    if (first) {
      first = false;
      delimiter = !raw.includes(',') && raw.includes('\t') ? '\t' : !raw.includes(',') && raw.includes(';') ? ';' : ',';
      const cells = splitCsvLine(raw, delimiter).map((c) => c.toLowerCase());
      if (HEADER_NAMES.has(cells[0] ?? '') || cells.some((c) => c === 'threat' || c === 'confidence')) {
        const at = (names: string[], def: number) => {
          const idx = cells.findIndex((c) => names.includes(c));
          return idx >= 0 ? idx : def;
        };
        cols = {
          value: at([...HEADER_NAMES], 0),
          threat: at(['threat', 'type', 'category', 'tag', 'tags', 'malware'], -1),
          confidence: at(['confidence', 'score'], -1),
          description: at(['description', 'comment', 'notes', 'note', 'source'], -1),
        };
        continue;
      }
    }
    total++;
    if (total > MAX_IMPORT_LINES) {
      errors.push({ line: i + 1, message: `only the first ${MAX_IMPORT_LINES} indicators are imported` });
      break;
    }
    const cells = splitCsvLine(raw, delimiter);
    const norm = normalizeIndicator(cells[cols.value] ?? '');
    if ('error' in norm) {
      if (errors.length < 100) errors.push({ line: i + 1, message: norm.error });
      continue;
    }
    const conf = cols.confidence >= 0 ? Number(cells[cols.confidence]) : Number.NaN;
    items.push({
      line: i + 1,
      value: norm.value,
      kind: norm.kind,
      threat: (cols.threat >= 0 ? (cells[cols.threat] ?? '') : '').slice(0, 200),
      confidence: Number.isFinite(conf) && cells[cols.confidence] !== '' ? Math.max(0, Math.min(100, Math.round(conf))) : null,
      description: (cols.description >= 0 ? (cells[cols.description] ?? '') : '').slice(0, 1000),
    });
  }
  return { items, errors, total };
}

// ------------------------------------------------------------------------------------- matching

export interface IndicatorRef {
  value: string;
  kind: IntelIndicatorKind;
  threat: string;
  listId: string;
  listName: string;
  severity: SiemSeverity;
}

/** In-memory index of indicators, built once per evaluation run. */
export class IntelMatcher {
  private ips = new Map<string, IndicatorRef[]>();
  private domains = new Map<string, IndicatorRef[]>();
  private cidrs: { cidr: Cidr; ref: IndicatorRef }[] = [];
  size = 0;

  add(ref: IndicatorRef): void {
    this.size++;
    if (ref.kind === 'cidr') {
      const c = parseCidr(ref.value);
      if (c) this.cidrs.push({ cidr: c, ref });
      return;
    }
    const map = ref.kind === 'ip' ? this.ips : this.domains;
    const list = map.get(ref.value) ?? [];
    list.push(ref);
    map.set(ref.value, list);
  }

  /** Indicators matching a log value: an IP (exact or within a network), a domain, a URL or an e-mail domain. */
  match(raw: string): IndicatorRef[] {
    const s = raw.trim();
    if (!s || s.length > 2000) return [];
    const ip = parseIp(s);
    if (ip) {
      const canonical = formatIp(ip);
      const out = [...(this.ips.get(canonical) ?? [])];
      for (const { cidr, ref } of this.cidrs) if (cidrContains(cidr, ip)) out.push(ref);
      return out;
    }
    let host = s.toLowerCase();
    const scheme = host.indexOf('://');
    if (scheme >= 0) host = host.slice(scheme + 3);
    if (host.includes('@') && !host.includes('/')) host = host.slice(host.lastIndexOf('@') + 1);
    host = host.split(/[/:?#]/)[0]!.replace(/\.$/, '');
    if (!host.includes('.')) return [];
    const hostIp = parseIp(host);
    if (hostIp) return this.match(host);
    const out: IndicatorRef[] = [];
    // The domain and each parent domain (a.evil.com → evil.com).
    for (let d = host; d.includes('.'); d = d.slice(d.indexOf('.') + 1)) out.push(...(this.domains.get(d) ?? []));
    return out;
  }
}

export async function loadIntelMatcher(ctx: Ctx, listIds: string[] = []): Promise<IntelMatcher> {
  const matcher = new IntelMatcher();
  const lists = await ctx.db
    .select({ id: siemIntelLists.id, name: siemIntelLists.name, severity: siemIntelLists.severity })
    .from(siemIntelLists)
    .where(listIds.length ? and(eq(siemIntelLists.enabled, true), inArray(siemIntelLists.id, listIds)) : eq(siemIntelLists.enabled, true));
  for (const list of lists) {
    const res = await ctx.db
      .select({ value: siemIntelIndicators.value, kind: siemIntelIndicators.kind, threat: siemIntelIndicators.threat })
      .from(siemIntelIndicators)
      .where(eq(siemIntelIndicators.listId, list.id))
      .limit(MAX_INDICATORS_PER_LIST);
    for (const r of res) {
      matcher.add({ value: r.value, kind: r.kind as IntelIndicatorKind, threat: r.threat, listId: list.id, listName: list.name, severity: list.severity as SiemSeverity });
    }
  }
  return matcher;
}

export function toIntelMatches(value: string, refs: IndicatorRef[]): SiemIntelMatch[] {
  return refs.map((r) => ({ value, indicator: r.value, kind: r.kind, threat: r.threat, listId: r.listId, listName: r.listName }));
}

/** Matches values against every enabled list (investigator, signal details). */
export async function lookupIntel(ctx: Ctx, values: string[], matcher?: IntelMatcher): Promise<SiemIntelMatch[]> {
  const m = matcher ?? (await loadIntelMatcher(ctx));
  if (m.size === 0) return [];
  const out: SiemIntelMatch[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    for (const match of toIntelMatches(v, m.match(v))) {
      const key = `${match.listId}\u0000${match.indicator}\u0000${v}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(match);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------- lists

export interface IntelListInput {
  name: string;
  description?: string;
  enabled?: boolean;
  severity?: SiemSeverity;
}

export async function listIntelLists(ctx: Ctx): Promise<SiemIntelList[]> {
  const res = await ctx.db
    .select({
      list: siemIntelLists,
      indicators: sql<number>`(select count(*)::int from ${siemIntelIndicators} where ${siemIntelIndicators.listId} = ${siemIntelLists.id})`,
    })
    .from(siemIntelLists)
    .orderBy(asc(siemIntelLists.name));
  return res.map(({ list, indicators }) => toList(list, Number(indicators)));
}

function toList(l: typeof siemIntelLists.$inferSelect, indicators: number): SiemIntelList {
  return {
    id: l.id,
    name: l.name,
    description: l.description,
    enabled: l.enabled,
    severity: l.severity as SiemSeverity,
    indicators,
    createdAt: l.createdAt.toISOString(),
    updatedAt: l.updatedAt.toISOString(),
  };
}

export async function getIntelList(ctx: Ctx, id: string): Promise<SiemIntelList> {
  const all = await listIntelLists(ctx);
  const list = all.find((l) => l.id === id);
  if (!list) throw notFound('Threat intel list');
  return list;
}

export async function createIntelList(ctx: Ctx, input: IntelListInput): Promise<SiemIntelList> {
  const [row] = await ctx.db
    .insert(siemIntelLists)
    .values({ name: input.name, description: input.description ?? '', enabled: input.enabled ?? true, severity: input.severity ?? 'high' })
    .returning();
  return toList(row!, 0);
}

export async function updateIntelList(ctx: Ctx, id: string, input: Partial<IntelListInput>): Promise<SiemIntelList> {
  const set: Partial<typeof siemIntelLists.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.description !== undefined) set.description = input.description;
  if (input.enabled !== undefined) set.enabled = input.enabled;
  if (input.severity !== undefined) set.severity = input.severity;
  const res = await ctx.db.update(siemIntelLists).set(set).where(eq(siemIntelLists.id, id)).returning({ id: siemIntelLists.id });
  if (!res.length) throw notFound('Threat intel list');
  return getIntelList(ctx, id);
}

export async function deleteIntelList(ctx: Ctx, id: string): Promise<void> {
  const res = await ctx.db.delete(siemIntelLists).where(eq(siemIntelLists.id, id)).returning({ id: siemIntelLists.id });
  if (!res.length) throw notFound('Threat intel list');
}

export async function listIndicators(
  ctx: Ctx,
  listId: string,
  opts: { q?: string; limit: number; after?: string | null },
): Promise<{ indicators: SiemIntelIndicator[]; nextCursor: string | null }> {
  const cond = [eq(siemIntelIndicators.listId, listId)];
  if (opts.q) cond.push(ilike(siemIntelIndicators.value, `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`));
  if (opts.after) cond.push(gt(siemIntelIndicators.value, opts.after));
  const res = await ctx.db
    .select()
    .from(siemIntelIndicators)
    .where(and(...cond))
    .orderBy(asc(siemIntelIndicators.value))
    .limit(opts.limit + 1);
  const page = res.slice(0, opts.limit);
  return {
    indicators: page.map((r) => ({
      value: r.value,
      kind: r.kind as IntelIndicatorKind,
      threat: r.threat,
      confidence: r.confidence,
      description: r.description,
      addedAt: r.addedAt.toISOString(),
    })),
    nextCursor: res.length > opts.limit ? (page[page.length - 1]?.value ?? null) : null,
  };
}

async function indicatorCount(ctx: Ctx, listId: string): Promise<number> {
  const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(siemIntelIndicators).where(eq(siemIntelIndicators.listId, listId));
  return Number(row?.n ?? 0);
}

/** Adds or updates indicators. `replace` first removes every indicator of the list. */
export async function importIndicators(ctx: Ctx, listId: string, items: Omit<ParsedIndicator, 'line'>[], opts: { replace?: boolean } = {}): Promise<{ added: number; updated: number }> {
  await getIntelList(ctx, listId);
  const unique = new Map<string, Omit<ParsedIndicator, 'line'>>();
  for (const it of items) unique.set(it.value, it);
  const list = [...unique.values()];
  return ctx.db.transaction(async (tx) => {
    if (opts.replace) await tx.delete(siemIntelIndicators).where(eq(siemIntelIndicators.listId, listId));
    let existing = 0;
    if (!opts.replace) {
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK).map((x) => x.value);
        const [row] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(siemIntelIndicators)
          .where(and(eq(siemIntelIndicators.listId, listId), inArray(siemIntelIndicators.value, chunk)));
        existing += Number(row?.n ?? 0);
      }
    }
    const [countRow] = await tx.select({ n: sql<number>`count(*)::int` }).from(siemIntelIndicators).where(eq(siemIntelIndicators.listId, listId));
    if (Number(countRow?.n ?? 0) - existing + list.length > MAX_INDICATORS_PER_LIST) {
      throw badRequest(`A list holds at most ${MAX_INDICATORS_PER_LIST} indicators`);
    }
    for (let i = 0; i < list.length; i += CHUNK) {
      await tx
        .insert(siemIntelIndicators)
        .values(list.slice(i, i + CHUNK).map((x) => ({ listId, value: x.value, kind: x.kind, threat: x.threat, confidence: x.confidence, description: x.description })))
        .onConflictDoUpdate({
          target: [siemIntelIndicators.listId, siemIntelIndicators.value],
          set: { kind: sql`excluded.kind`, threat: sql`excluded.threat`, confidence: sql`excluded.confidence`, description: sql`excluded.description` },
        });
    }
    await tx.update(siemIntelLists).set({ updatedAt: new Date() }).where(eq(siemIntelLists.id, listId));
    return { added: list.length - existing, updated: existing };
  });
}

export async function importIndicatorCsv(ctx: Ctx, listId: string, csv: string, opts: { replace?: boolean } = {}): Promise<SiemIntelImportResult> {
  const parsed = parseIndicatorCsv(csv);
  const { added, updated } = await importIndicators(ctx, listId, parsed.items, opts);
  return { added, updated, skipped: Math.max(0, parsed.total - added - updated), errors: parsed.errors, total: parsed.total };
}

export async function deleteIndicators(ctx: Ctx, listId: string, values: string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < values.length; i += CHUNK) {
    const res = await ctx.db
      .delete(siemIntelIndicators)
      .where(and(eq(siemIntelIndicators.listId, listId), inArray(siemIntelIndicators.value, values.slice(i, i + CHUNK))))
      .returning({ value: siemIntelIndicators.value });
    n += res.length;
  }
  if (n) await ctx.db.update(siemIntelLists).set({ updatedAt: new Date() }).where(eq(siemIntelLists.id, listId));
  return n;
}

export { indicatorCount };
