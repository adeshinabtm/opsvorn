// Type declarations for @opsvorn/sdk-node.

export type AttributeValue = string | number | boolean | Array<string | number | boolean | null | undefined>;
export type Attributes = Record<string, AttributeValue | undefined>;
/** Milliseconds since the epoch, a Date, an `[seconds, nanoseconds]` HrTime or `performance.now()`-style number. */
export type TimeInput = number | Date | [number, number];
export type Tags = Record<string, string | number | boolean | null | undefined> | string[];

export interface InitOptions {
  /** Default true. `false` (or OPSVORN_ENABLED=false) turns the whole SDK into a no-op. */
  enabled?: boolean;
  /** Print diagnostics to stderr (OPSVORN_DEBUG). */
  debug?: boolean;
  /** Print one line at startup with the service, endpoint and enabled integrations (OPSVORN_STARTUP_LOGS). */
  startupLogs?: boolean;
  /** Opsvorn base URL (OPSVORN_ENDPOINT), default http://localhost:3000. */
  endpoint?: string;
  /** Ingest key sent as a bearer token (OPSVORN_INGEST_KEY). */
  ingestKey?: string;
  /** Service name (OPSVORN_SERVICE). Defaults to the app's package.json name. */
  service?: string;
  /** Deployment environment (OPSVORN_ENV). */
  env?: string;
  /** Service version (OPSVORN_VERSION). Defaults to the app's package.json version. */
  version?: string;
  /** Extra resource attributes, as an object or a `key:value,key:value` string (OPSVORN_TAGS). */
  tags?: Record<string, string | number | boolean> | string;
  /** Fraction of traces to keep, 0..1 (OPSVORN_SAMPLE_RATE). Errors are always kept. */
  sampleRate?: number;
  /** Propagation styles to inject: `tracecontext`, `datadog`, `b3`, `b3multi` (OPSVORN_PROPAGATION). */
  propagation?: string[] | string;
  /** Poll Opsvorn for per-service sampling rates (OPSVORN_REMOTE_SAMPLING), default true. */
  remoteSampling?: boolean;
  /**
   * Poll Opsvorn Fleet Automation for this service's remote configuration: sampling rate, log level and
   * feature toggles (OPSVORN_REMOTE_CONFIG), default true. See `remoteConfig()`.
   */
  remoteConfig?: boolean;
  /** Add trace ids to pino, winston and bunyan records (OPSVORN_LOGS_INJECTION), default true. */
  logsInjection?: boolean;
  /** Send pino, winston and bunyan records to Opsvorn (OPSVORN_LOGS_CAPTURE), default true. */
  logsCapture?: boolean;
  /** Also send console.* output (OPSVORN_CONSOLE_CAPTURE), default false. */
  consoleCapture?: boolean;
  /** Send Node.js runtime metrics every 10 s (OPSVORN_RUNTIME_METRICS), default true. */
  runtimeMetrics?: boolean;
  /** Integrations to enable, e.g. `['http', 'express', '-pino']` (OPSVORN_INSTRUMENTATIONS). */
  instrumentations?: string[] | string;
  /** One span per Express/Koa middleware (OPSVORN_MIDDLEWARE_SPANS), default false. */
  middlewareSpans?: boolean;
  gitRepositoryUrl?: string;
  gitCommitSha?: string;
  /** Root of the application; frames outside it (and in node_modules) are not "in app". */
  appRoot?: string;
  hostname?: string;
  /** Export interval in ms (OPSVORN_FLUSH_INTERVAL), default 5000. */
  flushInterval?: number;
  /** Per-request export timeout in ms (OPSVORN_EXPORT_TIMEOUT), default 10000. */
  exportTimeout?: number;
  /**
   * Continuous CPU profiling of the main thread (OPSVORN_PROFILING), default false. Profiles are sampled
   * at 100 Hz from a worker thread and uploaded as folded stacks to Opsvorn's `/ingest` endpoint.
   */
  profiling?: boolean;
  /** Length of a CPU profile window in ms, i.e. how often profiles are uploaded (OPSVORN_PROFILING_INTERVAL), default 60000. */
  profilingInterval?: number;
  /** Reserved for exception replay (capturing local variables at throw sites); not implemented yet. */
  exceptionReplay?: boolean;
  /**
   * Live debugger (OPSVORN_DEBUGGER), default false: accepts the log points and metric points that are
   * created in Opsvorn for this service while it runs.
   */
  debugger?: boolean;
  /** Names of more fields and variables whose values the live debugger hides (OPSVORN_DEBUGGER_REDACTED_NAMES). */
  debuggerRedactedNames?: string[] | string;
  /** Extra headers sent with every export request. */
  headers?: Record<string, string>;
}

export declare const SpanKind: { readonly INTERNAL: 0; readonly SERVER: 1; readonly CLIENT: 2; readonly PRODUCER: 3; readonly CONSUMER: 4 };
export declare const SpanStatusCode: { readonly UNSET: 0; readonly OK: 1; readonly ERROR: 2 };
export type SpanKindName = 'internal' | 'server' | 'client' | 'producer' | 'consumer';

export interface SpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  traceState?: unknown;
  isRemote?: boolean;
}

export interface Link {
  context: SpanContext;
  attributes?: Attributes;
}

