// TCP, TLS and UDP plumbing shared by the syslog and Graphite listeners: binding (errors are
// reported in the setup status instead of crashing), connection limits, idle timeouts, framing,
// and backpressure (paused sockets, dropped datagrams) driven by the batcher.
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { IntakeBatcher } from './batcher';
import { LineFramer, SyslogFramer } from './framing';
import { type ShipperListenerId, setListenerError } from './status';

export type Transport = 'tcp' | 'tls' | 'udp';

export interface SocketListenerOptions {
  id: ShipperListenerId;
  host: string;
  tcpPort: number | null;
  udpPort: number | null;
  tls?: { port: number; cert: string; key: string } | null;
  maxConnections: number;
  idleTimeoutMs: number;
  maxFrameBytes: number;
  framing: 'syslog' | 'lines';
  batcher: IntakeBatcher;
  /** Splits one datagram into frames. */
  splitDatagram(text: string): string[];
  /** Handles the frames of one TCP chunk or datagram, in order per connection. */
  onFrames(frames: string[], sender: string, transport: Transport, bytes: number): void | Promise<void>;
}

export interface SocketCounters {
  connections: number;
  openConnections: number;
  rejectedConnections: number;
  datagrams: number;
  /** Datagrams dropped while the backlog was over the high watermark. */
  droppedDatagrams: number;
  frames: number;
  truncated: number;
}

interface Conn {
  socket: net.Socket;
  sender: string;
  transport: Transport;
  chain: Promise<void>;
  queued: number;
  framer: SyslogFramer | LineFramer;
}

const RECV_BUFFER = 4 * 1024 * 1024;
const CONN_QUEUE_HIGH = 5_000;

function bindError(err: unknown, host: string, port: number): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  const where = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  if (code === 'EADDRINUSE') return `${where} is already in use`;
  if (code === 'EACCES') return `permission denied for ${where}${port < 1024 ? ' (ports below 1024 need privileges)' : ''}`;
  if (code === 'EADDRNOTAVAIL') return `address ${host} is not available on this machine`;
  return `cannot listen on ${where}: ${errorMessage(err)}`;
}

const senderOf = (address: string | undefined) => (address ?? '').replace(/^::ffff:/, '') || 'unknown';

export class SocketListener {
  readonly counters: SocketCounters = { connections: 0, openConnections: 0, rejectedConnections: 0, datagrams: 0, droppedDatagrams: 0, frames: 0, truncated: 0 };
  private tcp: net.Server | null = null;
  private tlsServer: tls.Server | null = null;
  private udp: dgram.Socket | null = null;
  private conns = new Set<Conn>();
  private paused = new Set<Conn>();
  private pendingUdp = new Set<Promise<void>>();
  private offDrain: (() => void) | null = null;
  private stopping: Promise<void> | null = null;
  private running = false;

  constructor(
    private readonly ctx: Ctx,
    readonly opts: SocketListenerOptions,
  ) {}

  /** Bound ports (useful with port 0), null for transports that are not listening. */
  get ports(): { tcp: number | null; udp: number | null; tls: number | null } {
    const port = (s: net.Server | null) => {
      const a = s?.address();
      return a && typeof a === 'object' ? a.port : null;
    };
    return { tcp: port(this.tcp), udp: this.udp ? this.udp.address().port : null, tls: port(this.tlsServer) };
  }

  /** Binds every configured transport; throws only when none could be bound. */
  async start(): Promise<void> {
    if (this.running) return;
    if (this.stopping) await this.stopping;
    const { id, host, tcpPort, udpPort } = this.opts;
    const failures: string[] = [];
    const attempt = async (transport: Transport, port: number, bind: () => Promise<void>) => {
      try {
        await bind();
        setListenerError(id, transport, null);
      } catch (err) {
        const msg = bindError(err, host, port);
        setListenerError(id, transport, msg);
        failures.push(`${transport}: ${msg}`);
      }
    };
    if (tcpPort !== null) await attempt('tcp', tcpPort, () => this.bindTcp(tcpPort));
    if (udpPort !== null) await attempt('udp', udpPort, () => this.bindUdp(udpPort));
    if (this.opts.tls) {
      const t = this.opts.tls;
      await attempt('tls', t.port, () => this.bindTls(t.port, t.cert, t.key));
    }
    this.running = !!(this.tcp || this.udp || this.tlsServer);
    if (!this.running) throw new Error(failures.join('; ') || 'no transport configured');
    for (const f of failures) this.ctx.log.error(`${id} listener: ${f}`);
    this.offDrain = this.opts.batcher.onDrain(() => this.resumeAll());
    this.stopping = null;
  }

