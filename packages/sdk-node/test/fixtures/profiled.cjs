'use strict';
// Started by test/profiling.test.js: burns CPU in spinHot() for RUN_MS, then exits on its own, after
// shutdown() with EXIT=shutdown, with process.exit() with EXIT=exit, or by throwing with EXIT=throw.
// WORKER=1 also runs the SDK in a worker thread meanwhile.
const fs = require('node:fs');
const sdk = require('@opsvorn/sdk-node');

function spinHot(ms) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) for (let i = 0; i < 10_000; i++) x += Math.sqrt(i);
  return x;
}

if (process.env.WORKER === '1') {
  const { Worker } = require('node:worker_threads');
  const worker = new Worker("require('@opsvorn/sdk-node'); setTimeout(() => {}, 500);", { eval: true });
  worker.on('error', (err) => process.stderr.write(`worker failed: ${err.message}\n`));
}

const runMs = Number(process.env.RUN_MS || 2500);
const started = Date.now();
(function tick() {
  spinHot(20);
  if (Date.now() - started < runMs) return setImmediate(tick);
  if (process.env.EXIT === 'shutdown') sdk.shutdown().then(() => process.stdout.write('done\n'));
  else if (process.env.EXIT === 'throw') throw new Error('boom');
  else if (process.env.EXIT === 'exit') {
    fs.writeSync(1, 'done\n');
    process.exit(0);
  } else process.stdout.write('done\n');
})();
