// @ts-check
'use strict';

// @opsvorn/sdk-node: traces, logs, metrics, errors and runtime metrics for Node.js services, sent to
// Opsvorn over OTLP/HTTP. Start it with `node --import @opsvorn/sdk-node/register app.mjs`,
// `node -r @opsvorn/sdk-node/register app.js`, or `require('@opsvorn/sdk-node').init()` before
// anything else is loaded.

const nodeUtil = require('util');
const { isMainThread } = require('worker_threads');
const ctxm = require('./lib/context');
const log = require('./lib/log');
const { loadConfig, readPackageJson } = require('./lib/config');
const stack = require('./lib/stack');
const { buildResource } = require('./lib/resource');
const { Exporter } = require('./lib/exporter');
const { Sampler } = require('./lib/sampler');
const { RemoteSampling } = require('./lib/remote-sampling');
const { FleetConfig, LEVEL_SEVERITY } = require('./lib/fleet-config');
const { TracerCore, TracerProvider, NOOP_SPAN, SDK_VERSION } = require('./lib/tracer');
const { KIND, STATUS } = require('./lib/span');
const { Propagator, extractContext, defaultGetter } = require('./lib/propagation');
const { Logs } = require('./lib/logs');
const { Aggregator, createMetricsApi } = require('./lib/metrics');
const { RuntimeMetrics } = require('./lib/runtime-metrics');
const { ProcessErrors } = require('./lib/process-errors');
const { Profiling } = require('./lib/profiling');
const { LiveDebugger } = require('./lib/debugger');
const { ModuleHooks } = require('./lib/hook');
const { setupIntegrations } = require('./lib/integrations');
const { setCaptureStatements } = require('./lib/integrations/util');

const METRICS_INTERVAL_MS = 10_000;
const MAX_BEFORE_EXIT_FLUSHES = 3;
/** How long flushing may delay a natural exit, over all rounds. */
const EXIT_FLUSH_MS = 3000;
const API_SCOPE = { name: '@opsvorn/sdk-node', version: SDK_VERSION };
/** Shared by every copy of the SDK loaded in the process (ESM and CommonJS entry points, nested installs). */
const STATE = Symbol.for('opsvorn.sdk-node.state');
/** onRemoteConfig() listeners, also shared by every copy and kept across a late init(). */
const LISTENERS = Symbol.for('opsvorn.sdk-node.remote-config-listeners');

/**
 * @typedef {object} State
 * @property {import('./lib/config').Config} config
 * @property {boolean} disabled
 * @property {import('./lib/exporter').Exporter} [exporter]
 * @property {import('./lib/tracer').TracerCore} [core]
 * @property {import('./lib/tracer').TracerProvider} [provider]
 * @property {import('./lib/tracer').Tracer} [tracer]
 * @property {import('./lib/propagation').Propagator} [propagator]
 * @property {import('./lib/metrics').Aggregator} [aggregator]
 * @property {import('./lib/runtime-metrics').RuntimeMetrics} [runtime]
 * @property {import('./lib/remote-sampling').RemoteSampling} [remote]
 * @property {import('./lib/fleet-config').FleetConfig} [fleet]
 * @property {(settings: import('./lib/fleet-config').RemoteSettings | undefined) => void} [applyRemote]
 * @property {import('./lib/process-errors').ProcessErrors} [processErrors]
 * @property {import('./lib/profiling').Profiling} [profiler]
 * @property {import('./lib/debugger').LiveDebugger} [debugger]
 * @property {Promise<void>} [profilerStopping] a profiler turned off remotely that is still uploading
 * @property {string} [sourceRoot]
 * @property {import('./lib/hook').ModuleHooks} [hooks]
 * @property {string[]} integrations
 * @property {NodeJS.Timeout} [metricsTimer]
 * @property {Record<string, number>} lastStats
 * @property {(final?: boolean) => void} [collectMetrics]
 * @property {boolean} [finalCollected] the last collection was the one before exiting
 * @property {() => void} [removeListeners]
 * @property {Promise<void>} [shutdown]
 */