  private listenServer(server: net.Server, port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: this.opts.host, exclusive: true }, () => {
        server.off('error', reject);
        resolve();
      });
    });
  }

  private async bindTcp(port: number): Promise<void> {
    const server = net.createServer({ keepAlive: true, keepAliveInitialDelay: 60_000, noDelay: true }, (s) => this.accept(s, 'tcp'));
    server.maxConnections = this.opts.maxConnections;
    server.on('drop', () => this.counters.rejectedConnections++);
    await this.listenServer(server, port);
    server.on('error', (err) => this.ctx.log.warn(`${this.opts.id} tcp server error: ${errorMessage(err)}`));
    this.tcp = server;
  }

  private async bindTls(port: number, cert: string, key: string): Promise<void> {
    let server: tls.Server;
    try {
      server = tls.createServer({ cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 }, (s) => this.accept(s, 'tls'));
    } catch (err) {
      throw new Error(`invalid TLS certificate or key: ${errorMessage(err)}`);
    }
    server.maxConnections = this.opts.maxConnections;
    server.on('drop', () => this.counters.rejectedConnections++);
    server.on('tlsClientError', (err) => this.ctx.log.debug(`${this.opts.id} tls handshake failed: ${errorMessage(err)}`));
    await this.listenServer(server, port);
    server.on('error', (err) => this.ctx.log.warn(`${this.opts.id} tls server error: ${errorMessage(err)}`));
    this.tlsServer = server;
  }

  private async bindUdp(port: number): Promise<void> {
    const socket = dgram.createSocket({ type: net.isIPv6(this.opts.host) ? 'udp6' : 'udp4' });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind({ port, address: this.opts.host, exclusive: true }, () => {
          socket.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      try {
        socket.close();
      } catch {
        // never bound
      }
      throw err;
    }
    socket.on('error', (err) => this.ctx.log.warn(`${this.opts.id} udp socket error: ${errorMessage(err)}`));
    socket.on('message', (msg, rinfo) => this.datagram(msg, senderOf(rinfo.address)));
    try {
      socket.setRecvBufferSize(RECV_BUFFER);
    } catch {
      // The OS limit applies.
    }
    this.udp = socket;
  }

  /** Handles one datagram (also called directly by tests). */
  datagram(msg: Buffer, sender: string): void {
    this.counters.datagrams++;
    if (this.opts.batcher.saturated) {
      this.counters.droppedDatagrams++;
      return;
    }
    const raw = msg.length > this.opts.maxFrameBytes ? msg.subarray(0, this.opts.maxFrameBytes) : msg;
    if (raw !== msg) this.counters.truncated++;
    const frames = this.opts.splitDatagram(raw.toString('utf8'));
    this.counters.frames += frames.length;
    if (!frames.length) return;
    const p = Promise.resolve(this.opts.onFrames(frames, sender, 'udp', msg.length)).catch((err: unknown) =>
      this.ctx.log.warn(`${this.opts.id} udp handling failed: ${errorMessage(err)}`),
    );
    this.pendingUdp.add(p);
    void p.finally(() => this.pendingUdp.delete(p));
  }

  private accept(socket: net.Socket, transport: Transport): void {
    if (this.stopping) {
      socket.destroy();
      return;
    }
    const max = this.opts.maxFrameBytes;
    const conn: Conn = {
      socket,
      sender: senderOf(socket.remoteAddress),
      transport,
      chain: Promise.resolve(),
      queued: 0,
      framer: this.opts.framing === 'syslog' ? new SyslogFramer(max) : new LineFramer(max),
    };
    this.conns.add(conn);
    this.counters.connections++;
    this.counters.openConnections++;
    socket.setTimeout(this.opts.idleTimeoutMs, () => socket.destroy());
    socket.on('data', (chunk: Buffer) => this.receive(conn, chunk));
    socket.on('end', () => {
      const frames: string[] = [];
      conn.framer.end((f) => frames.push(f.toString('utf8')));
      this.enqueue(conn, frames, 0);
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.counters.openConnections--;
      this.conns.delete(conn);
      this.paused.delete(conn);
    });
  }

  private receive(conn: Conn, chunk: Buffer): void {
    const frames: string[] = [];
    const before = conn.framer.stats.truncated;
    conn.framer.push(chunk, (f) => frames.push(f.toString('utf8')));
    this.counters.truncated += conn.framer.stats.truncated - before;
    this.enqueue(conn, frames, chunk.length);
  }

  private enqueue(conn: Conn, frames: string[], bytes: number): void {
    if (!frames.length && !bytes) return;
    this.counters.frames += frames.length;
    conn.queued += frames.length;
    conn.chain = conn.chain
      .then(() => this.opts.onFrames(frames, conn.sender, conn.transport, bytes))
      .catch((err: unknown) => this.ctx.log.warn(`${this.opts.id} ${conn.transport} handling failed: ${errorMessage(err)}`))
      .finally(() => {
        conn.queued -= frames.length;
        if (this.paused.has(conn) && conn.queued < CONN_QUEUE_HIGH / 2 && !this.opts.batcher.saturated) this.resume(conn);
      });
    if (!this.paused.has(conn) && (this.opts.batcher.saturated || conn.queued >= CONN_QUEUE_HIGH)) {
      conn.socket.pause();
      this.paused.add(conn);
    }
  }

  private resume(conn: Conn): void {
    this.paused.delete(conn);
    if (!conn.socket.destroyed) conn.socket.resume();
  }

  private resumeAll(): void {
    for (const conn of [...this.paused]) if (conn.queued < CONN_QUEUE_HIGH) this.resume(conn);
  }

  /** Stops accepting, closes connections and waits for the frames already received. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (!this.running) return Promise.resolve();
    this.running = false;
    const { tcp, tlsServer, udp } = this;
    this.tcp = this.tlsServer = this.udp = null;
    this.offDrain?.();
    this.offDrain = null;
    this.stopping = (async () => {
      const closing: Array<Promise<void>> = [];
      for (const server of [tcp, tlsServer]) if (server) closing.push(new Promise<void>((resolve) => server.close(() => resolve())));
      if (udp) closing.push(new Promise<void>((resolve) => udp.close(() => resolve())));
      const chains: Array<Promise<void>> = [];
      for (const conn of [...this.conns]) {
        const frames: string[] = [];
        conn.framer.end((f) => frames.push(f.toString('utf8')));
        this.enqueue(conn, frames, 0);
        chains.push(conn.chain);
        conn.socket.destroy();
      }
      await Promise.allSettled([...closing, ...chains, ...this.pendingUdp]);
    })();
    return this.stopping;
  }
}
