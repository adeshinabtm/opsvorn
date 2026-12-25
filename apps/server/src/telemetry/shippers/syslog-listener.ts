// The syslog listener: UDP, TCP and TLS (RFC 5426, 6587, 5425) with ingest-key checks per
// message or per listener. Messages become logs with source "syslog" and senders become hosts.
import type { Ctx } from '../../engine/context';
import { logRetentionDays } from '../logs/store';
import type { LogInput } from '../types';
import { HostReporter, IntakeBatcher } from './batcher';
import type { SyslogConfig } from './config';
import { KeyGate, type KeyVerdict } from './listener-auth';
import { SocketListener, type Transport } from './net-listener';
import { clearListenerErrors } from './status';
import { parseSyslog, splitDatagram, type SyslogMessage, syslogToLog, opsvornElement } from './syslog';

export interface SyslogCounters {
  messages: number;
  accepted: number;
  /** Messages without a valid key (dropped). */
  unauthorized: number;
}

const WARN_EVERY_MS = 60_000;
const DAY = 86_400_000;
const LEADING_KEY_RE = /^(vg[il]_[A-Za-z0-9_-]{16,128}) +/;

/** The key a message carries: `[opsvorn key="..."]`, or for RFC 3164 senders a leading key token. */
export function messageKey(msg: SyslogMessage): string | null {
  const el = opsvornElement(msg);
  const k = el?.params.key?.trim();
  if (k) return k;
  if (msg.format === 'rfc3164') {
    const m = LEADING_KEY_RE.exec(msg.message);
    if (m) {
      msg.message = msg.message.slice(m[0].length);
      return m[1]!;
    }
  }
  return null;
}

export class SyslogListener {
  readonly counters: SyslogCounters = { messages: 0, accepted: 0, unauthorized: 0 };
  readonly batcher: IntakeBatcher;
  readonly hosts: HostReporter;
  readonly gate: KeyGate;
  readonly sockets: SocketListener;
  private lastWarn = 0;
  private droppedSinceWarn = 0;

  constructor(
    private readonly ctx: Ctx,
    readonly config: SyslogConfig,
  ) {
    this.batcher = new IntakeBatcher(ctx, { label: 'syslog' });
    this.hosts = new HostReporter(ctx, 'syslog');
    this.gate = new KeyGate(ctx, config.host, config);
    this.sockets = new SocketListener(ctx, {
      id: 'syslog',
      host: config.host,
      tcpPort: config.port,
      udpPort: config.port,
      tls: config.tlsPort !== null && config.tls ? { port: config.tlsPort, ...config.tls } : null,
      maxConnections: config.maxConnections,
      idleTimeoutMs: config.idleTimeoutMs,
      maxFrameBytes: config.maxMessageBytes,
      framing: 'syslog',
      batcher: this.batcher,
      splitDatagram,
      onFrames: (frames, sender, transport, bytes) => this.handle(frames, sender, transport, bytes),
    });
  }

  get ports() {
    return this.sockets.ports;
  }

  async start(): Promise<void> {
    clearListenerErrors('syslog');
    await this.gate.verifyListenerKey('OPSVORN_SYSLOG_INGEST_KEY');
    for (const p of this.config.problems) this.ctx.log.warn(`syslog listener: ${p}`);
    await this.sockets.start();
    const { tcp, udp, tls } = this.sockets.ports;
    const where = [tcp !== null && `tcp ${tcp}`, udp !== null && `udp ${udp}`, tls !== null && `tls ${tls}`].filter(Boolean).join(', ');
    this.ctx.log.info(`syslog listening on ${this.config.host} (${where}; auth: ${this.gate.mode})`);
    if (this.gate.mode === 'open' && this.config.allowUnauthenticated && !this.config.ingestKey) {
      this.ctx.log.warn('syslog: OPSVORN_SYSLOG_ALLOW_UNAUTHENTICATED=true accepts messages without an ingest key from anyone who can reach the port');
    }
  }

  /** Parses, authenticates and buffers the frames of one TCP chunk or datagram. */
  async handle(frames: string[], sender: string, _transport: Transport, bytes: number, now = Date.now()): Promise<void> {
    const parsed = frames.map((f) => parseSyslog(f, now));
    this.counters.messages += parsed.length;
    const keys = parsed.map((m) => this.gate.keyFor(messageKey(m)));
    let verdicts: Map<string, KeyVerdict> | null = null;
    if (this.gate.mode !== 'open') {
      verdicts = await this.gate.checkAll(keys.filter((k): k is string => typeof k === 'string' && k !== 'missing'));
    }
    const minTimestamp = now - (await logRetentionDays(this.ctx)) * DAY;
    const logs: LogInput[] = [];
    let dropped = 0;
    for (let i = 0; i < parsed.length; i++) {
      const k = keys[i];
      if (verdicts && (k === 'missing' || (typeof k === 'string' && verdicts.get(k) !== 'ok'))) {
        dropped++;
        continue;
      }
      const log = syslogToLog(parsed[i]!, { sender, now, minTimestamp });
      logs.push(log);
      this.hosts.seen(log.host, now);
    }
    if (dropped) this.unauthorized(dropped, sender, now);
    this.counters.accepted += logs.length;
    const acceptedBytes = parsed.length ? Math.round((bytes * logs.length) / parsed.length) : bytes;
    if (logs.length || acceptedBytes) this.batcher.add('logs', 'syslog', logs, acceptedBytes);
  }

  private unauthorized(n: number, sender: string, now: number): void {
    this.counters.unauthorized += n;
    this.droppedSinceWarn += n;
    if (now - this.lastWarn < WARN_EVERY_MS) return;
    this.lastWarn = now;
    const hint =
      this.gate.mode === 'listener-key'
        ? 'OPSVORN_SYSLOG_INGEST_KEY is not a valid ingest key'
        : 'add structured data [opsvorn key="<ingest key>"] (or start RFC 3164 messages with the key), or set OPSVORN_SYSLOG_INGEST_KEY';
    this.ctx.log.warn(`syslog: dropped ${this.droppedSinceWarn} messages without a valid ingest key (last from ${sender}); ${hint}`);
    this.droppedSinceWarn = 0;
  }

  /** Closes the sockets, then writes what is buffered (idempotent). */
  async stop(): Promise<void> {
    await this.sockets.stop();
    await this.batcher.close();
    await this.hosts.flush();
  }
}

