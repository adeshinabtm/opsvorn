// @ts-check
'use strict';

const os = require('os');
const path = require('path');
const { detectVcs } = require('./vcs');

/**
 * Resource attributes. Traces get the full set; logs and metrics get a lean set because Opsvorn turns
 * every resource attribute except service/env/version/host into a tag on those signals.
 * @param {import('./config').Config} config
 * @param {Record<string, any> | undefined} pkg the app's package.json
 * @param {string} sdkVersion
 */
function buildResource(config, pkg, sdkVersion) {
  /** @type {Record<string, string | number>} */
  const lean = { 'service.name': config.service, 'host.name': config.hostname };
  if (config.version) lean['service.version'] = config.version;
  if (config.env) lean['deployment.environment.name'] = config.env;
  for (const [k, v] of Object.entries(config.tags)) if (!(k in lean)) lean[k] = v;

  /** @type {Record<string, string | number>} */
  const full = {
    ...lean,
    'telemetry.sdk.name': 'opsvorn',
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.version': sdkVersion,
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.versions.node,
    'process.runtime.description': 'Node.js',
    'process.pid': process.pid,
    'process.executable.name': path.basename(process.execPath),
    'os.type': os.platform(),
    'host.arch': process.arch,
  };
  if (process.argv[1]) full['process.command'] = process.argv[1];
  const vcs = detectVcs(config, pkg);
  if (vcs.url) full['vcs.repository.url.full'] = vcs.url;
  if (vcs.sha) full['vcs.ref.head.revision'] = vcs.sha;
  return { full, lean, vcs };
}

module.exports = { buildResource };
