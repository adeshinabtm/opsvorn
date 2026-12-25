// @ts-check
'use strict';

// console.log & co. as log records (opt-in: OPSVORN_CONSOLE_CAPTURE=true). The output itself is
// unchanged; the SDK's own diagnostics bypass console, so they are never captured.

const nodeUtil = require('util');
const shimmer = require('../shimmer');
const logs = require('../logs');
const { debug } = require('../log');

const SCOPE_NAME = '@opsvorn/sdk-node/console';
const METHODS = /** @type {const} */ ([
  ['log', logs.SEVERITY.INFO, 'INFO'],
  ['info', logs.SEVERITY.INFO, 'INFO'],
  ['warn', logs.SEVERITY.WARN, 'WARN'],
  ['error', logs.SEVERITY.ERROR, 'ERROR'],
  ['debug', logs.SEVERITY.DEBUG, 'DEBUG'],
  ['trace', logs.SEVERITY.TRACE, 'TRACE'],
]);

/** @type {import('./util').Integration} */
module.exports = {
  name: 'console',
  logs: true,
  setup(agent) {
    const sink = agent.logs;
    if (!agent.config.consoleCapture || !sink) return;
    const scope = { name: SCOPE_NAME };
    let inside = false;
    for (const [method, severity, severityText] of METHODS) {
      shimmer.wrap(console, method, (orig) =>
        /** @this {unknown} */
        function consoleWithCapture(/** @type {unknown[]} */ ...args) {
          if (!inside) {
            inside = true;
            try {
              /** @type {Record<string, unknown>} */
              const attributes = {};
              const err = args.find(logs.isError);
              if (err) Object.assign(attributes, logs.exceptionAttributes(err));
              sink.emit({ severity, severityText, body: nodeUtil.format(...args), attributes, logger: 'console', scope });
            } catch (e) {
              debug('console capture failed', e);
            } finally {
              inside = false;
            }
          }
          return Reflect.apply(orig, this, args);
        },
      );
    }
  },
};
