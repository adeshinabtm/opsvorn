'use strict';
// Started by test/process-errors.test.js with SCENARIO set. BASELINE=1 runs it without the SDK, to
// compare what Node prints and how the process exits.
const sdk = process.env.BASELINE ? undefined : require('@opsvorn/sdk-node');
const trace = sdk ? sdk.trace : (name, fn) => fn({ setAttribute() {} }, () => {});

switch (process.env.SCENARIO) {
  case 'uncaught':
    // An exception escapes a timer started inside an open callback-style span.
    trace('nightly import', (span, done) => {
      span.setAttribute('import.batch', 7);
      setTimeout(function parseBatch() {
        throw new Error('corrupt batch');
      }, 5);
    });
    break;
  case 'rejection':
    // A promise rejected inside an open span that nobody handles.
    trace('charge card', () => {
      setTimeout(() => {
        Promise.reject(new Error('gateway down'));
      }, 5);
    });
    break;
  case 'handled':
    process.on('uncaughtException', (err) => process.stderr.write(`handled: ${err.message}\n`));
    setTimeout(() => {
      throw new Error('corrupt batch');
    }, 5);
    setTimeout(() => trace('after the error', () => {}), 30);
    break;
  case 'exit':
    trace('migrate', () => {});
    sdk?.metrics.increment('migrations.run');
    process.exit(3);
    break;
  case 'natural':
    trace('one-off task', () => {});
    break;
  case 'sigterm':
    require('node:http')
      .createServer()
      .listen(0, '127.0.0.1', () => {
        trace('startup', () => {});
        process.on('SIGTERM', () => {
          (sdk ? sdk.shutdown() : Promise.resolve()).then(() => process.exit(0));
        });
        process.stdout.write('ready\n');
      });
    break;
  default:
    throw new Error(`unknown SCENARIO ${process.env.SCENARIO}`);
}
