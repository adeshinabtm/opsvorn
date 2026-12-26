import { cleanTags, clamp, type ImportBuilder, specProblem } from './common';
import { defaultAggregation } from '../../shared/monitorquery';
import { parseFormula, type RangeReducer } from '../../shared/query';
import { type Compare, conditionText, type ResultColumn, type RowCondition } from './columns';
import { FIELDS, type LogCondition } from './logql';
import { degree } from './metric-selector';
import { Untranslatable } from './promparse';
import { type Condition, numText } from './promql';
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

/** The same for tools whose alerts carry tags (`team:shop`) and a severity instead of a receiver. */
export function channelsByTag(tags: string[] | undefined, severity: Severity | undefined, channelMap: Record<string, string> | undefined): string[] {
  const labels = Object.fromEntries((tags ?? []).filter((t) => t.includes(':')).map((t) => [t.slice(0, t.indexOf(':')), t.slice(t.indexOf(':') + 1)]));
  return mappedChannels({ ...(severity ? { severity } : {}), ...labels }, undefined, channelMap ?? {});
}

// ---------------------------------------------------------------- conditions on the numbers of a query

export const OPPOSITE: Record<Compare, Compare> = { '>': '<=', '>=': '<', '<': '>=', '<=': '>', '=': '!=', '!=': '=' };

/** A monitor says when a value is above or below a threshold; "equal to" becomes a distance of zero. */
export function check(column: Pick<ResultColumn, 'queries' | 'formula' | 'reduce' | 'scale'>, op: Compare, value: number, window: number): Check {
  const sources = new Set(column.queries.map((q) => q.source));
  if (sources.size > 1) throw new Untranslatable('it calculates with numbers from different places, such as logs and metrics');
  const type = sources.has('metrics') ? 'metric' : sources.has('spans') ? 'apm' : 'log';
  let { formula } = column;
  const comparator: Check['comparator'] = op === '=' ? '<=' : op === '!=' ? '>' : op;
  let threshold = Number((value / (column.scale ?? 1)).toPrecision(12));
  if ((op === '=' || op === '!=') && threshold !== 0) {
    formula = `abs(${formula ? `(${formula})` : 'a'} ${threshold < 0 ? '+' : '-'} ${numText(Math.abs(threshold))})`;
    threshold = 0;
  }
  const queries = column.queries.map((q, i) => ({ name: queryName(i), ...q }));
  return { type, queries: column.queries, formula, window, aggregation: column.reduce ?? defaultAggregation(type, { queries, formula }), comparator, threshold };
}

/** Rates of counters as the counts themselves, or null when a query is anything else. */
function asCounts(queries: ShownQuery[]): { queries: ShownQuery[]; rate: boolean } | null {
  let rates = 0;
  const out = queries.map((q) => {
    if (q.source !== 'metrics') return (q.measure?.agg ?? 'count') === 'count' ? q : null;
    if (/\.as_count\(\)$|^monotonic_diff\(/.test(q.query)) return q;
    const plain = /^per_second\((monotonic_diff\(.*\))\)$/.exec(q.query)?.[1] ?? (q.query.endsWith('.as_rate()') ? q.query.replace(/\.as_rate\(\)$/, '.as_count()') : null);
    rates++;
    return plain === null ? null : { ...q, query: plain };
  });
  return out.some((q) => !q) || (rates > 0 && rates < out.length) ? null : { queries: out as ShownQuery[], rate: rates > 0 };
}

/** How long values must be over a threshold: all of them for so many seconds, or only one of them. */
interface Steady {
  seconds: number;
  /** Seconds that each value covers. */
  every: number;
  once?: boolean;
}

/** The check for a threshold that the values of several minutes in a row are compared with, one by one. */
export function steadyCheck(column: Parameters<typeof check>[0], op: Compare, value: number, { seconds, every, once }: Steady): Check {
  const c = check(column, op, value, seconds);
  const counts = asCounts(c.queries);
  if (!counts) {
    if (c.type === 'metric') return { ...c, aggregation: c.comparator.startsWith('<') === !once ? 'max' : 'min' };
    return once ? { ...c, window: every } : c;
  }
  if (once) return { ...c, window: every };
  if (c.formula && degree(parseFormula(c.formula)) !== 1) return c;
  // Counts are added up, so the number in one value becomes one for all of them.
  const times = /^a \* ([\d.]+)$/.exec(c.formula ?? '')?.[1];
  const threshold = Number(((c.threshold * (counts.rate ? seconds : Math.max(1, seconds / every))) / Number(times ?? 1)).toPrecision(12));
  return { ...c, queries: counts.queries, formula: times ? undefined : c.formula, aggregation: 'sum', threshold };
}

const weight = (c: RowCondition[number]) => (c.column.formula ? 2 : c.column.queries.some((q) => q.measure?.agg !== 'count') ? 1 : 0);

/** The checks for conditions that must all be true, of which a monitor can have one. */
export function conditionChecks(all: RowCondition[], window: number, todos: Set<string>): Check[] {
  const score = (any: RowCondition) => Math.max(...any.map(weight));
  const main = all.reduce((best, any) => (score(any) >= score(best) ? any : best));
  for (const other of all) {
    if (other !== main) todos.add(`The alert also required ${other.map(conditionText).join(' or ')}: make a second monitor for that and combine the two in a composite monitor`);
  }
  return main.map((c) => check(c.column, c.op, c.value, window));
}
