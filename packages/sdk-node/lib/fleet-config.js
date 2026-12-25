// @ts-check
'use strict';

// Polls Opsvorn's fleet remote configuration for this service (`GET /v1/fleet/sdk-config`): the
// sampling rate, minimum log level and feature toggles an operator assigned to the service in
// Fleet Automation. Without an assigned configuration, or against a server without fleet
// management, the SDK keeps its local settings. The first poll also registers the service in the
// fleet inventory.

const { getJson, maxAge, isJson, DEFAULT_INTERVAL } = require('./poll');
const { debug } = require('./log');

/** Retry interval after the server rejected the ingest key. */
const AUTH_BACKOFF = 5 * 60_000;
const LOG_LEVELS = /** @type {const} */ (['debug', 'info', 'warn', 'error']);
/** OpenTelemetry severity numbers of the lowest record kept at each level. */
const LEVEL_SEVERITY = { debug: 5, info: 9, warn: 13, error: 17 };

/**
 * @typedef {object} RemoteSettings
 * @property {number} samplingRate fraction of traces to keep, 0..1
 * @property {'debug' | 'info' | 'warn' | 'error'} logLevel lowest log level sent to Opsvorn
 * @property {Record<string, boolean>} toggles feature toggles
 * @property {{ id: string, name: string, version: number }} config the fleet configuration they come from
 */

/**
 * Validates a `/v1/fleet/sdk-config` response; undefined when no configuration is assigned or the
 * body is not one.
 * @param {any} body
 * @returns {RemoteSettings | undefined}
 */
function parseSettings(body) {
  if (!body || typeof body !== 'object' || !body.config || typeof body.config !== 'object') return undefined;
  const c = body.config;
  if (typeof c.id !== 'string' || typeof c.version !== 'number') return undefined;
  const rate = body.samplingRate;
  const level = body.logLevel;
  /** @type {Record<string, boolean>} */
  const toggles = {};
  if (body.toggles && typeof body.toggles === 'object') {
    for (const [k, v] of Object.entries(body.toggles)) if (typeof v === 'boolean') toggles[k] = v;
  }
  // Frozen: remoteConfig() hands this object to application code.
  return Object.freeze({
    samplingRate: typeof rate === 'number' && Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 1) : 1,
    logLevel: LOG_LEVELS.includes(level) ? level : 'info',
    toggles: Object.freeze(toggles),
    config: Object.freeze({ id: c.id, name: typeof c.name === 'string' ? c.name : 'sdk', version: c.version }),
  });
}

/** @param {RemoteSettings | undefined} a @param {RemoteSettings | undefined} b */
function sameSettings(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

class FleetConfig {
  /**
   * @param {import('./config').Config} config
   * @param {string} sdkVersion
   * @param {(settings: RemoteSettings | undefined) => void} onChange called when the effective settings change
   */
  constructor(config, sdkVersion, onChange) {
    this.config = config;
    this.sdkVersion = sdkVersion;
    this.onChange = onChange;
    this.url = new URL(`${config.endpoint}/v1/fleet/sdk-config`);
    const q = this.url.searchParams;
    q.set('service', config.service);
    if (config.env) q.set('env', config.env);
    if (config.version) q.set('version', config.version);
    q.set('sdk', 'opsvorn');
    q.set('sdk_version', sdkVersion);
    q.set('language', 'nodejs');
    if (config.hostname) q.set('host', config.hostname);
    /** @type {string | undefined} */
    this.etag = undefined;
    /** @type {RemoteSettings | undefined} */
    this.settings = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    this.stopped = false;
    /** Outcome of the last poll, for tests and debug logging. */
    this.last = '';
  }

  start() {
    this.poll();
  }

  /** @param {number} ms */
  schedule(ms) {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.poll(), ms);
    this.timer.unref();
  }

  /** One poll; resolves once the response was applied and the next poll scheduled. */
  poll() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return getJson(this.url, this.config, this.sdkVersion, this.etag)
      .then((r) => this.schedule(this.apply(r)))
      .catch((err) => {
        this.last = `error: ${err && err.message}`;
        debug('fleet remote configuration poll failed', err);
        this.schedule(DEFAULT_INTERVAL);
      });
  }

  /**
   * @param {import('./poll').PollResponse} r
   * @returns {number} ms until the next poll
   */
  apply(r) {
    let next = maxAge(/** @type {string | undefined} */ (r.headers['cache-control'])) ?? DEFAULT_INTERVAL;
    if (r.status === 200 && isJson(r)) {
      let body;
      try {
        body = JSON.parse(r.body);
      } catch {
        body = undefined;
      }
      const etag = r.headers.etag;
      this.etag = typeof etag === 'string' ? etag : undefined;
      const settings = parseSettings(body);
      this.last = settings ? 'applied' : 'default';
      this.set(settings);
    } else if (r.status === 304) {
      this.last = 'not-modified';
    } else if (r.status === 404 || r.status === 200) {
      // A server without fleet management: 404, or the web UI's index.html when it serves the SPA.
      this.etag = undefined;
      this.last = 'missing';
      this.set(undefined);
    } else {
      this.last = `status ${r.status}`;
      debug(`fleet remote configuration: HTTP ${r.status}, keeping the current settings`);
      next = Math.max(next, r.status === 401 || r.status === 403 ? AUTH_BACKOFF : DEFAULT_INTERVAL);
    }
    return next;
  }

  /** @param {RemoteSettings | undefined} settings */
  set(settings) {
    if (sameSettings(settings, this.settings)) return;
    this.settings = settings;
    debug(
      settings
        ? `fleet remote configuration: ${settings.config.name} v${settings.config.version} (sampling ${settings.samplingRate}, log level ${settings.logLevel})`
        : 'fleet remote configuration: none assigned, using local settings',
    );
    try {
      this.onChange(settings);
    } catch (err) {
      debug('applying the fleet remote configuration failed', err);
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

module.exports = { FleetConfig, parseSettings, LEVEL_SEVERITY, AUTH_BACKOFF };
