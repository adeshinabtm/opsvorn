import type { ChangeEvent } from '@shared/insights';
import type { LogEntry } from '@shared/logs';
import type { DemoSearchData } from '@shared/demo-search';
import type { AlertDetail } from '@shared/alerts';

export const AT = 1798236727484;
const ago = (minutes: number) => AT - minutes * 60_000;
const iso = (minutes: number) => new Date(ago(minutes)).toISOString();

const alert = (id: number, summary: string, status: AlertDetail['status'], severity: AlertDetail['severity'], service: 'checkout' | 'payments', minutes: number): AlertDetail => ({
  id, serviceId: service === 'checkout' ? 'service-checkout' : 'service-payments', monitorId: `monitor-${service}`,
  dedupKey: `fixture-${id}`, summary, details: `Fixture detail for ${service}`, severity, source: 'monitor', status,
  escalationStep: 0, escalationLoops: 0, nextEscalationAt: null, acknowledgedBy: null, acknowledgedAt: status === 'resolved' ? iso(minutes - 1) : null,
  resolvedBy: null, resolvedAt: status === 'resolved' ? iso(minutes - 2) : null, dedupCount: 1, lastEventAt: iso(minutes),
  meta: { env: 'prod' }, createdAt: iso(minutes), updatedAt: iso(minutes), serviceName: service === 'checkout' ? 'Checkout API' : 'Payments',
  monitorName: `${service} monitor`, acknowledgedByName: null, resolvedByName: null, escalation: null, logs: [], notifications: [],
});

const log = (id: string, service: string, status: LogEntry['status'], message: string, minutes: number): LogEntry => ({
  id, timestamp: iso(minutes), status, service, host: `${service}-1`, source: 'app', env: 'prod', message,
  attributes: { http: { status_code: status === 'error' ? 500 : 200 } }, tags: { team: service === 'checkout' ? 'storefront' : 'platform' },
  traceId: `trace-${id}`, spanId: `span-${id}`, fingerprint: `fp-${id}`,
});

const event = (id: string, kind: ChangeEvent['kind'], title: string, service: string, minutes: number): ChangeEvent => ({
  id, ts: ago(minutes), kind, title, text: `Fixture event for ${service}`, service, env: 'prod', version: '2.15.0', tags: { team: service },
  source: 'api', url: null, author: 'Opsvorn', aggregationKey: null, alertType: 'info', priority: 'normal', host: null, meta: {}, createdAt: ago(minutes),
});

export const corpus: DemoSearchData = {
  alerts: [
    alert(1, 'Checkout API p99 latency: 863 ms > 800 ms', 'triggered', 'warning', 'checkout', 2),
    alert(2, 'Checkout request timeout', 'resolved', 'critical', 'checkout', 3),
    alert(3, 'Payments gateway failure', 'triggered', 'critical', 'payments', 4),
  ],
  logs: [
    log('4', 'checkout', 'error', 'Checkout request timeout after 5000ms', 2),
    log('3', 'checkout', 'warn', 'Checkout retrying request', 3),
    log('2', 'payments', 'error', 'Payments gateway timeout', 4),
    log('1', 'search', 'info', 'Indexed product catalog', 5),
  ],
  events: [
    event('00000000-0000-4000-8000-000000000004', 'deployment', 'Deployed checkout 2.15.0', 'checkout', 2),
    event('00000000-0000-4000-8000-000000000003', 'config', 'Updated payments configuration', 'payments', 3),
    event('00000000-0000-4000-8000-000000000002', 'deployment', 'Deploy search indexer 1.2.0', 'search', 4),
    event('00000000-0000-4000-8000-000000000001', 'custom', 'Checkout cache warmed', 'checkout', 5),
  ],
  ranges: { logs: { from: ago(24 * 60), to: AT + 1 }, events: { from: ago(24 * 60), to: AT + 1 } },
};
