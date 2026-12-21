// Synchronous access to the regex worker (expressions are evaluated synchronously). Each call blocks
// the calling thread for at most `timeoutMs`; a pattern that runs longer is killed with its worker.
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';

const workerPath = fileURLToPath(new URL('./regex-worker.mjs', import.meta.url));

export const REGEX_LIMITS = { maxPattern: 2_000, maxInput: 2_000_000, maxMatches: 10_000, timeoutMs: 1_000, startMs: 10_000 };

type Op = { op: 'test' } | { op: 'get'; group?: number | string | null } | { op: 'all'; group?: number | string | null } | { op: 'replace'; replacement: string };

interface Sandbox {
  worker: Worker;
  port: MessagePort;
  flag: Int32Array;
}

let sandbox: Sandbox | null = null;
let seq = 0;

function start(): Sandbox {
  const shared = new SharedArrayBuffer(8);
  const flag = new Int32Array(shared);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(workerPath, { workerData: { shared, port: port2 }, transferList: [port2], resourceLimits: { maxOldGenerationSizeMb: 128 } });
  worker.unref();
  worker.on('error', () => {
    if (sandbox?.worker === worker) sandbox = null;
  });
  worker.on('exit', () => {
    if (sandbox?.worker === worker) sandbox = null;
  });
  if (Atomics.wait(flag, 1, 0, REGEX_LIMITS.startMs) === 'timed-out') {
    void worker.terminate();
    throw new Error('The regular expression engine did not start');
  }
  return { worker, port: port1, flag };
}

const VALID_FLAGS = /^[imsuv]*$/;

export function checkPattern(pattern: string, flags = ''): void {
  if (pattern.length > REGEX_LIMITS.maxPattern) throw new Error(`Regular expressions are limited to ${REGEX_LIMITS.maxPattern} characters`);
  const f = flags.replace(/g/g, '');
  if (!VALID_FLAGS.test(f)) throw new Error(`Unsupported regex flags "${flags}" (use i, m, s or u)`);
  new RegExp(pattern, f);
}

function call(pattern: string, flags: string, input: string, op: Op): unknown {
  checkPattern(pattern, flags);
  if (input.length > REGEX_LIMITS.maxInput) throw new Error(`Regex input is longer than ${REGEX_LIMITS.maxInput} characters`);
  if (!sandbox) sandbox = start();
  const sb = sandbox;
  const id = ++seq;
  Atomics.store(sb.flag, 0, 0);
  sb.worker.postMessage({ id, pattern, flags, input, limit: REGEX_LIMITS.maxMatches, ...op });
  const waited = Atomics.wait(sb.flag, 0, 0, REGEX_LIMITS.timeoutMs);
  if (waited === 'timed-out') {
    sandbox = null;
    void sb.worker.terminate();
    throw new Error(`The regular expression /${pattern.length > 60 ? `${pattern.slice(0, 60)}…` : pattern}/ took longer than ${REGEX_LIMITS.timeoutMs} ms (catastrophic backtracking?)`);
  }
  // A reply always follows the flag; skip replies to earlier, timed-out calls.
  for (;;) {
    const msg = receiveMessageOnPort(sb.port) as { message: { id: number; ok: boolean; value?: unknown; error?: string } } | undefined;
    if (!msg) throw new Error('The regular expression engine returned no result');
    if (msg.message.id !== id) continue;
    if (!msg.message.ok) throw new Error(msg.message.error ?? 'Regular expression failed');
    return msg.message.value;
  }
}

export const regex = {
  test: (pattern: string, flags: string, input: string): boolean => call(pattern, flags, input, { op: 'test' }) as boolean,
  get: (pattern: string, flags: string, input: string, group?: number | string | null): string | null => call(pattern, flags, input, { op: 'get', group }) as string | null,
  all: (pattern: string, flags: string, input: string, group?: number | string | null): Array<string | null> => call(pattern, flags, input, { op: 'all', group }) as Array<string | null>,
  replace: (pattern: string, flags: string, input: string, replacement: string): string => call(pattern, flags, input, { op: 'replace', replacement }) as string,
};

/** Stops the worker (tests, shutdown). */
export async function stopRegexSandbox(): Promise<void> {
  const sb = sandbox;
  sandbox = null;
  if (sb) await sb.worker.terminate();
}
