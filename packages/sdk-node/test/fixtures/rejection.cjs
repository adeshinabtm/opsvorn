'use strict';
// Started by test/process-errors.test.js under each --unhandled-rejections mode, with and without
// the SDK: rejects a promise nobody handles (REASON=string for a non-error reason), then keeps the
// process alive briefly so the non-crashing modes can be told apart.
// LISTENER=exit|rethrow adds the two usual 'unhandledRejection' listeners.
if (process.env.LISTENER === 'exit') {
  process.on('unhandledRejection', (err) => {
    process.stderr.write(`fatal: ${err.message}\n`);
    process.exit(2);
  });
} else if (process.env.LISTENER === 'rethrow') {
  process.on('unhandledRejection', (err) => {
    throw err;
  });
}
const reason = process.env.REASON === 'string' ? 'plain string reason' : new Error('payment provider timeout');
Promise.reject(reason);
setTimeout(() => process.stdout.write('still running\n'), 50);
