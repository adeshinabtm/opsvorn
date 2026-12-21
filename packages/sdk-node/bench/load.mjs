// Minimal HTTP/1.1 load generator for the benchmark. It uses keep-alive sockets with a prebuilt
// request and times each response in microseconds. autocannon only records whole milliseconds,
// which is too coarse to show sub-millisecond overhead.
//
// - Closed loop (no `rate`): every connection sends its next request as soon as a response arrives.
// - Fixed rate: requests go out at `rate` per second on idle connections. Latency is measured from
//   when the request was written.

import net from 'node:net';

/**
 * @param {{ port: number, host?: string, path: string, connections: number, seconds: number, rate?: number }} o
 * @returns {Promise<{ completed: number, rps: number, elapsedMs: number, p50: number, p90: number, p99: number, max: number, non2xx: number, errors: number }>}
 */
export function load({ port, host = '127.0.0.1', path, connections, seconds, rate }) {
  const request = Buffer.from(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: keep-alive\r\n\r\n`);
  return new Promise((resolve) => {
    /** @type {number[]} */
    const latencies = [];
    let completed = 0;
    let non2xx = 0;
    let errors = 0;
    let sent = 0;
    let stopping = false;
    let lastAt = 0;
    const started = performance.now();
    const endAt = started + seconds * 1000;
    /** @type {Set<Conn>} */
    const conns = new Set();
    /** @type {Conn[]} */
    const idle = [];
    /** @type {NodeJS.Timeout | undefined} */
    let timer;

    /**
     * @typedef {object} Conn
     * @property {net.Socket} socket
     * @property {Buffer | null} pending
     * @property {number} sentAt
     * @property {boolean} busy
     */

    const due = () => (rate ? Math.floor(((performance.now() - started) * rate) / 1000) + 1 : Infinity);

    function pump() {
      if (stopping) return;
      if (performance.now() >= endAt) return stop();
      const limit = due();
      while (idle.length && sent < limit) {
        const c = /** @type {Conn} */ (idle.pop());
        c.busy = true;
        c.sentAt = performance.now();
        sent++;
        c.socket.write(request);
      }
    }

    function stop() {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      // Let in-flight requests finish (at most 2 s), then close everything.
      const deadline = performance.now() + 2000;
      const check = () => {
        if ([...conns].some((c) => c.busy) && performance.now() < deadline) return setTimeout(check, 5);
        for (const c of conns) c.socket.destroy();
        latencies.sort((a, b) => a - b);
        /** @param {number} q */
        const pct = (q) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))] : 0);
        const elapsedMs = (lastAt || performance.now()) - started;
        resolve({ completed, rps: completed / (elapsedMs / 1000), elapsedMs, p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: latencies[latencies.length - 1] ?? 0, non2xx, errors });
      };
      check();
    }

    /** @param {Conn} c @param {Buffer} chunk */
    function onData(c, chunk) {
      const buf = c.pending ? Buffer.concat([c.pending, chunk]) : chunk;
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        c.pending = buf;
        return;
      }
      const head = buf.toString('latin1', 0, headerEnd);
      const length = /\r\ncontent-length:\s*(\d+)/i.exec(head);
      const complete = length ? buf.length >= headerEnd + 4 + Number(length[1]) : buf.indexOf('\r\n0\r\n\r\n', headerEnd) >= 0 || buf.indexOf('0\r\n\r\n', headerEnd + 4) === headerEnd + 4;
      if (!complete) {
        c.pending = buf;
        return;
      }
      c.pending = null;
      const now = performance.now();
      const status = Number(head.slice(9, 12));
      if (status < 200 || status >= 300) non2xx++;
      if (c.busy) {
        latencies.push(now - c.sentAt);
        completed++;
        lastAt = now;
      }
      c.busy = false;
      idle.push(c);
      pump();
    }

    function connect() {
      /** @type {Conn} */
      const c = { socket: net.connect(port, host), pending: null, sentAt: 0, busy: false };
      conns.add(c);
      c.socket.setNoDelay(true);
      c.socket.on('connect', () => {
        idle.push(c);
        pump();
      });
      c.socket.on('data', (chunk) => onData(c, chunk));
      c.socket.on('error', () => {});
      c.socket.on('close', (hadError) => {
        conns.delete(c);
        const i = idle.indexOf(c);
        if (i >= 0) idle.splice(i, 1);
        if (!stopping) {
          if (hadError || c.busy) errors++;
          connect();
        }
      });
    }

    for (let i = 0; i < connections; i++) connect();
    // Fixed-rate sends are clocked by a 1 ms timer; responses also pump. The timer also ends closed-loop runs on time.
    const tick = () => {
      pump();
      if (!stopping) timer = setTimeout(tick, rate ? 1 : 50);
    };
    tick();
  });
}
