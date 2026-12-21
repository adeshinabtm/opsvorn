// Runs regular expressions written by bot authors in a worker thread, so a pathological pattern
// (catastrophic backtracking) times out instead of freezing the server.
import { parentPort, workerData } from 'node:worker_threads';

const flag = new Int32Array(workerData.shared);
const port = workerData.port;
Atomics.store(flag, 1, 1);
Atomics.notify(flag, 1);

function run(req) {
  const flags = req.flags.replace(/g/g, '');
  switch (req.op) {
    case 'test':
      return new RegExp(req.pattern, flags).test(req.input);
    case 'get': {
      const m = new RegExp(req.pattern, flags).exec(req.input);
      if (!m) return null;
      return pick(m, req.group);
    }
    case 'all': {
      const out = [];
      const re = new RegExp(req.pattern, flags + 'g');
      for (const m of req.input.matchAll(re)) {
        out.push(pick(m, req.group));
        if (out.length >= req.limit) break;
      }
      return out;
    }
    case 'replace':
      return req.input.replace(new RegExp(req.pattern, flags + 'g'), req.replacement);
    default:
      throw new Error(`Unknown regex operation ${req.op}`);
  }
}

function pick(m, group) {
  if (group === undefined || group === null) return m.length > 1 ? (m[1] ?? null) : m[0];
  if (typeof group === 'string' && !/^\d+$/.test(group)) return m.groups?.[group] ?? null;
  return m[Number(group)] ?? null;
}

parentPort.on('message', (req) => {
  let reply;
  try {
    reply = { id: req.id, ok: true, value: run(req) };
  } catch (err) {
    reply = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
