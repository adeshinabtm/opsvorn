// @ts-check
'use strict';

// Polls Opsvorn's remote sampling endpoint (Jaeger strategy JSON) and feeds the sampler. A missing
// endpoint (404) or an unreachable server falls back to local settings.

const { parseStrategy } = require('./sampler');
const { debug } = require('./log');
const { getJson, maxAge, isJson, DEFAULT_INTERVAL } = require('./poll');

class RemoteSampling {
  /**
   * @param {import('./config').Config} config
   * @param {import('./sampler').Sampler} sampler
   * @param {string} sdkVersion
   */
  constructor(config, sampler, sdkVersion) {
    this.config = config;
    this.sampler = sampler;
    this.sdkVersion = sdkVersion;
    this.url = new URL(`${config.endpoint}/sampling`);
    this.url.searchParams.set('service', config.service);
    /** @type {string | undefined} */
    this.etag = undefined;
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

  poll() {
    this.fetch()
      .then((r) => this.apply(r))
      .catch((err) => {
        this.last = `error: ${err && err.message}`;
        debug('remote sampling poll failed', err);
        this.schedule(DEFAULT_INTERVAL);
      });
  }

  /** @param {import('./poll').PollResponse} r */
  apply(r) {
    let next = maxAge(/** @type {string | undefined} */ (r.headers['cache-control'])) ?? DEFAULT_INTERVAL;
    // A server without the endpoint answers 404, or the web UI's index.html when it serves the SPA.
    if (r.status === 200 && isJson(r)) {
      let strategy;
      try {
        strategy = parseStrategy(JSON.parse(r.body));
      } catch {
        strategy = undefined;
      }
      this.sampler.setRemote(strategy);
      const etag = r.headers.etag;
      this.etag = typeof etag === 'string' ? etag : undefined;
      this.last = strategy ? 'applied' : 'empty';
      debug(`remote sampling: ${strategy ? `applied ${r.body.slice(0, 300)}` : 'no usable strategy, using local settings'}`);
    } else if (r.status === 304) {
      this.last = 'not-modified';
    } else if (r.status === 404 || r.status === 200) {
      this.sampler.setRemote(undefined);
      this.etag = undefined;
      this.last = 'missing';
    } else {
      this.last = `status ${r.status}`;
      debug(`remote sampling: HTTP ${r.status}, keeping the current strategy`);
      next = Math.max(next, DEFAULT_INTERVAL);
    }
    this.schedule(next);
  }

  /** @returns {Promise<import('./poll').PollResponse>} */
  fetch() {
    return getJson(this.url, this.config, this.sdkVersion, this.etag);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

module.exports = { RemoteSampling, maxAge };
