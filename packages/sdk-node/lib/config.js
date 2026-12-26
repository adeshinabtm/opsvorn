// @ts-check
'use strict';

// Configuration: init() options > OPSVORN_* > OTEL_* > DD_* environment variables > defaults.
// Invalid values are ignored (and reported under OPSVORN_DEBUG).

const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');

/**
 * @typedef {object} InitOptions
 * @property {boolean} [enabled]
 * @property {boolean} [debug]
 * @property {boolean} [startupLogs]
 * @property {string} [endpoint]
 * @property {string} [ingestKey]
 * @property {string} [service]
 * @property {string} [env]
 * @property {string} [version]
 * @property {Record<string, string | number | boolean> | string} [tags]
 * @property {number} [sampleRate]
 * @property {string[] | string} [propagation]
 * @property {boolean} [remoteSampling]
 * @property {boolean} [remoteConfig]
 * @property {boolean} [logsInjection]
 * @property {boolean} [logsCapture]
 * @property {boolean} [consoleCapture]
 * @property {boolean} [runtimeMetrics]
 * @property {string[] | string} [instrumentations]
 * @property {boolean} [middlewareSpans]
 * @property {string} [gitRepositoryUrl]
 * @property {string} [gitCommitSha]
 * @property {string} [appRoot]
 * @property {string} [hostname]
 * @property {number} [flushInterval]
 * @property {number} [exportTimeout]
 * @property {boolean} [profiling]
 * @property {number} [profilingInterval]
 * @property {boolean} [exceptionReplay]
 * @property {boolean} [debugger]
 * @property {string[] | string} [debuggerRedactedNames]
 * @property {Record<string, string>} [headers]
 */

/**
 * @typedef {object} Config
 * @property {boolean} enabled
 * @property {boolean} debug
 * @property {boolean} startupLogs
 * @property {string} endpoint base URL without a trailing slash
 * @property {{ traces: string, logs: string, metrics: string }} endpoints
 * @property {string | undefined} ingestKey
 * @property {Record<string, string>} headers extra export headers
 * @property {string} service
 * @property {string | undefined} env
 * @property {string | undefined} version
 * @property {Record<string, string>} tags
 * @property {number} sampleRate
 * @property {string[]} propagation inject styles
 * @property {boolean} remoteSampling
 * @property {boolean} remoteConfig poll the fleet remote configuration (sampling rate, log level, toggles)
 * @property {boolean} logsInjection
 * @property {boolean} logsCapture
 * @property {boolean} consoleCapture
 * @property {boolean} runtimeMetrics
 * @property {{ only: Set<string> | null, disabled: Set<string> }} instrumentations
 * @property {boolean} middlewareSpans
 * @property {string | undefined} gitRepositoryUrl
 * @property {string | undefined} gitCommitSha
 * @property {string} appRoot
 * @property {boolean} appRootExplicit true when set with `appRoot` / OPSVORN_APP_ROOT
 * @property {string} hostname
 * @property {number} flushInterval ms
 * @property {number} exportTimeout ms
 * @property {boolean} profiling
 * @property {number} profilingInterval ms between CPU profile uploads
 * @property {boolean} exceptionReplay
 * @property {boolean} debugger accept log points and metric points of the live debugger
 * @property {string[]} debuggerRedactedNames more names of fields and variables it hides
 */

const DEFAULT_ENDPOINT = 'http://localhost:3000';
const PROPAGATION_STYLES = new Set(['tracecontext', 'datadog', 'b3', 'b3multi']);

const INSTRUMENTATION_ALIASES = /** @type {Record<string, string>} */ ({
  https: 'http',
  undici: 'fetch',
  postgres: 'pg',
  'pg-pool': 'pg',
  '@redis/client': 'redis',
  'node-redis': 'redis',
  mysql: 'mysql2',
  '@koa/router': 'koa',
  'koa-router': 'koa',
  '@opentelemetry/api': 'otel',
  opentelemetry: 'otel',
  amqp: 'amqplib',
  kafka: 'kafkajs',
  'aws-sdk': 'aws',
});