/** @returns {State | undefined} */
function state() {
  return /** @type {any} */ (globalThis)[STATE];
}

/** @returns {State | undefined} running (initialized, enabled, not shut down) */
function running() {
  const s = state();
  return s && !s.disabled && !s.shutdown ? s : undefined;
}

/**
 * Starts the SDK. Later calls (and the register entry points after a programmatic init) return
 * without changing anything.
 * @param {import('./lib/config').InitOptions} [options]
 */
function init(options) {
  if (state()) {
    if (options) log.debug('init() was already called; the new options are ignored');
    return api;
  }
  /** @type {import('./lib/config').Config} */
  let config;
  try {
    config = loadConfig(options);
  } catch (err) {
    log.debug('could not read the configuration; the SDK is disabled', err);
    return api;
  }
  if (!config.enabled) {
    /** @type {any} */ (globalThis)[STATE] = { config, disabled: true, integrations: [], lastStats: {} };
    log.debug('disabled by configuration (OPSVORN_ENABLED=false)');
    return api;
  }
  try {
    start(config);
  } catch (err) {
    log.debug('the SDK failed to start', err);
  }
  return api;
}

/** @param {import('./lib/config').Config} config */
function start(config) {
  /** @type {State} */
  const s = { config, disabled: false, integrations: [], lastStats: {} };
  /** @type {any} */ (globalThis)[STATE] = s;

  stack.setAppRoot(config.appRoot);
  const pkg = readPackageJson(config.appRoot);
  const resource = buildResource(config, pkg, SDK_VERSION);
  const sourceRoot = config.appRootExplicit ? config.appRoot : resource.vcs.root ?? config.appRoot;
  stack.setSourceRoot(sourceRoot);
  s.sourceRoot = sourceRoot;

  const exporter = new Exporter(config, resource, SDK_VERSION);
  const sampler = new Sampler(config.sampleRate);
  const core = new TracerCore(sampler, exporter);
  const provider = new TracerProvider(core);
  const propagator = new Propagator(config.propagation);
  const logs = new Logs(exporter, config);
  Object.assign(s, { exporter, core, provider, propagator, tracer: provider.getTracer(API_SCOPE.name, API_SCOPE.version) });

  if (config.remoteSampling) {
    s.remote = new RemoteSampling(config, sampler, SDK_VERSION);
    s.remote.start();
  }

  // The profiler samples the main thread; worker threads that load the SDK share its process.
  if (config.profiling) setProfiling(s, true);

  if (config.remoteConfig) {
    s.applyRemote = (settings) => {
      sampler.setFleetRate(settings?.samplingRate);
      logs.setMinSeverity(settings ? LEVEL_SEVERITY[settings.logLevel] : 0);
      setCaptureStatements(settings?.toggles.capture_sql ?? true);
      setProfiling(s, settings?.toggles.profiling ?? config.profiling);
      for (const fn of [...listeners()]) {
        try {
          fn(settings);
        } catch (err) {
          log.debug('an onRemoteConfig() listener threw', err);
        }
      }
    };
    s.fleet = new FleetConfig(config, SDK_VERSION, (settings) => s.applyRemote?.(settings));
    s.fleet.start();
  }

  // Metrics: custom metrics, runtime metrics and the SDK's own counters every 10 s.
  const aggregator = new Aggregator();
  s.aggregator = aggregator;
  // Process-level series come from the main thread only, not again from every worker thread.
  if (config.runtimeMetrics && isMainThread) s.runtime = new RuntimeMetrics();
  s.collectMetrics = (final = false) => {
    s.finalCollected = final;
    try {
      selfMetrics(s);
      const metrics = aggregator.collect();
      if (s.runtime) metrics.push(...s.runtime.collect());
      exporter.addMetrics(metrics);
    } catch (err) {
      log.debug('metrics collection failed', err);
    }
  };
  s.metricsTimer = setInterval(() => s.collectMetrics?.(), METRICS_INTERVAL_MS);
  s.metricsTimer.unref();

  // Breakpoints work in the main thread only, so worker threads that load the SDK have no debugger.
  if (config.debugger && isMainThread) {
    s.debugger = new LiveDebugger(config, SDK_VERSION, { exporter, aggregator: () => s.aggregator, root: sourceRoot });
    s.debugger.start();
  }

  s.processErrors = new ProcessErrors({
    core,
    logs: config.logsCapture ? logs : undefined,
    exporter,
    scope: API_SCOPE,
    beforeFatalFlush: () => s.collectMetrics?.(true),
  });
  s.processErrors.install();

  const hooks = new ModuleHooks();
  s.hooks = hooks;
  s.integrations = setupIntegrations({
    config,
    tracer: (name) => provider.getTracer(`@opsvorn/sdk-node/${name}`, SDK_VERSION),
    provider,
    propagator,
    logs: config.logsCapture ? logs : undefined,
    injection: config.logsInjection ? (span) => logs.injection(span) : undefined,
    hooks,
  });
  hooks.install();

  s.removeListeners = lifecycle(s);

  if (config.startupLogs) {
    const parts = [`service=${config.service}`];
    if (config.env) parts.push(`env=${config.env}`);
    if (config.version) parts.push(`version=${config.version}`);
    parts.push(`endpoint=${config.endpoint}`);
    if (config.sampleRate < 1) parts.push(`sample_rate=${config.sampleRate}`);
    parts.push(`integrations=${s.integrations.join(',') || 'none'}`);
    if (s.profiler) parts.push('profiling=on');
    if (s.debugger) parts.push('debugger=on');
    if (!config.ingestKey) parts.push('WARNING: no ingest key (set OPSVORN_INGEST_KEY)');
    log.info(`Opsvorn SDK for Node.js ${SDK_VERSION} started: ${parts.join(' ')}`);
  }
  log.debug('configuration', { ...config, ingestKey: config.ingestKey ? '<set>' : undefined, headers: Object.keys(config.headers) });
}

