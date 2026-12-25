// @ts-check
'use strict';

// Conditional GET used by the pollers (remote sampling, fleet remote configuration): sends the ingest
// key, the configured extra headers and If-None-Match, outside of any trace, on an unref'd socket.

const { httpRequest, httpsRequest } = require('./exporter');
const ctxm = require('./context');

const DEFAULT_INTERVAL = 60_000;
const MIN_INTERVAL = 15_000;
const MAX_INTERVAL = 3_600_000;
const MAX_BODY = 1 << 20;

/** Poll interval from a Cache-Control header, between 15 s and 1 h. @param {string | undefined} cc @returns {number | undefined} */
function maxAge(cc) {
  const m = cc ? /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cc) : null;
  return m ? Math.min(Math.max(Number(m[1]) * 1000, MIN_INTERVAL), MAX_INTERVAL) : undefined;
}

/**
 * @typedef {object} PollResponse
 * @property {number} status
 * @property {string} body
 * @property {import('http').IncomingHttpHeaders} headers
 */

/** @param {PollResponse} r */
function isJson(r) {
  return /json/i.test(String(r.headers['content-type'] || ''));
}

/**
 * @param {URL} url
 * @param {{ headers: Record<string, string>, ingestKey?: string, exportTimeout: number }} config
 * @param {string} sdkVersion
 * @param {string | undefined} etag
 * @returns {Promise<PollResponse>}
 */
function getJson(url, config, sdkVersion, etag) {
  return new Promise((resolve, reject) => {
    ctxm.run(ctxm.suppressed(ctxm.ROOT), () => {
      /** @type {Record<string, string>} */
      const headers = { ...config.headers, accept: 'application/json', 'user-agent': `opsvorn-sdk-node/${sdkVersion}` };
      if (config.ingestKey) headers.authorization = `Bearer ${config.ingestKey}`;
      if (etag) headers['if-none-match'] = etag;
      const secure = url.protocol === 'https:';
      const req = (secure ? httpsRequest : httpRequest)(
        {
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || (secure ? 443 : 80),
          path: url.pathname + url.search,
          method: 'GET',
          headers,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            if (body.length < MAX_BODY) body += c;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
          res.on('error', reject);
        },
      );
      req.setTimeout(config.exportTimeout, () => req.destroy(new Error(`GET ${url.pathname} timed out`)));
      req.on('socket', (s) => s.unref());
      req.on('error', reject);
      req.end();
    });
  });
}

module.exports = { getJson, maxAge, isJson, DEFAULT_INTERVAL, MIN_INTERVAL, MAX_INTERVAL };
