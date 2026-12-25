import { cleanTags, clamp, type ImportBuilder, specProblem } from './common';
import { defaultAggregation } from '../../shared/monitorquery';
import type { RangeReducer } from '../../shared/query';
import { FIELDS, type LogCondition } from './logql';
import type { Condition } from './promql';
import { isGrouped, queryName, type ShownQuery } from './widgets';

export type Severity = 'critical' | 'high' | 'warning' | 'info';

const SEVERITIES: Record<string, Severity> = {
  critical: 'critical', crit: 'critical', page: 'critical', emergency: 'critical', fatal: 'critical', disaster: 'critical', p1: 'critical', sev1: 'critical',
  error: 'high', high: 'high', major: 'high', urgent: 'high', p2: 'high', sev2: 'high',
  warning: 'warning', warn: 'warning', medium: 'warning', minor: 'warning', ticket: 'warning', p3: 'warning', sev3: 'warning',
  info: 'info', informational: 'info', information: 'info', notice: 'info', none: 'info', low: 'info', p4: 'info', p5: 'info',
};

export const severityOf = (text: string | undefined): Severity | undefined => (text ? SEVERITIES[text.trim().toLowerCase()] : undefined);

/** One threshold on one query, or on a formula over several, which becomes one monitor. */
export interface Check {
  type: 'metric' | 'log' | 'apm' | 'event';
  queries: ShownQuery[];
  formula?: string;
  window: number;
  aggregation: RangeReducer;
  comparator: '>' | '>=' | '<' | '<=';
  threshold: number;
  warning?: number;
  /** The value at which the alert ends, when it isn't the threshold. */
  recovery?: number;
  detection?: Record<string, unknown>;
  /** The alert is about data that stops arriving. */
  missing?: boolean;
}

export interface MonitorDraft {
  name: string;
  severity?: Severity;
  tags?: string[];
  channels?: string[];
  message?: string;
  enabled?: boolean;
  noData?: 'alert' | 'warn' | 'resolve' | 'last';
  forSeconds?: number;
  renotifyMinutes?: number;
  from: string;
}

const DAY = 86_400;

/** Alert names are often one word in capitals: `HighErrorRate` becomes `high-error-rate`. */
const idOf = (name: string) => (/\s/.test(name) ? name : name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2'));

export function addMonitors(b: ImportBuilder, draft: MonitorDraft, checks: Check[], todos: Set<string>): void {
  const base = (draft.name.trim() || 'Imported alert').slice(0, 180);
  checks.forEach((c, i) => {
    const name = checks.length > 1 ? `${base} (${i + 1} of ${checks.length})` : base;
    const afterSeconds = clamp(Math.max(draft.forSeconds ?? 0, 300), 0, 7 * DAY);
    const spec = {
      name,
      type: c.type,
      enabled: draft.enabled === false ? false : undefined,
      severity: draft.severity,
      renotifyMinutes: draft.renotifyMinutes ? clamp(Math.round(draft.renotifyMinutes), 1, 10_080) : undefined,
      tags: cleanTags(draft.tags ?? []),
      channels: draft.channels?.length ? draft.channels : undefined,
      config: {
        queries: c.queries.map((q, j) => ({ name: queryName(j), ...q })),
        formula: c.formula,
        window: Math.round(clamp(c.window, 60, 2 * DAY)),
        aggregation: c.aggregation,
        comparator: c.comparator,
        thresholds: { critical: c.threshold, warning: c.warning, criticalRecovery: c.recovery },
        detection: c.detection,
        noData: c.missing ? { action: 'alert', afterSeconds } : draft.noData ? { action: draft.noData, afterSeconds } : undefined,
        multiAlert: isGrouped({ queries: c.queries }) || undefined,
        notifyOnWarn: c.warning !== undefined || undefined,
        message: draft.message?.trim().slice(0, 5000) || undefined,
      },
    };
    const problem = specProblem('Monitor', spec);
    if (problem) return b.skip(`${problem.replace(/\.$/, '')}. Query: ${c.queries.map((q) => q.query).join(' ; ')}`, name, 'Monitor');
    b.add('Monitor', b.name('Monitor', idOf(name)), spec, { todos: [...todos], from: draft.from });
  });
}

export const metricCheck = (c: Condition): Check => ({
  type: 'metric',
  queries: [{ source: 'metrics', query: c.query }],
  window: c.window,
  aggregation: c.aggregation,
  comparator: c.comparator,
  threshold: c.threshold,
  detection: c.forecast ? { mode: 'forecast', ...c.forecast } : undefined,
  missing: c.absent,
});

export function logCheck(c: LogCondition): Check {
  const queries = c.queries.map(({ query, groupBy, measure }, i) => ({ name: queryName(i), source: 'logs' as const, query, groupBy, measure }));
  return {
    type: 'log',
    queries,
    formula: c.formula,
    window: c.window,
    aggregation: defaultAggregation('log', { queries, formula: c.formula }),
    comparator: c.comparator,
    threshold: c.threshold,
  };
}

// ---------------------------------------------------------------- Prometheus and Grafana templates

const LABEL_IN_TEMPLATE = /(?:\$labels|\.Labels)\.(\w+)|index\s+(?:\$labels|\.Labels)\s+["`]([^"`]+)["`]/g;

/** The labels that templates read, which the monitor has to group by. */
export function templateLabels(texts: string[]): string[] {
  const out = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(LABEL_IN_TEMPLATE)) out.add((m[1] ?? m[2])!);
  out.delete('alertname');
  return [...out];
}

/** `{{ $labels.pod }}` and `{{ $value | humanize }}` as Opsvorn's message variables. */
export function convertTemplate(text: string, logs: boolean, todos: Set<string>): string {
  let dropped = false;
  const out = text.replace(/\{\{-?\s*([\s\S]*?)\s*-?\}\}/g, (_all, inner: string) => {
    if (!/^(if|else|end|with|range|define|template|block|\$\w+\s*:?=)\b|\bquery\b/.test(inner)) {
      const label = new RegExp(LABEL_IN_TEMPLATE.source).exec(inner);
      const key = label?.[1] ?? label?.[2];
      if (key) return `{{group.${(logs && FIELDS[key]) || key}}}`;
      if (/\$values?\b|\.Values?\b/.test(inner)) return '{{value}}';
      const literal = /^["`]([\s\S]*)["`]$/.exec(inner);
      if (literal) return literal[1]!;
    }
    dropped = true;
    return '';
  });
  if (dropped) todos.add('The message used template functions that have no equivalent: check its wording');
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The channels mapped to an alert's labels (`team=payments` or `team:payments`), its receiver, or `default`. */
export function mappedChannels(labels: Record<string, string>, receiver: string | undefined, channelMap: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const [from, channel] of Object.entries(channelMap)) {
    const m = /^([\w.-]+)\s*[=:]\s*(.+)$/.exec(from);
    if (from === receiver || (m && labels[m[1]!] === m[2]!.replace(/^"(.*)"$/, '$1'))) out.add(channel);
  }
  if (!out.size && channelMap.default) out.add(channelMap.default);
  return [...out];
}
