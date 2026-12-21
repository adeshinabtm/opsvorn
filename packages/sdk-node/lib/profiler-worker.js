// @ts-check
'use strict';

// Worker thread started by profiling.js. Its inspector session, connected to the main thread,
// enables V8's CPU profiler there. The main thread then rotates console profiles
// (inspector.console.profile/profileEnd). Each finished window arrives here as a
// Profiler.consoleProfileFinished event and is parsed, folded and compressed on this thread, not
// on the application's.

const zlib = require('zlib');
const { parentPort, workerData } = require('worker_threads');
const { Folder } = require('./folded');

/** @type {{ samplingIntervalUs: number, titlePrefix: string, sourceRoot?: string, sync: Int32Array }} */
const options = workerData;
const port = /** @type {import('worker_threads').MessagePort} */ (parentPort);
const folder = new Folder(options.sourceRoot);
// Shared with profiling.js: [0] is 1 while the session is connected, [1] becomes 1 once 'detach' is done.
const { sync } = options;
const CONNECTED = 0;
const DETACHED = 1;

/** @type {import('inspector').Session | undefined} */
let session;

/** @param {unknown} err */
function message(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string} method
 * @param {object} [params]
 * @returns {Promise<any>}
 */
function post(method, params) {
  return new Promise((resolve, reject) => {
    if (!session) return reject(new Error('the inspector session is closed'));
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/** @param {{ params: { title?: string, profile: import('./folded').CpuProfile } }} event */
function onProfile(event) {
  const { title, profile } = event.params;
  // Profiles the application starts with console.profile() reach this session too.
  if (typeof title !== 'string' || !title.startsWith(options.titlePrefix)) return;
  try {
    const { text, samples } = folder.fold(profile);
    if (!samples) return port.postMessage({ type: 'empty', title });
    // A copy: gzipSync's Buffer may share a pooled ArrayBuffer, which must not be transferred.
    const body = new Uint8Array(zlib.gzipSync(text, { level: 6 }));
    port.postMessage({ type: 'profile', title, samples, body }, [body.buffer]);
  } catch (err) {
    port.postMessage({ type: 'empty', title, error: message(err) });
  }
}

async function begin() {
  const inspector = require('inspector');
  session = new inspector.Session();
  session.connectToMainThread();
  Atomics.store(sync, CONNECTED, 1);
  session.on('Profiler.consoleProfileFinished', onProfile);
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: options.samplingIntervalUs });
  port.postMessage({ type: 'ready' });
}

function disconnect() {
  try {
    session?.disconnect();
  } catch {
    // already disconnected
  }
  session = undefined;
  Atomics.store(sync, CONNECTED, 0);
}

port.on('message', (/** @type {any} */ m) => {
  if (m?.type === 'stop') {
    disconnect();
    port.postMessage({ type: 'stopped' });
  } else if (m?.type === 'detach') {
    // The main thread is exiting and blocks in Atomics.wait() until this is done.
    disconnect();
    Atomics.store(sync, DETACHED, 1);
    Atomics.notify(sync, DETACHED);
  }
});

begin().catch((err) => port.postMessage({ type: 'error', message: message(err) }));