/**
 * Starts or stops the CPU profiler (local `profiling` option or the `profiling` remote toggle). A
 * profiler turned off uploads its last window before a new one may start.
 * @param {State} s
 * @param {boolean} on
 */
function setProfiling(s, on) {
  if (!isMainThread || s.shutdown || !s.exporter) return;
  if (!on) {
    const profiler = s.profiler;
    if (!profiler) return;
    s.profiler = undefined;
    const stopping = profiler
      .stop(EXIT_FLUSH_MS)
      .catch((err) => log.debug('stopping the profiler failed', err))
      .finally(() => {
        if (s.profilerStopping === stopping) s.profilerStopping = undefined;
      });
    s.profilerStopping = stopping;
    return;
  }
  if (s.profiler) return;
  if (s.profilerStopping) {
    s.profilerStopping.then(() => {
      if (wantsProfiling(s)) setProfiling(s, true);
    });
    return;
  }
  const profiler = new Profiling(s.config, s.exporter, s.sourceRoot);
  if (profiler.start()) s.profiler = profiler;
}

/** @param {State} s */
function wantsProfiling(s) {
  return s.fleet?.settings?.toggles.profiling ?? s.config.profiling;
}

/** @returns {Set<(settings: import('./lib/fleet-config').RemoteSettings | undefined) => void>} */
function listeners() {
  const g = /** @type {any} */ (globalThis);
  return (g[LISTENERS] ??= new Set());
}

/**
 * Flushes on `beforeExit` (the event loop drained; at most a few rounds so the process still
 * exits) and, synchronously, on `exit` (`process.exit()` or a crash). No signal handlers are added.
 * @param {State} s
 */
