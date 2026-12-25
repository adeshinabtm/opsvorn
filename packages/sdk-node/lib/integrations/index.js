// @ts-check
'use strict';

// The bundled instrumentations, in setup order.

const { instrumentationEnabled } = require('../config');
const { debug } = require('../log');

/** @type {import('./util').Integration[]} */
const ALL = [
  require('./http'),
  require('./fetch'),
  require('./express'),
  require('./fastify'),
  require('./koa'),
  require('./pg'),
  require('./mysql2'),
  require('./ioredis'),
  require('./redis'),
  require('./pino'),
  require('./winston'),
  require('./bunyan'),
  require('./console'),
  require('./otel'),
];

/**
 * Sets up every enabled integration; returns their names.
 * @param {import('./util').Agent} agent
 * @returns {string[]}
 */
function setupIntegrations(agent) {
  /** @type {string[]} */
  const enabled = [];
  for (const integration of ALL) {
    if (!instrumentationEnabled(agent.config, integration.name)) continue;
    if (integration.logs && !agent.logs && !agent.injection) continue;
    try {
      integration.setup(agent);
      enabled.push(integration.name);
    } catch (err) {
      debug(`instrumentation ${integration.name} failed to set up`, err);
    }
  }
  return enabled;
}

/** Names accepted by OPSVORN_INSTRUMENTATIONS / OPSVORN_DISABLED_INSTRUMENTATIONS. */
const NAMES = ALL.map((i) => i.name);

module.exports = { ALL, NAMES, setupIntegrations };
