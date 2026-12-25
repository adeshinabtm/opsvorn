// Types for Opsvorn plugins: `const { definePlugin } = require('@opsvorn/plugin-sdk')`.
// Plugin code runs in a sandbox (a worker thread and a separate V8 context): there is no Node.js
// API, no `require` other than this SDK, and no direct network access. Everything goes through the
// capability-gated `ctx` (or the global `opsvorn`), limited by the manifest's permissions.

declare module '@opsvorn/plugin-sdk' {
  // ------------------------------------------------------------------ host API

  export interface Logger {
    debug(message: string, attributes?: Record<string, unknown>): void;
    info(message: string, attributes?: Record<string, unknown>): void;
    warn(message: string, attributes?: Record<string, unknown>): void;
    error(message: string, attributes?: Record<string, unknown>): void;
  }

  export interface FetchOptions {
    method?: string;
    headers?: Record<string, string> | Array<[string, string]>;
    /** Strings are sent as is; objects are JSON-encoded and URLSearchParams form-encoded (content-type set for you). */
    body?: string | Record<string, unknown> | unknown[] | URLSearchParams;
    /** Per-request limit (the call's own timeout still applies). */
    timeoutMs?: number;
    /** Redirects are followed (each hop is checked against permissions.network) unless 'manual'. */
    redirect?: 'follow' | 'manual';
    /** 'base64' returns binary bodies base64-encoded in `body`. */
    responseType?: 'text' | 'base64';
  }

  export interface FetchHeaders extends Iterable<[string, string]> {
    get(name: string): string | null;
    has(name: string): boolean;
    forEach(fn: (value: string, name: string) => void): void;
    toJSON(): Record<string, string>;
  }

  export interface FetchResponse {
    status: number;
    statusText: string;
    ok: boolean;
    url: string;
    redirected: boolean;
    headers: FetchHeaders;
    /** The response body as text (or base64 with responseType: 'base64'). */
    body: string;
    durationMs: number;
    text(): Promise<string>;
    json<T = any>(): Promise<T>;
  }

  /** HTTP to the hosts in permissions.network only; private addresses are refused unless an admin allows them. */
  export interface Http {
    fetch(url: string | URL, options?: FetchOptions): Promise<FetchResponse>;
  }

  export interface KvEntry<T = unknown> {
    key: string;
    value: T;
    /** ISO time, or null for keys without a TTL. */
    expiresAt: string | null;
  }

  /** A per-plugin key-value store (permissions.storage). Keys ≤ 200 chars, values ≤ 64 KB of JSON, ≤ 1,000 keys. */
  export interface Kv {
    get<T = unknown>(key: string): Promise<T | null>;
    /** Returns true when stored. */
    set(key: string, value: unknown, options?: { ttlSeconds?: number }): Promise<boolean>;
    /** Returns true when the key existed. */
    delete(key: string): Promise<boolean>;
    /** Entries whose key starts with `prefix`, sorted by key. */
    list<T = unknown>(prefix?: string, options?: { limit?: number }): Promise<Array<KvEntry<T>>>;
  }

  /** Secrets an admin set on the plugin page; only names declared in permissions.secrets. */
  export interface Secrets {
    get(name: string): Promise<string | null>;
  }

  export interface MetricSample {
    /** Letters, digits, _ and dots. */
    name: string;
    value: number;
    kind?: 'gauge' | 'count' | 'rate' | 'distribution';
    tags?: Record<string, string>;
    /** Milliseconds since the epoch (default: now). */
    timestamp?: number;
  }

  /** Writes metrics into Opsvorn (permissions.metrics). Every sample is tagged plugin:<id>. */
  export interface Metrics {
    write(name: string, value: number, tags?: Record<string, string>): Promise<{ accepted: number; rejected: number; errors: string[] }>;
    write(samples: MetricSample | MetricSample[]): Promise<{ accepted: number; rejected: number; errors: string[] }>;
  }

  export type HashAlgorithm = 'md5' | 'sha1' | 'sha256' | 'sha384' | 'sha512';
  export type DigestEncoding = 'hex' | 'base64' | 'base64url';

