// Plumbing shared by the cloud collectors: error capture per API area, bounded concurrency and
// helpers for the normalized shapes rules read.
import { errorMessage } from '../../../lib/util';
import { CloudApiError, type HttpTransport } from '../cloudapi';
import type { CollectedResource } from '../types';

export interface CollectError {
  /** The API area that failed, e.g. `iam`, `s3:acme-logs`, `ec2:eu-west-1`. */
  scope: string;
  message: string;
}

export interface CollectResult {
  resources: CollectedResource[];
  /** Partial failures: the scan still evaluates everything that was collected. */
  errors: CollectError[];
  /** Resource types that could not be fully enumerated: stored resources of these types that were
   * not seen are kept rather than treated as deleted. */
  incompleteTypes: string[];
  /** Provider-side id discovered while collecting (AWS account id, GCP project id…). */
  externalId?: string | null;
}

export class Collection {
  readonly resources: CollectedResource[] = [];
  readonly errors: CollectError[] = [];
  readonly incompleteTypes = new Set<string>();
  constructor(readonly signal?: AbortSignal) {}

  add(r: CollectedResource): CollectedResource {
    this.resources.push(r);
    return r;
  }

  /** Runs one API area; a failure is recorded, `types` are marked incomplete, `onFail` runs, and the
   * scan carries on with the other areas. */
  async section<T>(scope: string, fn: () => Promise<T>, fail?: { types?: string[]; onFail?: () => void }): Promise<T | undefined> {
    this.signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      if (this.signal?.aborted) throw err;
      if (this.errors.length < 200) this.errors.push({ scope, message: errorMessage(err).slice(0, 500) });
      for (const t of fail?.types ?? []) this.incompleteTypes.add(t);
      fail?.onFail?.();
      return undefined;
    }
  }

  result(externalId?: string | null): CollectResult {
    return { resources: this.resources, errors: this.errors, incompleteTypes: [...this.incompleteTypes], externalId };
  }
}

export function markUnknown(r: CollectedResource | undefined, ...paths: string[]): void {
  if (!r) return;
  r.unknown = [...new Set([...(r.unknown ?? []), ...paths])];
}

/** True when a rule reading `path` would see data that could not be collected. */
export const touchesUnknown = (paths: string[], unknown: string[] | undefined): boolean =>
  !!unknown?.length &&
  paths.some((p) => unknown.some((u) => p === u || p.startsWith(`${u}.`) || p.startsWith(`${u}[`) || u.startsWith(`${p}.`)));

/** Maps with at most `limit` calls in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export const WORLD_SOURCES = new Set(['0.0.0.0/0', '::/0', '*', 'internet', 'any', '0.0.0.0']);
export const isWorld = (source: string | null | undefined): boolean => !!source && WORLD_SOURCES.has(source.trim().toLowerCase());

export interface NormalizedIngress {
  name?: string;
  priority?: number;
  protocol: string;
  fromPort: number;
  toPort: number;
  source: string;
  world: boolean;
}

/** Normalizes a protocol name/number: `all` for every protocol, else tcp/udp/icmp/… */
export function normalizeProtocol(p: unknown): string {
  const s = String(p ?? '').trim().toLowerCase();
  if (s === '-1' || s === 'all' || s === '*' || s === '') return 'all';
  if (s === '6') return 'tcp';
  if (s === '17') return 'udp';
  if (s === '1') return 'icmp';
  if (s === '58') return 'icmpv6';
  return s;
}

/** Parses `22`, `1000-2000`, `*` into a port range. */
export function portRange(spec: unknown): [number, number] {
  const s = String(spec ?? '*').trim();
  if (s === '*' || s === '' || s === '0-65535') return [0, 65535];
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(s);
  if (!m) return [0, 65535];
  const from = Number(m[1]);
  return [from, m[2] ? Number(m[2]) : from];
}

