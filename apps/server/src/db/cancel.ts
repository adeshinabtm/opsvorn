import net from 'node:net';
import tls from 'node:tls';
import type pg from 'pg';
import { trustedSocket } from '../lib/outbound-guard';

interface CancelClient {
  host?: string;
  port?: number;
  processID?: number;
  secretKey?: number;
  ssl?: boolean | tls.ConnectionOptions;
  sslNegotiation?: string;
}

const RETRY_MS = 2000;
const ATTEMPT_MS = 1500;

interface Attempt { done: Promise<void>; sent: boolean; close(): void }

/** PostgreSQL closes this separate socket after handling a CancelRequest; it does not send an ACK. */
function attempt(client: pg.Client, stopped: () => boolean): Attempt {
  const c = client as unknown as CancelClient;
  const packet = Buffer.alloc(16);
  packet.writeInt32BE(16, 0);
  packet.writeInt32BE(80877102, 4);
  packet.writeInt32BE(c.processID!, 8);
  packet.writeInt32BE(c.secretKey!, 12);
  const socket = trustedSocket();
  const port = c.port ?? 5432;
  const host = c.host ?? 'localhost';
  let secure: tls.TLSSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  let resolve!: () => void;
  const done = new Promise<void>((r) => { resolve = r; });
  const item: Attempt = { done, sent: false, close: () => finish() };
  function finish() {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    secure?.destroy();
    socket.destroy();
    resolve();
  }
  function progress() {
    if (timer) clearTimeout(timer);
    if (finished) return;
    timer = setTimeout(finish, ATTEMPT_MS);
    timer.unref();
  }
  function send(stream: net.Socket) {
    if (finished || stopped()) { finish(); return; }
    progress();
    item.sent = true;
    stream.once('error', finish);
    try {
      stream.write(packet, () => {
        if (finished) return;
        progress();
        stream.end();
      });
    } catch { finish(); }
  }
  socket.once('error', finish);
  socket.once('close', finish);
  socket.once('end', finish);
  if (c.ssl && c.sslNegotiation === 'direct') {
    socket.once('connect', () => {
      if (stopped()) { finish(); return; }
      progress();
      try {
        secure = tls.connect({ ...(typeof c.ssl === 'object' ? c.ssl : {}), socket, host, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['postgresql'] });
        secure.once('secureConnect', () => send(secure!));
        secure.once('error', finish);
        secure.once('end', finish);
        secure.once('close', finish);
      } catch { finish(); }
    });
  } else if (c.ssl) {
    socket.once('data', (data) => {
      if (data[0] !== 83 || stopped()) { finish(); return; }
      progress();
      try {
        secure = tls.connect({ ...(typeof c.ssl === 'object' ? c.ssl : {}), socket, host, servername: net.isIP(host) ? undefined : host });
        secure.once('secureConnect', () => send(secure!));
        secure.once('error', finish);
        secure.once('end', finish);
        secure.once('close', finish);
      } catch { finish(); }
    });
    socket.once('connect', () => {
      if (stopped()) { finish(); return; }
      progress();
      const request = Buffer.alloc(8);
      request.writeInt32BE(8, 0);
      request.writeInt32BE(80877103, 4);
      socket.write(request);
    });
  } else socket.once('connect', () => send(socket));
  try {
    if (host.startsWith('/')) socket.connect({ path: `${host}/.s.PGSQL.${port}` });
    else socket.connect({ host, port });
  } catch { finish(); }
  return item;
}

/** Retries a lost cancel; stop closes unsent sockets and waits for any that could already be in flight. */
export class PgQueryCancel {
  private readonly attempts = new Set<Attempt>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private sent = false;

  constructor(private readonly client: pg.Client) {
    const c = client as unknown as CancelClient;
    if (c.processID === undefined || c.secretKey === undefined) return;
    this.send();
    this.timer = setInterval(() => this.send(), RETRY_MS);
    this.timer.unref();
  }

  private send(): void {
    if (this.stopped) return;
    for (const a of this.attempts) {
      if (a.sent) { this.sent = true; continue; }
      a.close();
    }
    const a = attempt(this.client, () => this.stopped);
    this.attempts.add(a);
    void a.done.then(() => {
      this.sent ||= a.sent;
      this.attempts.delete(a);
    });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const a of this.attempts) {
      if (a.sent) this.sent = true;
      else a.close();
    }
  }

  async settle(): Promise<boolean> {
    this.stop();
    await Promise.all([...this.attempts].map((a) => a.done));
    return this.sent;
  }
}

/** PostgreSQL's CancelRequest is separate from the busy connection; it never takes a pool slot. */
export const cancelPgQuery = (client: pg.Client): PgQueryCancel => new PgQueryCancel(client);
