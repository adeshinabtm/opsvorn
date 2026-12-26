import {
  describeMonitorCondition,
  evaluatedQueries,
  isQueryMonitorType,
  type ErrorTrackingMonitorConfig,
  type ErrorTrigger,
  type QueryMonitorConfig,
} from '@shared/monitorquery';
import { protocolTarget } from '@shared/protocols';
import type { NamedQuery } from '@shared/query';
import { mobileDeviceLabel } from '@shared/mobiletest';
import type { Monitor } from '../../lib/types';
import { mobileDevicesOf, mobilePlatformOf } from '../synthetics/mobile';

function hostOf(url: unknown): string {
  if (typeof url !== 'string' || !url) return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A logs or spans query in words: `count of logs "status:error" by service`. */
function searchQueryText(q: NamedQuery): string {
  const m = q.measure ?? { agg: 'count' };
  const measure = m.field ? `${m.agg}(${m.field})` : m.agg;
  const search = q.query.trim() ? ` "${q.query.trim()}"` : '';
  const by = q.groupBy?.length ? ` by ${q.groupBy.join(', ')}` : '';
  return `${measure} of ${q.source}${search}${by}`;
}

/** What a metric, log or APM monitor evaluates: its query, or its formula with the queries filled in. */
export function telemetryQueryText(c: Pick<QueryMonitorConfig, 'queries' | 'formula'>): string {
  const queries = Array.isArray(c.queries) ? c.queries : [];
  const text = (q: NamedQuery) => (q.source === 'metrics' ? q.query.trim() : searchQueryText(q));
  const formula = c.formula?.trim();
  if (!formula) {
    const q = evaluatedQueries(c)[0] ?? queries[0];
    return q ? text(q) : '';
  }
  const byName = new Map(queries.map((q) => [q.name, q]));
  return formula.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (name) => {
    const q = byName.get(name);
    return q ? (q.source === 'metrics' ? text(q) : `(${text(q)})`) : name;
  });
}

const ERROR_TARGETS: Record<ErrorTrigger, string> = { new_issue: 'New issues', regression: 'Regressed issues', high_impact: 'High-impact issues' };

/** Short human description of what a monitor checks, e.g. its URL, host:port or query. */
export function monitorTarget(m: Pick<Monitor, 'type' | 'config'>, nameOf?: (monitorId: string) => string | undefined): string {
  const c = (m.config ?? {}) as Record<string, any>;
  if (isQueryMonitorType(m.type)) return telemetryQueryText(c as QueryMonitorConfig);
  switch (m.type) {
    case 'error_tracking': {
      const e = c as ErrorTrackingMonitorConfig;
      return `${ERROR_TARGETS[e.trigger] ?? 'Error issues'}${e.query?.trim() ? ` · ${e.query.trim()}` : ''}`;
    }
    case 'composite': {
      const text = describeMonitorCondition('composite', c, nameOf);
      return text ? `When ${text}` : '';
    }
    case 'http':
      return String(c.url ?? '');
    case 'tcp':
      return c.host ? `${c.host}:${c.port ?? ''}` : '';
    case 'dns':
      return c.hostname ? `${c.recordType ?? 'A'} ${c.hostname}` : '';
    case 'ping':
      return String(c.host ?? '');
    case 'tls':
      return c.host ? `${c.host}${c.port && c.port !== 443 ? `:${c.port}` : ''}` : '';
    case 'heartbeat':
      return 'Push heartbeat';
    case 'plugin':
      return String(c.url || c.host || (c.pluginId ? `${c.pluginId} · ${c.checkType ?? ''}` : ''));
    case 'api': {
      const steps: Array<{ url?: string }> = Array.isArray(c.steps) ? c.steps : [];
      if (!steps.length) return '';
      const host = hostOf(steps[0]?.url);
      return `${steps.length} step${steps.length === 1 ? '' : 's'}${host ? ` · ${host}` : ''}`;
    }
    case 'browser': {
      if (typeof c.script === 'string' && c.script.trim()) return 'Scripted journey';
      const steps: Array<{ action?: string; value?: string; selector?: string }> = Array.isArray(c.steps) ? c.steps : [];
      const goto = steps.find((s) => s.action === 'goto');
      const url = goto?.value || goto?.selector;
      return url ? `${hostOf(url)} · ${steps.length} step${steps.length === 1 ? '' : 's'}` : `${steps.length} steps`;
    }
    case 'mobile': {
      const platform = mobilePlatformOf(c);
      const devices = mobileDevicesOf(c);
      return [platform === 'android' ? 'Android' : platform === 'ios' ? 'iOS' : 'Mobile', typeof c.appId === 'string' ? c.appId : '', devices.length ? devices.map((d) => mobileDeviceLabel(d)).join(', ') : ''].filter(Boolean).join(' · ');
    }
    default:
      return protocolTarget(m.type, c);
  }
}

/** Triggers a browser download of a text file. */
export function downloadText(filename: string, text: string, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