/** @param {string} name */
function canonicalInstrumentation(name) {
  const n = name.trim().toLowerCase().replace(/^@opentelemetry\/instrumentation-/, '');
  return INSTRUMENTATION_ALIASES[n] ?? n;
}

/** @param {string} name @param {unknown} value @param {string} [why] */
function bad(name, value, why) {
  log.debug(`ignoring ${name}=${JSON.stringify(value)}${why ? ` (${why})` : ''}`);
}

/**
 * First non-empty environment variable among `names`.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} names
 * @returns {{ name: string, value: string } | undefined}
 */
function firstEnv(env, names) {
  for (const name of names) {
    const v = env[name];
    if (typeof v === 'string' && v.trim() !== '') return { name, value: v.trim() };
  }
  return undefined;
}

/** @param {string} raw @returns {boolean | undefined} */
function parseBool(raw) {
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return undefined;
}

/** @param {string} raw @returns {number | undefined} */
function parseNumber(raw) {
  if (!/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * `k:v,k2:v2` (Opsvorn/Datadog; DD also allows spaces as separators).
 * @param {string} raw
 * @param {boolean} spaces
 */
function parseColonTags(raw, spaces) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of raw.split(spaces ? /[,\s]+/ : ',')) {
    const item = part.trim();
    if (!item) continue;
    const i = item.indexOf(':');
    const key = (i === -1 ? item : item.slice(0, i)).trim();
    const value = i === -1 ? '' : item.slice(i + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

/** `k=v,k2=v2` with percent-encoded values (OTEL_RESOURCE_ATTRIBUTES, OTLP headers). @param {string} raw */
function parseEqualsList(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of raw.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep the raw value
    }
    if (key) out[key] = value;
  }
  return out;
}

/** @param {string} start @returns {string | undefined} directory containing the nearest package.json */
function findPackageRoot(start) {
  let dir = start;
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** @param {string} dir @returns {Record<string, any> | undefined} */
function readPackageJson(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg && typeof pkg === 'object' ? pkg : undefined;
  } catch {
    return undefined;
  }
}

/** The application root: nearest package.json above the main script, else the working directory. */
function detectAppRoot() {
  const main = process.argv[1];
  if (main) {
    const dir = findPackageRoot(path.dirname(path.resolve(main)));
    // The SDK's own package (e.g. `node node_modules/@opsvorn/sdk-node/...`) is not the app.
    if (dir && !dir.split(path.sep).includes('node_modules')) return dir;
  }
  return findPackageRoot(process.cwd()) ?? process.cwd();
}

/** @param {string} name */
function serviceFromPackageName(name) {
  return name.replace(/^@/, '').replace(/\//g, '-');
}

/** @param {string} raw @returns {string | undefined} */
function normalizeEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  let s = url.toString().replace(/\/+$/, '');
  s = s.replace(/\/v1\/(traces|logs|metrics)$/, '');
  return s;
}

/**
 * @param {string[] | string} raw
 * @param {boolean} datadog DD_TRACE_PROPAGATION_STYLE semantics ("b3" = multi header)
 * @param {string} source
 * @returns {string[] | undefined}
 */
function parsePropagation(raw, datadog, source) {
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  /** @type {string[]} */
  const out = [];
  for (const item of items) {
    let s = String(item).trim().toLowerCase();
    if (!s) continue;
    if (s === 'none') return [];
    if (s === 'b3 single header' || s === 'b3single') s = 'b3';
    else if (datadog && s === 'b3') s = 'b3multi';
    else if (s === 'w3c' || s === 'traceparent') s = 'tracecontext';
    else if (s === 'b3 multi header') s = 'b3multi';
    if (s === 'baggage') continue; // baggage is not propagated by this SDK
    if (!PROPAGATION_STYLES.has(s)) {
      bad(source, item, 'unknown propagation style');
      continue;
    }
    if (!out.includes(s)) out.push(s);
  }
  return out.length ? out : undefined;
}

/**
 * Sample rate from OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG.
 * @param {NodeJS.ProcessEnv} env
 * @returns {number | undefined}
 */
function otelSampleRate(env) {
  const sampler = firstEnv(env, ['OTEL_TRACES_SAMPLER']);
  if (!sampler) return undefined;
  const name = sampler.value.toLowerCase();
  if (name === 'always_on' || name === 'parentbased_always_on') return 1;
  if (name === 'always_off' || name === 'parentbased_always_off') return 0;
  if (name === 'traceidratio' || name === 'parentbased_traceidratio') {
    const arg = firstEnv(env, ['OTEL_TRACES_SAMPLER_ARG']);
    if (!arg) return 1;
    const n = parseNumber(arg.value);
    if (n === undefined || n < 0 || n > 1) {
      bad(arg.name, arg.value, 'expected a number between 0 and 1');
      return undefined;
    }
    return n;
  }
  bad(sampler.name, sampler.value, 'unsupported sampler');
  return undefined;
}

/**
 * The OPSVORN_* variables were called VIGIL_* before; the old names still work.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function withFormerNames(env) {
  const out = { ...env };
  for (const name of Object.keys(env)) if (name.startsWith('VIGIL_')) out[`OPSVORN_${name.slice(6)}`] ??= env[name];
  return out;
}

/**
 * @param {InitOptions} [options]
 * @param {NodeJS.ProcessEnv} [environment]
 * @returns {Config}
 */
function loadConfig(options = {}, environment = process.env) {
  const env = withFormerNames(environment);
  const opts = options && typeof options === 'object' ? options : {};

  /**
   * @param {keyof InitOptions} key
   * @param {string[]} names
   * @param {boolean} fallback
   */
  const bool = (key, names, fallback) => {
    const o = opts[key];
    if (typeof o === 'boolean') return o;
    if (o !== undefined) bad(`init({ ${key} })`, o, 'expected a boolean');
    for (const name of names) {
      const e = firstEnv(env, [name]);
      if (!e) continue;
      const v = parseBool(e.value);
      if (v !== undefined) return v;
      bad(e.name, e.value, 'expected true or false');
    }
    return fallback;
  };

  /**
   * @param {keyof InitOptions} key
   * @param {string[]} names
   * @returns {string | undefined}
   */
  const str = (key, names) => {
    const o = opts[key];
    if (typeof o === 'string' && o.trim()) return o.trim();
    if (o !== undefined && o !== '') bad(`init({ ${key} })`, o, 'expected a string');
    return firstEnv(env, names)?.value;
  };

  /**
   * @param {keyof InitOptions} key
   * @param {string[]} names
   * @param {number} fallback
   * @param {number} min
   * @param {number} max
   */
  const num = (key, names, fallback, min, max) => {
    const o = opts[key];
    if (typeof o === 'number' && Number.isFinite(o) && o >= min && o <= max) return o;
    if (o !== undefined) bad(`init({ ${key} })`, o, `expected a number between ${min} and ${max}`);
    for (const name of names) {
      const e = firstEnv(env, [name]);
      if (!e) continue;
      const v = parseNumber(e.value);
      if (v !== undefined && v >= min && v <= max) return v;
      bad(e.name, e.value, `expected a number between ${min} and ${max}`);
    }
    return fallback;
  };

  const debug = bool('debug', ['OPSVORN_DEBUG', 'DD_TRACE_DEBUG'], false) || /^debug$/i.test(env.OTEL_LOG_LEVEL ?? '');
  log.setDebug(debug);

  let enabled = bool('enabled', ['OPSVORN_ENABLED'], true);
  if (opts.enabled === undefined && !firstEnv(env, ['OPSVORN_ENABLED']) && parseBool(env.OTEL_SDK_DISABLED ?? '') === true) enabled = false;

  let appRootExplicit = false;
  const appRoot = (() => {
    const o = str('appRoot', ['OPSVORN_APP_ROOT']);
    if (o) {
      const p = path.resolve(o);
      if (fs.existsSync(p)) {
        appRootExplicit = true;
        return p;
      }
      bad('appRoot', o, 'directory does not exist');
    }
    return detectAppRoot();
  })();
  const pkg = readPackageJson(appRoot);

  // Resource attributes and tags. Lowest priority first so later sources override.
  const otelResource = parseEqualsList(env.OTEL_RESOURCE_ATTRIBUTES ?? '');
  const ddTags = parseColonTags(env.DD_TAGS ?? '', true);
  const opsvornTags = parseColonTags(env.OPSVORN_TAGS ?? '', false);
  /** @type {Record<string, string>} */
  let optTags = {};
  if (typeof opts.tags === 'string') optTags = parseColonTags(opts.tags, false);
  else if (opts.tags && typeof opts.tags === 'object') {
    for (const [k, v] of Object.entries(opts.tags)) if (v !== undefined && v !== null) optTags[k] = String(v);
  } else if (opts.tags !== undefined) bad('init({ tags })', opts.tags, 'expected an object or "k:v,k2:v2"');

  const SPECIAL = new Set(['service', 'env', 'version', 'service.name', 'service.version', 'deployment.environment', 'deployment.environment.name']);
  /** @type {Record<string, string>} */
  const tags = {};
  for (const source of [ddTags, otelResource, opsvornTags, optTags]) {
    for (const [k, v] of Object.entries(source)) if (!SPECIAL.has(k)) tags[k] = v;
  }
  /** @param {string[]} keys @returns {string | undefined} */
  const tagged = (keys) => {
    for (const source of [optTags, opsvornTags, otelResource, ddTags]) {
      for (const k of keys) if (source[k]) return source[k];
    }
    return undefined;
  };

  const service =
    str('service', ['OPSVORN_SERVICE', 'OTEL_SERVICE_NAME']) ??
    otelResource['service.name'] ??
    firstEnv(env, ['DD_SERVICE'])?.value ??
    tagged(['service', 'service.name']) ??
    (typeof pkg?.name === 'string' && pkg.name ? serviceFromPackageName(pkg.name) : undefined) ??
    'node';
  const envName =
    str('env', ['OPSVORN_ENV']) ??
    otelResource['deployment.environment.name'] ??
    otelResource['deployment.environment'] ??
    firstEnv(env, ['DD_ENV'])?.value ??
    tagged(['env', 'deployment.environment.name', 'deployment.environment']);
  const version =
    str('version', ['OPSVORN_VERSION']) ??
    otelResource['service.version'] ??
    firstEnv(env, ['DD_VERSION'])?.value ??
    tagged(['version', 'service.version']) ??
    (typeof pkg?.version === 'string' && pkg.version ? pkg.version : undefined);

  // Endpoint and auth.
  let endpoint = DEFAULT_ENDPOINT;
  let endpointExplicit = false;
  {
    const candidates = [
      ['init({ endpoint })', typeof opts.endpoint === 'string' ? opts.endpoint : undefined],
      ['OPSVORN_ENDPOINT', env.OPSVORN_ENDPOINT],
      ['OTEL_EXPORTER_OTLP_ENDPOINT', env.OTEL_EXPORTER_OTLP_ENDPOINT],
    ];
    for (const [name, raw] of candidates) {
      if (!raw || !raw.trim()) continue;
      const n = normalizeEndpoint(raw.trim());
      if (n) {
        endpoint = n;
        endpointExplicit = name !== 'OTEL_EXPORTER_OTLP_ENDPOINT';
        break;
      }
      bad(String(name), raw, 'expected an http(s) URL');
    }
  }
  /** @param {'traces' | 'logs' | 'metrics'} signal */
  const signalEndpoint = (signal) => {
    if (!endpointExplicit) {
      const name = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`;
      const raw = env[name];
      if (raw && raw.trim()) {
        try {
          const u = new URL(raw.trim());
          if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
        } catch {
          // fall through
        }
        bad(name, raw, 'expected an http(s) URL');
      }
    }
    return `${endpoint}/v1/${signal}`;
  };

  const otlpHeaders = parseEqualsList(env.OTEL_EXPORTER_OTLP_HEADERS ?? '');
  /** @type {Record<string, string>} */
  const headers = {};
  let headerKey;
  for (const [k, v] of Object.entries(otlpHeaders)) {
    if (k.toLowerCase() === 'authorization') {
      const m = /^bearer\s+(.+)$/i.exec(v);
      if (m) headerKey = m[1];
      else headers[k] = v;
    } else headers[k] = v;
  }
  if (opts.headers && typeof opts.headers === 'object') Object.assign(headers, opts.headers);
  let ingestKey = str('ingestKey', ['OPSVORN_INGEST_KEY']) ?? headerKey;
  if (!ingestKey && env.DD_API_KEY && env.DD_API_KEY.startsWith('vgi_')) ingestKey = env.DD_API_KEY.trim();

  // Sampling.
  let sampleRate = 1;
  {
    const o = opts.sampleRate;
    if (typeof o === 'number' && o >= 0 && o <= 1) sampleRate = o;
    else {
      if (o !== undefined) bad('init({ sampleRate })', o, 'expected a number between 0 and 1');
      const v = firstEnv(env, ['OPSVORN_SAMPLE_RATE']);
      const parsed = v ? parseNumber(v.value) : undefined;
      if (v && (parsed === undefined || parsed < 0 || parsed > 1)) bad(v.name, v.value, 'expected a number between 0 and 1');
      if (parsed !== undefined && parsed >= 0 && parsed <= 1) sampleRate = parsed;
      else {
        const otel = otelSampleRate(env);
        if (otel !== undefined) sampleRate = otel;
        else {
          const dd = firstEnv(env, ['DD_TRACE_SAMPLE_RATE']);
          const n = dd ? parseNumber(dd.value) : undefined;
          if (dd && (n === undefined || n < 0 || n > 1)) bad(dd.name, dd.value, 'expected a number between 0 and 1');
          else if (n !== undefined) sampleRate = n;
        }
      }
    }
  }

  // Propagation (inject styles; extraction always understands every supported format).
  let propagation = ['tracecontext', 'datadog'];
  {
    /** @type {Array<[string, string[] | string | undefined, boolean]>} */
    const candidates = [
      ['init({ propagation })', opts.propagation, false],
      ['OPSVORN_PROPAGATION', env.OPSVORN_PROPAGATION, false],
      ['OTEL_PROPAGATORS', env.OTEL_PROPAGATORS, false],
      ['DD_TRACE_PROPAGATION_STYLE', env.DD_TRACE_PROPAGATION_STYLE, true],
    ];
    for (const [name, raw, dd] of candidates) {
      if (raw === undefined || (typeof raw === 'string' && !raw.trim())) continue;
      if (typeof raw === 'string' && raw.trim().toLowerCase() === 'none') {
        propagation = [];
        break;
      }
      const parsed = parsePropagation(raw, dd, name);
      if (parsed) {
        propagation = parsed;
        break;
      }
    }
  }

  // Instrumentations.
  /** @type {Set<string> | null} */
  let only = null;
  const disabled = new Set();
  {
    /** @param {string[] | string | undefined} raw @param {string} source */
    const apply = (raw, source) => {
      if (raw === undefined) return;
      const items = Array.isArray(raw) ? raw : String(raw).split(',');
      /** @type {Set<string>} */
      const plain = new Set();
      for (const item of items) {
        const s = String(item).trim();
        if (!s) continue;
        if (s.startsWith('-') || s.startsWith('!')) disabled.add(canonicalInstrumentation(s.slice(1)));
        else plain.add(canonicalInstrumentation(s.replace(/^\+/, '')));
      }
      if (plain.size && !only) only = plain;
      else if (plain.size) log.debug(`${source}: enabled list ignored, an earlier setting already restricts instrumentations`);
    };
    if (opts.instrumentations !== undefined && !Array.isArray(opts.instrumentations) && typeof opts.instrumentations !== 'string') {
      bad('init({ instrumentations })', opts.instrumentations, 'expected an array or a comma-separated string');
    } else apply(opts.instrumentations, 'init({ instrumentations })');
    apply(env.OPSVORN_INSTRUMENTATIONS, 'OPSVORN_INSTRUMENTATIONS');
    apply(env.OTEL_NODE_ENABLED_INSTRUMENTATIONS, 'OTEL_NODE_ENABLED_INSTRUMENTATIONS');
    for (const name of [env.OTEL_NODE_DISABLED_INSTRUMENTATIONS, env.DD_TRACE_DISABLED_PLUGINS]) {
      if (name) for (const s of name.split(',')) if (s.trim()) disabled.add(canonicalInstrumentation(s));
    }
  }

  const hostname = str('hostname', ['OPSVORN_HOSTNAME', 'DD_HOSTNAME']) ?? otelResource['host.name'] ?? safeHostname();

  return {
    enabled,
    debug,
    startupLogs: bool('startupLogs', ['OPSVORN_STARTUP_LOGS', 'DD_TRACE_STARTUP_LOGS'], true),
    endpoint,
    endpoints: { traces: signalEndpoint('traces'), logs: signalEndpoint('logs'), metrics: signalEndpoint('metrics') },
    ingestKey,
    headers,
    service,
    env: envName,
    version,
    tags,
    sampleRate,
    propagation,
    remoteSampling: bool('remoteSampling', ['OPSVORN_REMOTE_SAMPLING'], true),
    remoteConfig: bool('remoteConfig', ['OPSVORN_REMOTE_CONFIG'], true),
    logsInjection: bool('logsInjection', ['OPSVORN_LOGS_INJECTION', 'DD_LOGS_INJECTION'], true),
    logsCapture: bool('logsCapture', ['OPSVORN_LOGS_CAPTURE'], true),
    consoleCapture: bool('consoleCapture', ['OPSVORN_CONSOLE_CAPTURE'], false),
    runtimeMetrics: bool('runtimeMetrics', ['OPSVORN_RUNTIME_METRICS', 'DD_RUNTIME_METRICS_ENABLED'], true),
    instrumentations: { only, disabled },
    middlewareSpans: bool('middlewareSpans', ['OPSVORN_MIDDLEWARE_SPANS'], false),
    gitRepositoryUrl: str('gitRepositoryUrl', ['OPSVORN_GIT_REPOSITORY_URL', 'DD_GIT_REPOSITORY_URL']),
    gitCommitSha: str('gitCommitSha', ['OPSVORN_GIT_COMMIT_SHA', 'DD_GIT_COMMIT_SHA']),
    appRoot,
    appRootExplicit,
    hostname,
    flushInterval: num('flushInterval', ['OPSVORN_FLUSH_INTERVAL', 'OTEL_BSP_SCHEDULE_DELAY'], 5000, 100, 600_000),
    exportTimeout: num('exportTimeout', ['OPSVORN_EXPORT_TIMEOUT', 'OTEL_EXPORTER_OTLP_TIMEOUT'], 10_000, 100, 120_000),
    profiling: bool('profiling', ['OPSVORN_PROFILING', 'DD_PROFILING_ENABLED'], false),
    profilingInterval: num('profilingInterval', ['OPSVORN_PROFILING_INTERVAL'], 60_000, 1000, 600_000),
    exceptionReplay: bool('exceptionReplay', ['OPSVORN_EXCEPTION_REPLAY'], false),
    debugger: bool('debugger', ['OPSVORN_DEBUGGER', 'DD_DYNAMIC_INSTRUMENTATION_ENABLED'], false),
    debuggerRedactedNames: redactedNames(opts.debuggerRedactedNames ?? env.OPSVORN_DEBUGGER_REDACTED_NAMES ?? env.DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS),
  };
}

/** @param {unknown} raw @returns {string[]} */
function redactedNames(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return list.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
}

function safeHostname() {
  try {
    return os.hostname();
  } catch {
    return 'localhost';
  }
}

/**
 * @param {Config} config
 * @param {string} name integration name
 */
function instrumentationEnabled(config, name) {
  const { only, disabled } = config.instrumentations;
  if (disabled.has(name)) return false;
  return !only || only.has(name);
}

module.exports = {
  loadConfig,
  instrumentationEnabled,
  readPackageJson,
  findPackageRoot,
  parseColonTags,
  parseEqualsList,
  DEFAULT_ENDPOINT,
};
