// Priority (0–100) and SLA deadlines. Runtime context dominates: a reachable high outranks an
// unreachable critical, because code that serves production traffic is what attackers can reach.
import type { CodeSeverity, ProductionContext } from '../../shared/codesec';

const BASE: Record<CodeSeverity, number> = { critical: 70, high: 50, medium: 30, low: 15, info: 5 };

export function priorityOf(severity: CodeSeverity, production: ProductionContext | null | undefined, opts: { inTests?: boolean } = {}): number {
  let p = BASE[severity] ?? 0;
  if (production?.reachable) {
    p += production.matched === 'route' ? 20 : 10;
    if (production.requestsPerDay && production.requestsPerDay > 0) p += Math.min(8, Math.round(Math.log10(production.requestsPerDay + 1) * 2));
    if (production.owner?.onCall.length) p += 2;
  }
  if (opts.inTests) p -= 15;
  return Math.max(0, Math.min(100, p));
}

/** Deadline to fix: first seen + the severity's SLA in days (0 disables it). */
export function slaDue(firstSeenAt: Date, severity: CodeSeverity, sla: Record<CodeSeverity, number>): Date | null {
  const days = sla[severity] ?? 0;
  return days > 0 ? new Date(firstSeenAt.getTime() + days * 86_400_000) : null;
}

/** "41k", "1.2M": compact request counts for summaries. */
export function compactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}
