import { isObject, str } from './common';
import { isLogQL } from './prometheus';
import { RANGE_SECONDS, Untranslatable } from './promparse';

/** What Grafana's dashboards and alert rules share: data sources, calculations and variables in queries. */

type Json = Record<string, unknown>;

export const obj = (v: unknown): Json => (isObject(v) ? v : {});

export type Reducer = 'avg' | 'sum' | 'min' | 'max' | 'last';
export const CALCS: Record<string, Reducer> = {
  last: 'last', lastnotnull: 'last', current: 'last', first: 'last', mean: 'avg', avg: 'avg', max: 'max', min: 'min', sum: 'sum', total: 'sum',
};

const PROMETHEUS = /prometheus|victoriametrics-metrics|mimir|thanos|cortex/;
const NAMES: Record<string, string> = {
  elasticsearch: 'Elasticsearch', influxdb: 'InfluxDB', cloudwatch: 'CloudWatch', postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', graphite: 'Graphite',
  opentsdb: 'OpenTSDB', tempo: 'Tempo', jaeger: 'Jaeger', zipkin: 'Zipkin', stackdriver: 'Google Cloud Monitoring', 'grafana-testdata-datasource': "Grafana's test data",
  testdata: "Grafana's test data", datasource: 'another panel', '-- Dashboard --': 'another panel', 'grafana-azure-monitor-datasource': 'Azure Monitor', 'grafana-bigquery-datasource': 'BigQuery',
};

/** The language of a data source type; only Prometheus and Loki have one we read. */
export function languageOf(type: string, expr: string): 'promql' | 'logql' {
  if (type === 'loki') return 'logql';
  if (PROMETHEUS.test(type)) return 'promql';
  if (type) throw new Untranslatable(`it reads from ${NAMES[type] ?? type}`);
  if (!expr.trim()) throw new Untranslatable('it reads from a source other than Prometheus or Loki');
  return isLogQL(expr) ? 'logql' : 'promql';
}

const VARIABLE = /\$\{(\w+)(?:[.:][^}]*)?\}|\[\[(\w+)(?::[^\]]*)?\]\]|\$(\w+)/;
const AT = new RegExp(VARIABLE.source, 'y');

/** Grafana's own variables. */
export function macro(name: string): string | null {
  if (name === '__rate_interval' || name === '__interval' || name === '__auto') return '5m';
  if (name === '__interval_ms') return '300000';
  if (name === '__range') return `${RANGE_SECONDS / 86_400}d`;
  if (name === '__range_s') return String(RANGE_SECONDS);
  if (name === '__range_ms') return String(RANGE_SECONDS * 1000);
  return null;
}

/** Replaces the variables of a query, telling those inside strings from the others, and drops comments. */
export function interpolate(text: string, valueOf: (name: string, inString: boolean) => string | null): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (quote && quote !== '`' && c === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (!quote && c === '#') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === '$' || c === '[') {
      AT.lastIndex = i;
      const m = AT.exec(text);
      const value = m && valueOf(m[1] ?? m[2] ?? m[3]!, quote !== '');
      if (m && value !== null) {
        out += value;
        i += m[0].length;
        continue;
      }
    }
    if (c === quote) quote = '';
    else if (!quote && /["'`]/.test(c)) quote = c;
    out += c;
    i++;
  }
  return out;
}

/** Replaces the variables of a title or text. */
export const replaceVariables = (text: string, valueOf: (name: string) => string | null): string =>
  text.replace(new RegExp(VARIABLE.source, 'g'), (all: string, a?: string, b?: string, c?: string) => valueOf(a ?? b ?? c ?? '') ?? all);

export const datasourceName = (text: string): string | undefined => /^(?:\$\{?|\[\[)(\w+)/.exec(text)?.[1];
export const datasourceType = (ds: unknown): string => {
  const type = isObject(ds) ? str(ds.type) : '';
  return type.startsWith('$') ? '' : type;
};