function lifecycle(s) {
  let rounds = 0;
  let collected = false;
  /** @type {number | undefined} */
  let until;
  const onBeforeExit = () => {
    if (s.shutdown || rounds >= MAX_BEFORE_EXIT_FLUSHES) return;
    const exporter = /** @type {import('./lib/exporter').Exporter} */ (s.exporter);
    if (!collected) {
      collected = true;
      s.collectMetrics?.(true);
    }
    // Uploads the last (partial) profile; keeps the loop alive until then, at most EXIT_FLUSH_MS.
    s.profiler?.stop(EXIT_FLUSH_MS).catch((err) => log.debug('stopping the profiler failed', err));
    s.debugger?.stop(EXIT_FLUSH_MS).catch((err) => log.debug('stopping the live debugger failed', err));
    s.core?.resolveAll();
    if (!exporter.pending()) return;
    until ??= Date.now() + EXIT_FLUSH_MS;
    const left = until - Date.now();
    if (left <= 0) return;
    rounds++;
    exporter.flush(left, { exiting: true }).catch((err) => log.debug('flush before exit failed', err));
  };
  const onExit = () => {
    if (s.shutdown) return;
    try {
      // process.exit() skips beforeExit: take the final metrics here.
      if (!s.finalCollected) s.collectMetrics?.(true);
      s.processErrors?.recordPending();
      s.core?.resolveAll();
      s.exporter?.flushSync();
    } catch (err) {
      log.debug('flush on exit failed', err);
    }
  };
  process.on('beforeExit', onBeforeExit);
  process.on('exit', onExit);
  return () => {
    process.removeListener('beforeExit', onBeforeExit);
    process.removeListener('exit', onExit);
  };
}

/** The SDK's own counters (deltas since the previous interval), skipped while idle. @param {State} s */
function selfMetrics(s) {
  const exporter = s.exporter;
  const aggregator = s.aggregator;
  if (!exporter || !aggregator) return;
  const st = exporter.stats;
  const now = {
    'opsvorn.sdk.spans.exported': st.spansExported,
    'opsvorn.sdk.spans.dropped': st.spansDropped,
    'opsvorn.sdk.logs.exported': st.logsExported,
    'opsvorn.sdk.logs.dropped': st.logsDropped,
    'opsvorn.sdk.export.errors': st.exportErrors,
  };
  /** @type {Array<[string, number]>} */
  const deltas = Object.entries(now).map(([k, v]) => [k, v - (s.lastStats[k] ?? 0)]);
  s.lastStats = now;
  if (deltas.every(([, d]) => d === 0)) return;
  for (const [name, d] of deltas) aggregator.count(name, d, undefined);
}

const KINDS = /** @type {Record<string, number>} */ ({ internal: KIND.INTERNAL, server: KIND.SERVER, client: KIND.CLIENT, producer: KIND.PRODUCER, consumer: KIND.CONSUMER });

/**
 * @param {any} options
 * @returns {import('./lib/tracer').SpanOptions}
 */
function spanOptions(options) {
  if (!options || typeof options !== 'object') return {};
  const kind = typeof options.kind === 'string' ? KINDS[options.kind.toLowerCase()] : options.kind;
  return { kind, attributes: options.attributes, links: options.links, startTime: options.startTime, root: options.root === true, parent: options.parent ?? undefined };
}

/**
 * Starts a span that is not made active (end it yourself). Its parent is the active span, or
 * `options.parent` (a span or a span context from `extract()`), unless `options.root` is set.
 * @param {string} name
 * @param {object} [options]
 */
function startSpan(name, options) {
  const s = running();
  if (!s || !s.tracer) return NOOP_SPAN;
  try {
    return s.tracer.startSpan(String(name), spanOptions(options), ctxm.active());
  } catch (err) {
    log.debug('startSpan failed', err);
    return NOOP_SPAN;
  }
}

/**
 * Runs `fn` in a new active span and ends it when `fn` returns, when the promise it returns
 * settles, or, if `fn` takes two parameters, when it calls `done(err?)` (dd-trace's callback style).
 * Errors thrown or rejected are recorded on the span and passed on unchanged.
 * @param {string} name
 * @param {any} options
 * @param {any} [fn]
 */