/** Compatible with the OpenTelemetry API `Span`. */
export interface Span {
  spanContext(): SpanContext;
  setAttribute(key: string, value: AttributeValue | undefined): this;
  setAttributes(attributes: Attributes): this;
  addEvent(name: string, attributesOrTime?: Attributes | TimeInput, time?: TimeInput): this;
  addLink(link: Link): this;
  addLinks(links: Link[]): this;
  setStatus(status: { code: number; message?: string }): this;
  updateName(name: string): this;
  end(endTime?: TimeInput): void;
  isRecording(): boolean;
  recordException(exception: unknown, time?: TimeInput): void;
  /** Records the error and sets the status to ERROR. */
  fail(error: unknown): this;
}

export interface SpanOptions {
  kind?: number | SpanKindName;
  attributes?: Attributes;
  links?: Link[];
  startTime?: TimeInput;
  /** Start a new trace instead of continuing the active one. */
  root?: boolean;
  /** Parent span or span context (from `extract()`); defaults to the active span. */
  parent?: Span | SpanContext;
}

export interface Metrics {
  /** Adds `value` (default 1) to a counter. The hot-shots `(name, value, sampleRate, tags)` order works too. */
  increment(name: string, value?: number | Tags, tags?: Tags | number, hotShotsTags?: Tags): void;
  decrement(name: string, value?: number | Tags, tags?: Tags | number, hotShotsTags?: Tags): void;
  /** Last value wins within the 10 s interval. */
  gauge(name: string, value: number, tags?: Tags | number, hotShotsTags?: Tags): void;
  /** Exponential histogram (percentiles are computed in Opsvorn). */
  histogram(name: string, value: number, tags?: Tags | number, hotShotsTags?: Tags): void;
  /** Same as histogram. */
  distribution(name: string, value: number, tags?: Tags | number, hotShotsTags?: Tags): void;
  /** Histogram in milliseconds; a Date records the time elapsed since it. */
  timing(name: string, value: number | Date, tags?: Tags | number, hotShotsTags?: Tags): void;
  /** Number of distinct values seen in the interval. */
  set(name: string, value: string | number, tags?: Tags | number, hotShotsTags?: Tags): void;
  unique(name: string, value: string | number, tags?: Tags | number, hotShotsTags?: Tags): void;
}

/** Starts the SDK (idempotent). Prefer `--import @opsvorn/sdk-node/register` or `-r @opsvorn/sdk-node/register`. */
export declare function init(options?: InitOptions): typeof import('./index');

/**
 * Runs `fn` in a new active span, ending it when `fn` returns or its promise settles (or when it calls
 * `done` if it takes two parameters). Thrown and rejected errors are recorded and re-thrown.
 */
export declare function trace<T>(name: string, fn: (span: Span, done: (error?: unknown) => void) => T): T;
export declare function trace<T>(name: string, options: SpanOptions, fn: (span: Span, done: (error?: unknown) => void) => T): T;

/** Starts a span without making it active. Call `span.end()` when done. */
export declare function startSpan(name: string, options?: SpanOptions): Span;

/** The active span, if any. */
export declare function activeSpan(): Span | undefined;

/** Runs `fn` with `span` as the active span. */
export declare function withSpan<A extends unknown[], R>(span: Span | undefined, fn: (...args: A) => R, ...args: A): R;

/** Writes trace propagation headers for the active span (or `span`) into `carrier` and returns it. */
export declare function inject<T extends object>(carrier: T, span?: Span): T;

/** Reads W3C, Datadog or B3 propagation headers; pass the result as `parent` to `startSpan` or `trace`. */
export declare function extract(carrier: object): SpanContext | undefined;

/** Records a handled error on the active span (or on a span of its own when none is active). */
export declare function recordException(error: unknown, attributes?: Attributes): void;

/** Sends all finished spans, logs and metrics; resolves to true when everything was delivered. */
export declare function flush(timeoutMs?: number): Promise<boolean>;

/** Flushes and stops the SDK. Call it from a SIGTERM handler. */
export declare function shutdown(timeoutMs?: number): Promise<void>;

/** Settings assigned to this service in Opsvorn Fleet Automation. */
export interface RemoteConfig {
  /** Fraction of traces to keep, 0..1; replaces `sampleRate` (the server's sampling rules still win). */
  readonly samplingRate: number;
  /** Lowest level of the log records sent to Opsvorn. */
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Feature toggles. The SDK itself honors `capture_sql` and `profiling`. */
  readonly toggles: Readonly<Record<string, boolean>>;
  /** The fleet configuration (and version) the settings come from. */
  readonly config: { readonly id: string; readonly name: string; readonly version: number };
}

/** The fleet remote configuration of this service, or undefined while none is assigned (local settings apply). */
export declare function remoteConfig(): RemoteConfig | undefined;

/** Calls `listener` whenever the remote configuration changes (undefined when it was unassigned); returns an unsubscribe function. */
export declare function onRemoteConfig(listener: (config: RemoteConfig | undefined) => void): () => void;

/** A feature toggle of the remote configuration, or `fallback` (default false) when it is not set. */
export declare function toggle(name: string, fallback?: boolean): boolean;

/** An OpenTelemetry API compatible tracer. */
export declare function getTracer(
  name?: string,
  version?: string,
): {
  startSpan(name: string, options?: SpanOptions, context?: unknown): Span;
  startActiveSpan<F extends (span: Span) => unknown>(name: string, ...args: [...unknown[], F]): ReturnType<F>;
};

export declare const metrics: Metrics;
export declare const version: string;