  export interface Crypto {
    hash(algorithm: HashAlgorithm, data: string, encoding?: DigestEncoding): string;
    sha256(data: string, encoding?: DigestEncoding): string;
    hmac(algorithm: HashAlgorithm, key: string, data: string, encoding?: DigestEncoding): string;
    hmacSha256(key: string, data: string, encoding?: DigestEncoding): string;
    randomUUID(): string;
    /** 1 to 1024 random bytes as hex. */
    randomHex(bytes?: number): string;
    /** UTF-8 text to base64 (or base64url). */
    base64Encode(text: string, variant?: 'base64' | 'base64url'): string;
    /** base64 to UTF-8 text. */
    base64Decode(text: string): string;
    timingSafeEqual(a: string, b: string): boolean;
  }

  export interface PluginInfo {
    id: string;
    version: string;
  }

  /** What every contribution function receives last. Frozen. */
  export interface Context<Settings = Record<string, unknown>> {
    /** Plugin settings (secret settings included), with defaults applied. */
    settings: Readonly<Settings>;
    plugin: PluginInfo;
    log: Logger;
    http: Http;
    fetch: Http['fetch'];
    kv: Kv;
    secrets: Secrets;
    metrics: Metrics;
    crypto: Crypto;
    /** Time left for this call. */
    timeoutMs: number;
  }

  export interface ActionContext<Settings = Record<string, unknown>> extends Context<Settings> {
    /** The workflow run that called the action (null when run from the plugin page or an app). */
    run: {
      id: string;
      number: number;
      workflowId: string;
      workflowName: string;
      url: string;
      triggerKind: string;
      step: string;
      attempt: number;
    } | null;
  }

  // ------------------------------------------------------------------ contributions

  export interface CheckResult {
    /** up/ok, degraded/warn, or down (anything else is down). */
    status: 'up' | 'ok' | 'degraded' | 'warn' | 'down' | (string & {});
    message?: string;
    /** Defaults to the call's duration. */
    latencyMs?: number;
    /** Shown as facts on the check result: { 'Status code': 200 } or [{ label, value, unit }]. */
    metrics?: Record<string, string | number | boolean | null> | Array<{ label?: string; name?: string; value: unknown; unit?: string }>;
  }

  export type CheckFn<Config = Record<string, any>> = (config: Config, ctx: Context) => CheckResult | boolean | Promise<CheckResult | boolean>;

  export type MessageKind = 'alert' | 'alert_bundle' | 'alert_status' | 'monitor_status' | 'incident' | 'notice' | 'test';
  export type MessageState = 'triggered' | 'acknowledged' | 'resolved' | 'down' | 'up' | 'degraded' | 'test' | 'reminder';

  /** What a notifier is asked to deliver. */
  export interface NotifierMessage {
    kind: MessageKind;
    state: MessageState;
    title: string;
    text: string;
    /** SMS and push sized summary. */
    shortText: string;
    severity: 'critical' | 'high' | 'warning' | 'info';
    /** Link to the alert, monitor or incident in Opsvorn. */
    url: string;
    ackUrl?: string;
    resolveUrl?: string;
    alertId?: number;
    alertIds?: number[];
    dedupKey?: string;
    monitorId?: string;
    fields: Array<{ name: string; value: string }>;
    data?: Record<string, unknown>;
  }

  /** Throw to report a failed delivery (Opsvorn retries and records it). */
  export type NotifierFn<Config = Record<string, any>> = (config: Config, message: NotifierMessage, ctx: Context) => void | Promise<void>;

  export interface DatasourceRequest<Query = Record<string, any>> {
    query: Query;
    range: { from: string; to: string; fromMs: number; toMs: number };
    maxDataPoints: number;
    intervalMs: number;
  }

  export type Point = [number, number | null] | { t: number; v: number | null };

  export interface SeriesResult {
    series: Array<{ name: string; tags?: Record<string, string>; points: Point[] }>;
  }

  export type ColumnType = 'string' | 'number' | 'boolean' | 'time';

  export interface TableResult {
    columns?: Array<string | { name: string; type?: ColumnType }>;
    rows: Array<Array<string | number | boolean | null> | Record<string, string | number | boolean | null>>;
  }

  export type DatasourceFn<Query = Record<string, any>> = (
    request: DatasourceRequest<Query>,
    ctx: Context,
  ) => SeriesResult | TableResult | Array<Record<string, unknown>> | Promise<SeriesResult | TableResult | Array<Record<string, unknown>>>;

