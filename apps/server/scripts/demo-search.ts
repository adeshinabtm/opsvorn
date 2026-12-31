import type { DemoSearchData } from '../src/shared/demo-search';
import type { AlertDetail } from '../src/shared/alerts';
import type { ChangeEvent } from '../src/shared/insights';
import type { LogEntry } from '../src/shared/logs';

const DAY = 86_400_000;
const ALERT_PAGE = 200;
const SAMPLE = 1000;
const TARGETED = 250;

type Request = (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>;

const object = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label} response`);
  return value as Record<string, unknown>;
};

const list = <T>(value: unknown, label: string): T[] => {
  if (!Array.isArray(value)) throw new Error(`Invalid ${label} response`);
  return value as T[];
};

const unique = <T extends { id: string | number }>(rows: T[]): T[] => {
  const seen = new Set<string | number>();
  return rows.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
};

async function batches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  for (let i = 0; i < items.length; i += size) result.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return result;
}

/** Read-only requests that make arbitrary static-demo searches complete for alerts and bounded for logs/events. */
export async function captureDemoSearch(request: Request, at: number): Promise<DemoSearchData> {
  if (!Number.isFinite(at)) throw new Error('The frozen demo time is invalid');
  const alerts: AlertDetail[] = [];
  let total = Infinity;
  for (let offset = 0; offset < total; offset += ALERT_PAGE) {
    const page = object(await request('GET', `/api/v1/alerts?status=all&limit=${ALERT_PAGE}&offset=${offset}`), 'alerts');
    const items = list<{ id: number }>(page.items, 'alert items');
    if (typeof page.total !== 'number' || !Number.isInteger(page.total) || page.total < 0) throw new Error('Invalid alert total');
    total = page.total;
    if (!items.length && offset < total) throw new Error(`Alert recording stopped at ${offset} of ${total}`);
    const details = await batches(items, 8, async (item) => {
      const detail = object(await request('GET', `/api/v1/alerts/${item.id}`), `alert ${item.id}`);
      if (detail.id !== item.id) throw new Error(`Alert ${item.id} returned a different id`);
      return detail as unknown as AlertDetail;
    });
    alerts.push(...details);
  }
  if (unique(alerts).length !== total) throw new Error(`Recorded ${unique(alerts).length} of ${total} alerts`);

  const from = at - 7 * DAY;
  const to = at + 1;
  const logs: LogEntry[] = [];
  for (const [i, query] of ['', '*timeout*', '*checkout*', 'service:checkout', 'service:checkout status:error', 'status:error'].entries()) {
    const page = object(await request('POST', '/api/v1/logs/search', { query, from, to, limit: i === 0 ? SAMPLE : TARGETED, sort: 'desc' }), `logs "${query}"`);
    logs.push(...list<LogEntry>(page.logs, 'log rows'));
  }
  const events: ChangeEvent[] = [];
  for (const [i, q] of ['', '*deploy*', 'service:checkout'].entries()) {
    const params = new URLSearchParams({ from: String(from), to: String(to), limit: String(i === 0 ? SAMPLE : TARGETED) });
    if (q) params.set('q', q);
    const page = object(await request('GET', `/api/v1/events?${params}`), `events "${q}"`);
    events.push(...list<ChangeEvent>(page.events, 'event rows'));
  }
  return { alerts: unique(alerts), logs: unique(logs), events: unique(events), ranges: { logs: { from, to }, events: { from, to } } };
}
