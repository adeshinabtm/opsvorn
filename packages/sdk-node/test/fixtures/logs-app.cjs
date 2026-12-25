'use strict';
// Started with `-r register.cjs` by test/logs.test.js: logs through pino, winston and console outside
// and inside a span, then exits.
const pino = require('pino');
const winston = require('winston');
const sdk = require('@opsvorn/sdk-node');

const log = pino({ name: 'api' }).child({ requestId: 'r-1' });
const httpLog = pino({ name: 'http', serializers: { req: (r) => ({ method: r.method, url: r.url }) }, redact: ['secret', 'user.password'] });
const wlog = winston.createLogger({
  level: 'debug',
  format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.splat(), winston.format.json()),
  defaultMeta: { component: 'billing' },
  transports: [new winston.transports.Console()],
});

log.info('outside any span');
sdk.trace('checkout', () => {
  log.info({ cart: { items: 3, total: 9.5 } }, 'cart priced');
  log.debug('below the level: neither printed nor exported');
  log.warn('slow inventory');
  log.error(new Error('card declined'), 'payment failed');
  httpLog.info({ req: { method: 'GET', url: '/cart', headers: { cookie: 'session=abc' } }, secret: 'hunter2', user: { id: 7, password: 'pw' } }, 'request served');
  wlog.info('invoice %s created', 'inv_1', { amount: 42 });
  wlog.error(new Error('ledger offline'));
  wlog.silly('below the level');
  console.log('console line %d', 42);
  console.error('console failure', new Error('console boom'));
});