  /** Return an object whose keys match the manifest's `output` (anything else is wrapped as { result }). */
  export type ActionFn<Input = Record<string, any>> = (input: Input, ctx: ActionContext) => unknown | Promise<unknown>;

  type Entry<F, M extends string> = F | { [K in M]: F };

  export interface PluginDefinition {
    /** Check types, keyed by the ids in contributes.checks. */
    checks?: Record<string, Entry<CheckFn, 'check'> | Entry<CheckFn, 'run'>>;
    /** Notification channel types, keyed by the ids in contributes.notifiers. */
    notifiers?: Record<string, Entry<NotifierFn, 'send'>>;
    /** Data sources, keyed by the ids in contributes.datasources. */
    datasources?: Record<string, Entry<DatasourceFn, 'query'>>;
    /** Actions, keyed by the ids in contributes.actions. */
    actions?: Record<string, Entry<ActionFn, 'run'>>;
    /** Runs once when the sandbox starts (it restarts after settings change, upgrades and crashes). */
    activate?(ctx: Context): void | Promise<void>;
  }

  export function definePlugin<T extends PluginDefinition>(definition: T): T;

  export const opsvorn: {
    http: Http;
    fetch: Http['fetch'];
    kv: Kv;
    secrets: Secrets;
    log: Logger;
    metrics: Metrics;
    crypto: Crypto;
    settings: Readonly<Record<string, unknown>>;
    plugin: PluginInfo;
  };
}

// ------------------------------------------------------------------ sandbox globals
// Plugin code has the JavaScript built-ins plus these (no Node.js or browser APIs, no global fetch:
// use ctx.fetch). The template's jsconfig.json sets "types": [] so @types/node does not leak in.

declare var console: {
  log(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};
/** Host timers: at most 100 pending, delays capped at 5 minutes. */
declare function setTimeout(fn: (...args: any[]) => void, ms?: number, ...args: any[]): number;
declare function setInterval(fn: (...args: any[]) => void, ms?: number, ...args: any[]): number;
declare function clearTimeout(id: number | undefined): void;
declare function clearInterval(id: number | undefined): void;
declare function queueMicrotask(fn: () => void): void;
/** Latin-1 text to base64 and back (use ctx.crypto.base64Encode for UTF-8). */
declare function btoa(text: string): string;
declare function atob(base64: string): string;
declare class URLSearchParams implements Iterable<[string, string]> {
  constructor(init?: string | Record<string, string> | Array<[string, string]> | URLSearchParams);
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string): boolean;
  set(name: string, value: string): void;
  sort(): void;
  forEach(fn: (value: string, name: string) => void): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  readonly size: number;
  toString(): string;
}
declare class URL {
  constructor(url: string, base?: string | URL);
  href: string;
  readonly origin: string;
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly host: string;
  readonly hostname: string;
  readonly port: string;
  pathname: string;
  search: string;
  hash: string;
  readonly searchParams: URLSearchParams;
  toString(): string;
  toJSON(): string;
}
/** The same object as `require('@opsvorn/plugin-sdk').opsvorn`. */
declare var opsvorn: typeof import('@opsvorn/plugin-sdk').opsvorn;

// ------------------------------------------------------------------ UI panels

/** window.opsvorn inside a plugin UI panel (an iframe without network access). */
interface OpsvornPanelBridge {
  /** Runs one of this plugin's data sources. */
  query(datasource: string, query?: Record<string, unknown>, range?: { from: string | number; to: string | number } | null): Promise<any>;
  context(): Promise<{
    pluginId: string;
    panelId: string;
    placement: 'plugin' | 'dashboard';
    range: { from: string; to: string };
    user: { name: string };
    /** The plugin's settings without secret ones. */
    settings: Record<string, unknown>;
  }>;
  theme(): Promise<{ mode: 'dark' | 'light'; vars: Record<string, string> }>;
  /** Opens an http(s) link in a new tab. */
  open(url: string): Promise<void>;
  resize(height: number): Promise<void>;
  on(event: 'context' | 'theme', fn: (data: any) => void): () => void;
}

interface Window {
  opsvorn: OpsvornPanelBridge;
}