function trace(name, options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = undefined;
  }
  if (typeof fn !== 'function') {
    log.debug('trace() needs a function');
    return undefined;
  }
  const s = running();
  if (!s || !s.tracer) return fn(NOOP_SPAN, () => {});
  const parent = ctxm.active();
  /** @type {any} */
  let span;
  try {
    span = s.tracer.startSpan(String(name), spanOptions(options), parent);
  } catch (err) {
    log.debug('trace() could not start a span', err);
    return fn(NOOP_SPAN, () => {});
  }
  const ctx = ctxm.setSpan(parent, span);
  if (fn.length > 1) {
    const done = (/** @type {unknown} */ err) => {
      if (err) span.fail(err);
      span.end();
    };
    try {
      return ctxm.run(ctx, fn, undefined, span, done);
    } catch (err) {
      span.fail(err);
      span.end();
      throw err;
    }
  }
  /** @type {any} */
  let result;
  try {
    result = ctxm.run(ctx, fn, undefined, span);
  } catch (err) {
    span.fail(err);
    span.end();
    throw err;
  }
  // Only native promises: calling then() on other thenables (query builders) would run them.
  if (nodeUtil.types.isPromise(result)) {
    return result.then(
      (value) => {
        span.end();
        return value;
      },
      (err) => {
        span.fail(err);
        span.end();
        throw err;
      },
    );
  }
  span.end();
  return result;
}

/** The active span, if any. */
function activeSpan() {
  const span = ctxm.getSpan(ctxm.active());
  return span && span !== NOOP_SPAN ? span : undefined;
}

/**
 * Runs `fn` with `span` as the active span (no span when `span` is undefined).
 * @template T
 * @param {any} span
 * @param {(...args: any[]) => T} fn
 * @param {...unknown} args
 * @returns {T}
 */
function withSpan(span, fn, ...args) {
  const parent = ctxm.active();
  const ctx = span ? ctxm.setSpan(parent, span) : parent.deleteValue(ctxm.SPAN_KEY);
  return ctxm.run(ctx, fn, undefined, ...args);
}

const carrierSetter = {
  /** @param {any} carrier @param {string} key @param {string} value */
  set(carrier, key, value) {
    if (typeof carrier.set === 'function') carrier.set(key, value);
    else carrier[key] = value;
  },
};

/**
 * Adds the propagation headers of the active span (or `span`) to `carrier` (a plain object, Map or
 * Headers) and returns it.
 * @template T
 * @param {T} carrier
 * @param {any} [span]
 * @returns {T}
 */
function inject(carrier, span) {
  const s = running();
  if (!s || !s.propagator || !carrier || typeof carrier !== 'object') return carrier;
  try {
    const ctx = span ? ctxm.setSpan(ctxm.active(), span) : ctxm.active();
    s.propagator.inject(ctx, carrier, carrierSetter);
  } catch (err) {
    log.debug('inject failed', err);
  }
  return carrier;
}

/**
 * Reads a span context from incoming headers (W3C, Datadog or B3), for `startSpan(name, { parent })`.
 * @param {unknown} carrier
 */
function extract(carrier) {
  if (!carrier || typeof carrier !== 'object') return undefined;
  try {
    return extractContext(carrier, defaultGetter) ?? undefined;
  } catch (err) {
    log.debug('extract failed', err);
    return undefined;
  }
}

/**
 * Records a handled error: on the active span (marking it as failed), or as a span of its own
 * when there is none, so it shows up in error tracking.
 * @param {unknown} error
 * @param {Record<string, unknown>} [attributes]
 */
function recordException(error, attributes) {
  const s = running();
  if (!s || !s.tracer) return;
  try {
    const active = activeSpan();
    if (active && typeof active.isRecording === 'function' && active.isRecording()) {
      if (attributes) active.setAttributes(attributes);
      if (typeof active.fail === 'function') active.fail(error);
      else {
        active.recordException(error);
        active.setStatus({ code: STATUS.ERROR });
      }
      return;
    }
    const span = s.tracer.startSpan('exception', { attributes }, ctxm.active());
    span.fail(error);
    span.end();
  } catch (err) {
    log.debug('recordException failed', err);
  }
}