/** Ports opened to the internet by normalized ingress rules: numbers, `from-to` ranges or `all`. */
export function worldOpenPorts(ingress: NormalizedIngress[]): Array<number | string> {
  const out: Array<number | string> = [];
  for (const r of ingress) {
    if (!r.world) continue;
    if (r.protocol === 'all' || (r.fromPort <= 0 && r.toPort >= 65535)) out.push('all');
    else out.push(r.fromPort === r.toPort ? r.fromPort : `${r.fromPort}-${r.toPort}`);
  }
  return [...new Set(out)];
}

/** Environment variable names that look like credentials. */
export const SECRET_NAME = /(secret|passw(or)?d|passwd|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|conn(ection)?[_-]?str)/i;

/** True when an env value is a reference to a secret store rather than the secret itself. */
export const isSecretReference = (value: string): boolean =>
  /^(arn:aws:(secretsmanager|ssm):|\{\{resolve:|projects\/[^/]+\/secrets\/|@Microsoft\.KeyVault\(|vault:|\$\{)/i.test(value.trim());

export const toIso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return new Date(v > 1e11 ? v : v * 1000).toISOString();
  const s = String(v).trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (/^(n\/a|no_information|not_supported|none)$/i.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export const latest = (...dates: Array<string | null | undefined>): string | null => {
  let best: string | null = null;
  for (const d of dates) if (d && (!best || Date.parse(d) > Date.parse(best))) best = d;
  return best;
};

export const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === '' ? [] : [String(v)]);

export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const arrOf = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []) as Array<Record<string, unknown>>;

/** JSON over the Google / Azure HTTP transport, with the providers' error envelope and paging. */
export class JsonClient {
  constructor(
    private readonly t: HttpTransport,
    private readonly signal?: AbortSignal,
  ) {}

  async request<T = Record<string, unknown>>(url: string, init?: { method?: 'GET' | 'POST'; body?: string }): Promise<T> {
    this.signal?.throwIfAborted();
    const res = await this.t.fetch(url, init, this.signal);
    let body: Record<string, unknown> = {};
    try {
      body = res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {};
    } catch {
      if (res.status < 400) throw new CloudApiError(`invalid JSON from ${shortUrl(url)}`, res.status);
    }
    if (res.status >= 400) {
      const err = obj(body.error);
      const code = (typeof err.status === 'string' && err.status) || (typeof err.code === 'string' && err.code) || null;
      const message = typeof err.message === 'string' ? err.message : `HTTP ${res.status}`;
      throw new CloudApiError(`${shortUrl(url)}: ${code ? `${code}: ` : ''}${message}`.slice(0, 400), res.status, code);
    }
    return body as T;
  }

  get<T = Record<string, unknown>>(url: string): Promise<T> {
    return this.request<T>(url);
  }

  /** GET that resolves to null on 404. */
  async optional<T = Record<string, unknown>>(url: string): Promise<T | null> {
    try {
      return await this.get<T>(url);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Google list APIs: `items`-style arrays with `nextPageToken` / `pageToken`. */
  async googlePages(url: string, key: string, max = 50): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let token: string | undefined;
    for (let i = 0; i < max; i++) {
      const page = await this.get(token ? `${url}${url.includes('?') ? '&' : '?'}pageToken=${encodeURIComponent(token)}` : url);
      out.push(...arrOf(page[key]));
      token = typeof page.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : undefined;
      if (!token) break;
    }
    return out;
  }

  /** Azure Resource Manager lists: `value` arrays with absolute `nextLink` URLs. */
  async armPages(url: string, max = 50): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let next: string | undefined = url;
    for (let i = 0; i < max && next; i++) {
      const page: Record<string, unknown> = await this.get(next);
      out.push(...arrOf(page.value));
      next = typeof page.nextLink === 'string' && page.nextLink ? page.nextLink : undefined;
    }
    return out;
  }
}

const shortUrl = (url: string) => url.replace(/^https:\/\/[^/]+/, '').split('?')[0]!.slice(0, 160);

export const lastSegment = (v: unknown): string => String(v ?? '').split('/').filter(Boolean).pop() ?? '';

/** Free-mail domains: identities there are personal accounts outside the organization's control. */
export const PERSONAL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'mail.com',
  'yandex.com',
]);
