// Autofix metrics (how many problems became patches, pull requests and merged fixes, and how quickly)
// and the overview the Autofix pages open with.

import { count, eq, gte } from 'drizzle-orm';
import { getAiSettings, resolveProvider } from '../assistant/settings';
import { autofixConnections, autofixSessions } from '../db/schema';
import type { Ctx } from '../engine/context';
import { AUTOFIX_SOURCE_LABELS, AUTOFIX_SOURCES, type AutofixMetrics, type AutofixMetricsRow, type AutofixOverview, type AutofixProviderRef } from '../shared/autofix';
import { getPolicy } from './connections';
import { sourceAvailable } from './sources';

const DAY = 86_400_000;

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export async function autofixMetrics(ctx: Pick<Ctx, 'db'>, days: number, now = new Date()): Promise<AutofixMetrics> {
  const s = autofixSessions;
  const since = new Date(now.getTime() - days * DAY);
  const rows = await ctx.db
    .select({
      source: s.source,
      fixer: s.fixer,
      status: s.status,
      ciState: s.ciState,
      createdAt: s.createdAt,
      prOpenedAt: s.prOpenedAt,
      mergedAt: s.mergedAt,
      revertedAt: s.revertedAt,
    })
    .from(s)
    .where(gte(s.createdAt, since))
    .limit(10_000);

  const groups = (key: (r: (typeof rows)[number]) => string | null): AutofixMetricsRow[] => {
    const m = new Map<string, AutofixMetricsRow>();
    for (const r of rows) {
      const k = key(r);
      if (!k) continue;
      const g = m.get(k) ?? { key: k, sessions: 0, patched: 0, opened: 0, merged: 0 };
      g.sessions++;
      if (r.fixer) g.patched++;
      if (r.prOpenedAt) g.opened++;
      if (r.mergedAt) g.merged++;
      m.set(k, g);
    }
    return [...m.values()].sort((a, b) => b.sessions - a.sessions || a.key.localeCompare(b.key));
  };

  const daily = new Map<string, { day: string; sessions: number; opened: number; merged: number }>();
  for (let t = Math.max(since.getTime(), now.getTime() - (days - 1) * DAY); t <= now.getTime(); t += DAY) {
    const day = dayOf(new Date(t));
    daily.set(day, { day, sessions: 0, opened: 0, merged: 0 });
  }
  const bump = (d: Date | null, k: 'sessions' | 'opened' | 'merged') => {
    const e = d ? daily.get(dayOf(d)) : undefined;
    if (e) e[k]++;
  };

  let merged = 0;
  let closed = 0;
  const toPr: number[] = [];
  const toMerge: number[] = [];
  for (const r of rows) {
    bump(r.createdAt, 'sessions');
    bump(r.prOpenedAt, 'opened');
    bump(r.mergedAt, 'merged');
    if (r.prOpenedAt) toPr.push(r.prOpenedAt.getTime() - r.createdAt.getTime());
    if (r.mergedAt) {
      merged++;
      if (r.prOpenedAt) toMerge.push(r.mergedAt.getTime() - r.prOpenedAt.getTime());
    } else if (r.status === 'closed') closed++;
  }

  return {
    days,
    sessions: rows.length,
    patched: rows.filter((r) => r.fixer).length,
    suggested: rows.filter((r) => r.status === 'suggested').length,
    failed: rows.filter((r) => r.status === 'failed').length,
    opened: rows.filter((r) => r.prOpenedAt).length,
    merged,
    closed,
    reverted: rows.filter((r) => r.revertedAt).length,
    ciPassed: rows.filter((r) => r.ciState === 'passed').length,
    ciFailed: rows.filter((r) => r.ciState === 'failed').length,
    acceptanceRate: merged + closed ? merged / (merged + closed) : null,
    medianToPrMs: median(toPr),
    medianToMergeMs: median(toMerge),
    bySource: groups((r) => r.source),
    byFixer: groups((r) => r.fixer),
    daily: [...daily.values()],
  };
}

export async function autofixOverview(ctx: Ctx): Promise<AutofixOverview> {
  const policy = await getPolicy(ctx);
  const [c] = await ctx.db.select({ n: count() }).from(autofixConnections).where(eq(autofixConnections.enabled, true));
  let model: AutofixProviderRef | null = null;
  if (policy.useModel) {
    const settings = await getAiSettings(ctx);
    if (settings.enabled) {
      const p = await resolveProvider(ctx, 'investigations', policy.providerId, settings).catch(() => null);
      if (p && p.kind !== 'demo') model = { id: p.ref.id, name: p.ref.name, kind: p.ref.kind, ...(p.ref.model ? { model: p.ref.model } : {}) };
    }
  }
  return {
    policy,
    connections: Number(c?.n ?? 0),
    model,
    sources: AUTOFIX_SOURCES.map((source) => ({ source, label: AUTOFIX_SOURCE_LABELS[source], available: sourceAvailable(source), enabled: policy.sources.includes(source) })),
  };
}