/**
 * Sends everything recorded so far (finished traces, logs, metrics). Resolves to true when all of
 * it was delivered within the timeout.
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function flush(timeoutMs = 5000) {
  const s = running();
  if (!s || !s.exporter) return true;
  try {
    s.collectMetrics?.();
    return await s.exporter.flush(timeoutMs);
  } catch (err) {
    log.debug('flush failed', err);
    return false;
  }
}

/**
 * Ends pending traces, flushes and stops the SDK's timers and exporter. Call it from your SIGTERM
 * handler before exiting.
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
function shutdown(timeoutMs = 5000) {
  const s = state();
  if (!s || s.disabled) return Promise.resolve();
  if (s.shutdown) return s.shutdown;
  s.fleet?.stop();
  s.shutdown = (async () => {
    try {
      s.core?.resolveAll();
      s.collectMetrics?.();
      await Promise.all([s.exporter?.flush(timeoutMs), s.profiler?.stop(timeoutMs), s.profilerStopping, s.debugger?.stop(timeoutMs)]);
    } catch (err) {
      log.debug('flush during shutdown failed', err);
    }
    try {
      if (s.metricsTimer) clearInterval(s.metricsTimer);
      s.runtime?.stop();
      s.remote?.stop();
      s.core?.stop();
      s.processErrors?.uninstall();
      s.removeListeners?.();
      s.exporter?.close();
    } catch (err) {
      log.debug('shutdown failed', err);
    }
  })();
  return s.shutdown;
}

/**
 * An OpenTelemetry API compatible tracer (for code written against `@opentelemetry/api` that
 * cannot use the global provider).
 * @param {string} [name]
 * @param {string} [version]
 */
function getTracer(name, version) {
  const s = state();
  if (s && s.provider) return s.provider.getTracer(name || API_SCOPE.name, version);
  return {
    startSpan: () => NOOP_SPAN,
    /** @param {...any} args */
    startActiveSpan: (...args) => {
      const fn = args[args.length - 1];
      return typeof fn === 'function' ? fn(NOOP_SPAN) : undefined;
    },
  };
}

/**
 * The settings assigned to this service in Opsvorn Fleet Automation (sampling rate, log level and
 * feature toggles), or undefined while none is assigned and the local settings apply.
 * @returns {import('./lib/fleet-config').RemoteSettings | undefined}
 */
function remoteConfig() {
  return running()?.fleet?.settings;
}

/**
 * Calls `listener` whenever the fleet remote configuration changes (with undefined when it is
 * unassigned). Returns a function that removes the listener.
 * @param {(settings: import('./lib/fleet-config').RemoteSettings | undefined) => void} listener
 * @returns {() => void}
 */
function onRemoteConfig(listener) {
  if (typeof listener !== 'function') return () => {};
  const set = listeners();
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

/**
 * A feature toggle of the fleet remote configuration, or `fallback` when it is not set.
 * @param {string} name
 * @param {boolean} [fallback]
 */
function toggle(name, fallback = false) {
  const toggles = remoteConfig()?.toggles;
  const v = toggles && Object.prototype.hasOwnProperty.call(toggles, name) ? toggles[name] : undefined;
  return typeof v === 'boolean' ? v : fallback;
}

const metrics = createMetricsApi(() => running()?.aggregator);

const api = {
  init,
  trace,
  startSpan,
  activeSpan,
  withSpan,
  inject,
  extract,
  recordException,
  flush,
  shutdown,
  getTracer,
  remoteConfig,
  onRemoteConfig,
  toggle,
  metrics,
  SpanKind: KIND,
  SpanStatusCode: STATUS,
  version: SDK_VERSION,
};

module.exports = api;
