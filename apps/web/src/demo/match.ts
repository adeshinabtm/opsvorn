// How a request finds its recorded answer. Shared by the recorder (apps/server/scripts/record-demo.ts) and the replay.

/** Questions asked with POST; every other write changes something. */
const READS =
  /\/(search|query|aggregate|facets|preview|validate|estimate|explain|render|analyze|diff|series|plan|funnels|persons|why|insights|paths|retention|experiments|evaluate|backtest)$|\/analytics\/events$|\/(appsec|sensitive-data)\/rules\/test$|\/cost\/values$|\/dashboards\/widget-data$|\/explorer\/queries\/[^/]+\/run$|\/llm\/(models|overview|templates|prices\/match)$|\/logs\/(histogram|patterns)$|\/paging\/simulate$|\/pipelines\/test$|\/profiles\/flamegraph$|\/sensitive-data\/scan$/;
const NOT_READS = /\/insights\/analyze$|\/scorecards\/evaluate$|\/monitors\/[^/]+\/evaluate$|\/budgets\/.*evaluate$/;

export const isRead = (method: string, path: string) => method === 'GET' || (method === 'POST' && READS.test(path) && !NOT_READS.test(path));

/** Whether an address is answered by the server; everything else is a file. */
export const isServer = (path: string) => /^\/(api|v2|share\/api)\//.test(path);

/** What the recording calls the server it came from. */
export const EXAMPLE = 'https://opsvorn.example.com';

/** A request without the parts that may differ from the recorded one, and those parts. */
export interface Question {
  key: string;
  /** Points in time, in milliseconds. */
  times: number[];
  /** Widths, steps and other numbers that follow from the size of the window. */
  sizes: number[];
}

const TIME_ZONE = /^(tz|timezone|timeZone)$/;
const SIZE = /^(width|points|maxPoints|max_points|maxDataPoints|step|stepMs|interval|intervalMs|bucket|bucketMs|buckets|bins|resolution|rollup|bucketSeconds)$/;
const ISO = /^\d{4}-\d\d-\d\d([T ][\d:.]+(Z|[+-]\d\d:?\d\d)?)?$/;

function timeOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{10,13}$/.test(value) ? Number(value) : NaN;
  if (n >= 1.5e12 && n < 2.2e12) return n;
  if (n >= 1.5e9 && n < 2.2e9) return n * 1000;
  return typeof value === 'string' && ISO.test(value) ? Date.parse(value) || null : null;
}

export function question(method: string, url: string, body?: string | null): Question {
  const times: number[] = [];
  const sizes: number[] = [];
  const strip = (name: string, value: unknown): unknown => {
    if (TIME_ZONE.test(name)) return '';
    const time = timeOf(value);
    if (time !== null) {
      times.push(time);
      return '@';
    }
    if (SIZE.test(name) && value !== '' && Number.isFinite(Number(value))) {
      sizes.push(Number(value));
      return '#';
    }
    if (Array.isArray(value)) return value.map((v) => strip(name, v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, strip(k, v)]));
    return value;
  };
  const [path, query = ''] = url.split('?', 2) as [string, string?];
  const params = [...new URLSearchParams(query)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let key = `${method} ${path}`;
  if (params.length) key += `?${params.map(([k, v]) => `${k}=${String(strip(k, v))}`).join('&')}`;
  if (body) {
    let json: unknown = body;
    try {
      json = JSON.parse(body);
    } catch {
      // Compared as it is.
    }
    key += ` ${JSON.stringify(strip('', json))}`;
  }
  return { key, times, sizes };
}

const HOUR = 3_600_000;
const spanOf = (times: number[]) => Math.max(...times) - Math.min(...times);

/** How far a recorded question is from the asked one; null when its answer would mislead. */
export function distance(asked: Question, recorded: Pick<Question, 'times' | 'sizes'>): number | null {
  if (asked.times.length !== recorded.times.length || asked.sizes.length !== recorded.sizes.length) return null;
  let total = 0;
  if (asked.times.length) {
    const shift = Math.max(...asked.times.map((t, i) => Math.abs(t - recorded.times[i]!)));
    const [a, b] = [spanOf(asked.times), spanOf(recorded.times)];
    if (shift > 36 * HOUR || Math.max(a, b) > 1.5 * Math.min(a, b) + 60_000) return null;
    total += shift / HOUR;
  }
  asked.sizes.forEach((n, i) => (total += Math.abs(Math.log((n + 1) / (recorded.sizes[i]! + 1)))));
  return total;
}
