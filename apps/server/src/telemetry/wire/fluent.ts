// Fluent Forward (OPSVORN_FLUENT_PORT; 24224 in production): the Forward Protocol v1 server that
// Fluentd's out_forward, Fluent Bit's forward output and the fluent-logger libraries send to. It
// takes the Message, Forward, PackedForward and CompressedPackedForward (gzip) modes, answers the
// `chunk` option with an ack once the chunk's records are stored, runs the HELO/PING/PONG shared key
// handshake (with optional username and password) and answers TCP and UDP heartbeats. Logs are
// attributed to OPSVORN_FLUENT_INGEST_KEY; beyond loopback that key and the shared key (or
// OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED) are required.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import dgram from 'node:dgram';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import tls from 'node:tls';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { Ctx } from '../../engine/context';
import { Semaphore } from '../../engine/pool';
import { errorMessage, HttpError } from '../../lib/util';
import { localHostName, throttledLog } from '../hosts/collect';
import { deliver, StoreUnavailableError } from '../intake/deliver';
import { authenticateKey, type IntakePrincipal } from '../intake/keys';
import type { TelemetryService } from '../runtime';
import type { LogInput } from '../types';
import { eventTime, fluentLog, isGroupMarker, plainValue } from './fluent-convert';
import { type AllowList, envFlag, envInt, envPort, hostPort, isLoopback, listenErrorMessage, listenerService, type ListenerSettings, parseAllowList } from './listener-util';
import { encodeMsgpack, MsgpackError, MsgpackExt, MsgpackFramer, type MsgpackLimits, type MsgpackMap, MsgpackReader, type MsgpackValue } from './msgpack';

const MB = 1024 * 1024;
const gunzip = promisify(zlib.gunzip);

export interface FluentConfig {
  host: string;
  port: number;
  /** PEM files (OPSVORN_FLUENT_TLS_CERT and _KEY): serve TLS (Fluentd `transport tls`, Fluent Bit `tls on`). */
  tls: { certFile: string; keyFile: string } | null;
  /** The forward outputs' shared_key (OPSVORN_FLUENT_SHARED_KEY): clients must pass the HELO/PING/PONG handshake. */
  sharedKey: string | null;
  /** Credentials checked during the handshake (OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD). */
  user: { username: string; password: string } | null;
  /** Ingest key the logs are attributed to (OPSVORN_FLUENT_INGEST_KEY); required beyond loopback. */
  key: string | null;
  /** OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED: a non-loopback bind without a shared key. */
  allowUnauthenticated: boolean;
  /** Client addresses allowed to connect (OPSVORN_FLUENT_ALLOW_CIDRS); null allows every client. */
  allowList: AllowList | null;
  /** This server's name in PONG replies (OPSVORN_FLUENT_HOSTNAME); clients reject their own name. */
  hostname: string;
  maxMessageBytes: number;
  maxDecompressedBytes: number;
  /** Received bytes not yet stored, across connections; beyond it new data closes its connection. */
  maxInflightBytes: number;
  maxConnections: number;
  /** Closes connections idle this long (0: never; TCP keepalive still finds vanished clients). */
  idleTimeoutMs: number;
  handshakeTimeoutMs: number;
  /** How long received records may wait in a batch before they are stored. */
  flushIntervalMs: number;
}

/** The Fluent Forward listener settings from the environment (off unless OPSVORN_FLUENT_PORT is set). */
export function fluentSettings(env: NodeJS.ProcessEnv = process.env): ListenerSettings<FluentConfig> {
  const host = env.OPSVORN_FLUENT_HOST?.trim() || '127.0.0.1';
  const { port, error } = envPort(env, 'OPSVORN_FLUENT_PORT');
  const off = (problem: string | null) => ({ config: null, error: problem, host, port });
  if (port === null) return off(error);
  const certFile = env.OPSVORN_FLUENT_TLS_CERT?.trim() || null;
  const keyFile = env.OPSVORN_FLUENT_TLS_KEY?.trim() || null;
  if (!certFile !== !keyFile) return off('Set both OPSVORN_FLUENT_TLS_CERT and OPSVORN_FLUENT_TLS_KEY (PEM files) to serve Fluent Forward over TLS');
  const sharedKey = env.OPSVORN_FLUENT_SHARED_KEY?.trim() || null;
  const username = env.OPSVORN_FLUENT_USERNAME?.trim() || null;
  const password = env.OPSVORN_FLUENT_PASSWORD || null;
  if (!username !== !password) return off('Set both OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD to require client credentials');
  if (username && !sharedKey) return off('OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD need OPSVORN_FLUENT_SHARED_KEY: credentials are checked during the shared key handshake');
  const allow = parseAllowList('OPSVORN_FLUENT_ALLOW_CIDRS', env.OPSVORN_FLUENT_ALLOW_CIDRS);
  if (allow.error) return off(allow.error);
  const key = env.OPSVORN_FLUENT_INGEST_KEY?.trim() || null;
  const allowUnauthenticated = envFlag(env, 'OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED');
  if (!isLoopback(host)) {
    const missing: string[] = [];
    if (!sharedKey && !allowUnauthenticated) {
      missing.push('OPSVORN_FLUENT_SHARED_KEY to the shared_key of your forward outputs (or OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED=true to accept logs from anyone who can reach it)');
    }
    if (!key) missing.push('OPSVORN_FLUENT_INGEST_KEY to the ingest key its logs are attributed to');
    if (missing.length) return off(`Fluent Forward binds to ${host}, beyond this machine: set ${missing.join(', and ')}`);
  }
  const maxMessageBytes = envInt(env, 'OPSVORN_FLUENT_MAX_MESSAGE_MB', 16, 1, 256) * MB;
  const config: FluentConfig = {
    host,
    port,
    tls: certFile && keyFile ? { certFile, keyFile } : null,
    sharedKey,
    user: username && password ? { username, password } : null,
    key,
    allowUnauthenticated,
    allowList: allow.list,
    hostname: env.OPSVORN_FLUENT_HOSTNAME?.trim() || `opsvorn-${localHostName()}`,
    maxMessageBytes,
    maxDecompressedBytes: Math.max(maxMessageBytes, envInt(env, 'OPSVORN_FLUENT_MAX_DECOMPRESSED_MB', 64, 1, 1024) * MB),
    maxInflightBytes: Math.max(2 * maxMessageBytes, envInt(env, 'OPSVORN_FLUENT_MAX_INFLIGHT_MB', 256, 1, 65_536) * MB),
    maxConnections: envInt(env, 'OPSVORN_FLUENT_MAX_CONNECTIONS', 1024, 1, 100_000),
    idleTimeoutMs: envInt(env, 'OPSVORN_FLUENT_IDLE_TIMEOUT_S', 0, 0, 86_400) * 1000,
    handshakeTimeoutMs: 10_000,
    flushIntervalMs: 1000,
  };
  return { config, error: null, host, port };
}

// ---------------------------------------------------------------- protocol helpers

/** Records per store call, and the encoded bytes they may add up to. */
const MAX_BATCH_RECORDS = 5000;
const MAX_BATCH_BYTES = 4 * MB;
/** Messages handled (decompressed, decoded, stored) at once across connections: bounds memory. */
const PROCESSORS = 4;
/** One record's decoding limits: a log line with more values than this is not a log line. */
const RECORD_LIMITS: MsgpackLimits = { maxElements: 100_000 };
const PING_LIMITS: MsgpackLimits = { maxElements: 16, maxDepth: 2, maxBytes: 4096 };
const YIELD_EVERY = 1000;
/** Replies the client has not read yet; beyond this the client is not reading them at all. */
const MAX_UNREAD_REPLIES = MB;
/** UDP heartbeats (Fluentd's legacy heartbeat_type udp) are answered with one zero byte. */
const HEARTBEAT_REPLY = Buffer.from([0]);
const MAX_HEARTBEAT = 128;
/** How long a connection we ended may stay half-open waiting for the client to close its side. */
const CLOSE_TIMEOUT_MS = 5000;
const SIGNALS = ['logs', 'metrics', 'traces'];

/** A protocol violation or a limit: the connection is closed. */
class FluentConnectionError extends Error {}
/** The listener's ingest key is revoked or cannot be checked: records are not acknowledged. */
class FluentKeyError extends Error {}

const isMap = (v: MsgpackValue | undefined): v is MsgpackMap =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof MsgpackExt);

const textOf = (v: MsgpackValue | undefined): string | null => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : null);

function kindOf(v: MsgpackValue | undefined): string {
  if (v === undefined || v === null) return 'nil';
  if (Array.isArray(v)) return 'an array';
  if (Buffer.isBuffer(v)) return 'binary';
  if (v instanceof MsgpackExt) return `extension type ${v.type}`;
  return typeof v === 'object' ? 'a map' : `a ${typeof v}`;
}

/** Array, string or binary type bytes (the mode of a message is told by its second element). */
const isArrayByte = (b: number) => (b >= 0x90 && b <= 0x9f) || b === 0xdc || b === 0xdd;
const isRawByte = (b: number) => (b >= 0xa0 && b <= 0xbf) || b === 0xc4 || b === 0xc5 || b === 0xc6 || b === 0xd9 || b === 0xda || b === 0xdb;

interface MessageOption {
  /** Echoed in the ack ({ack: chunk}) exactly as received. */
  chunk: string | Buffer | null;
  compressed: string | null;
  /** Fluent Bit's fluent_signal: 0 logs, 1 metrics, 2 traces. */
  signal: number | null;
}

function optionOf(v: MsgpackValue | undefined): MessageOption | null {
  if (!isMap(v)) return null;
  const chunk = typeof v.chunk === 'string' || Buffer.isBuffer(v.chunk) ? v.chunk : null;
  const signal = typeof v.fluent_signal === 'number' ? v.fluent_signal : null;
  return { chunk: chunk !== null && chunk.length ? chunk : null, compressed: textOf(v.compressed), signal };
}

const sha512hex = (...parts: Array<Buffer | string>): string => {
  const h = createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

/** Constant-time comparison of a client's hex digest with ours. */
function digestMatches(received: Buffer | null, expected: string): boolean {
  if (!received) return false;
  const want = Buffer.from(expected, 'latin1');
  const got = Buffer.from(received.toString('latin1').toLowerCase(), 'latin1');
  return got.length === want.length && timingSafeEqual(got, want);
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------- connections

interface Batch {
  records: LogInput[];
  invalid: number;
  errors: string[];
  /** Bytes received for these records (usage). */
  bytes: number;
  /** Encoded size of the records, held in memory until they are stored. */
  weight: number;
  /** Chunk ids to acknowledge once the records are stored, in arrival order. */
  acks: Array<string | Buffer>;
}

const emptyBatch = (): Batch => ({ records: [], invalid: 0, errors: [], bytes: 0, weight: 0, acks: [] });

type Phase = 'handshake' | 'ready';

/**
 * One client connection. Received bytes are split into top-level msgpack values (messages); a
 * single pump handles them in order with the socket paused, so a slow store slows the client down
 * through TCP rather than filling memory, and frames can point into the receive buffer.
 */
class FluentConnection {
  readonly remote: string;
  private readonly defaultHost: string | null;
  private phase: Phase = 'ready';
  private nonce: Buffer = Buffer.alloc(0);
  private authSalt: Buffer | null = null;
  private clientHostname: string | null = null;

  private data: Buffer = Buffer.alloc(0);
  private start = 0;
  private len = 0;
  private readonly framer = new MsgpackFramer();
  /** Bytes this connection counts in the listener's in-flight total. */
  private held = 0;

  private batch = emptyBatch();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushDue = false;
  private handshakeTimer: NodeJS.Timeout | null = null;

  private pumping = false;
  /** The client finished sending (FIN). */
  private ended = false;
  /** Closing on our side: no more reads, what was received is stored, then the connection ends. */
  private draining = false;
  /** Dropped: unprocessed bytes are discarded (records already decoded are still stored). */
  private aborted = false;
  private closed = false;
  private finished = false;
  private resolveDone!: () => void;
  /** Resolves once the connection is closed and its last records are stored. */
  readonly done = new Promise<void>((resolve) => (this.resolveDone = resolve));

  constructor(
    private readonly listener: FluentListener,
    readonly socket: net.Socket,
  ) {
    const { config } = listener;
    this.remote = socket.remoteAddress ?? 'an unknown address';
    // Records that name no host come from the client's machine; for local clients that is this one.
    this.defaultHost = isLoopback(socket.remoteAddress) ? localHostName() : null;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60_000);
    if (config.idleTimeoutMs) socket.setTimeout(config.idleTimeoutMs, () => this.drain());
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('end', () => {
      this.ended = true;
      void this.pump();
    });
    socket.on('error', (err) => listener.ctx.log.debug(`Fluent Forward: connection from ${this.remote}: ${errorMessage(err)}`));
    socket.once('close', () => {
      this.closed = true;
      this.clearTimers();
      void this.pump();
    });
    if (config.sharedKey) this.sendHelo();
  }

  private sendHelo(): void {
    const { config } = this.listener;
    this.phase = 'handshake';
    this.nonce = randomBytes(16);
    this.authSalt = config.user ? randomBytes(16) : null;
    // Binary nonce and salt: clients hash the raw bytes; an empty auth string means "no credentials needed".
    this.reply(['HELO', { nonce: this.nonce, auth: this.authSalt ?? '', keepalive: true }]);
    this.handshakeTimer = setTimeout(() => {
      this.listener.warnAuth(`Fluent Forward: closed a connection from ${this.remote} that sent no PING within ${config.handshakeTimeoutMs / 1000} s`);
      this.abort();
    }, config.handshakeTimeoutMs);
    this.handshakeTimer.unref();
  }

  private hold(bytes: number): void {
    this.held += bytes;
    this.listener.inflight += bytes;
  }

  private onData(chunk: Buffer): void {
    if (this.aborted || this.draining) return;
    if (this.listener.inflight + chunk.length > this.listener.config.maxInflightBytes) {
      this.listener.warnConn(
        `Fluent Forward: closed a connection from ${this.remote}: more than OPSVORN_FLUENT_MAX_INFLIGHT_MB of logs are waiting to be stored (the client retries unacknowledged chunks)`,
      );
      this.abort();
      return;
    }
    this.append(chunk);
    this.hold(chunk.length);
    void this.pump();
  }

  /** Adds received bytes; while the pump runs the old buffer is never overwritten (frames point into it). */
  private append(chunk: Buffer): void {
    if (this.start === this.len && !this.pumping) {
      this.start = this.len = 0;
      // A large message is gone: give its buffer back.
      if (this.data.length > 4 * MB) this.data = Buffer.alloc(0);
    }
    if (this.len + chunk.length > this.data.length) {
      const live = this.len - this.start;
      const need = live + chunk.length;
      if (!this.pumping && need <= this.data.length) {
        this.data.copy(this.data, 0, this.start, this.len);
      } else {
        const next = Buffer.allocUnsafe(Math.max(64 * 1024, need + (need >> 1)));
        this.data.copy(next, 0, this.start, this.len);
        this.data = next;
      }
      this.start = 0;
      this.len = live;
    }
    chunk.copy(this.data, this.len);
    this.len += chunk.length;
  }

  /** The next complete message, or null when more bytes are needed. */
  private nextFrame(): Buffer | null {
    if (this.start >= this.len) return null;
    const view = this.data.subarray(this.start, this.len);
    const end = this.framer.next(view, view.length);
    if (end < 0) {
      if (this.framer.needed > this.listener.config.maxMessageBytes) {
        const limit = this.listener.config.maxMessageBytes / MB;
        throw new FluentConnectionError(
          `a message larger than ${limit} MiB (OPSVORN_FLUENT_MAX_MESSAGE_MB) arrived: lower the forward output's chunk_limit_size (Fluentd) or Buffer_Chunk_Size (Fluent Bit) below ${limit} MiB`,
        );
      }
      return null;
    }
    this.framer.consumed(end);
    this.start += end;
    return view.subarray(0, end);
  }

  /** Stops reading, then stores what was received (acknowledging it) and ends the connection. */
  drain(): void {
    if (this.draining || this.closed) return;
    this.draining = true;
    this.socket.pause();
    void this.pump();
  }

  /** Drops the connection; records already decoded are still stored, without acks. */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.clearTimers();
    this.socket.destroy();
  }

  private clearTimers(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.flushTimer = this.handshakeTimer = null;
  }

  private shouldFlush(idle: boolean): boolean {
    const b = this.batch;
    if (!b.records.length && !b.invalid && !b.acks.length) return false;
    if (b.records.length >= MAX_BATCH_RECORDS || b.weight >= MAX_BATCH_BYTES || this.flushDue) return true;
    // Under memory pressure records do not wait for more.
    if (this.listener.inflight > this.listener.config.maxInflightBytes / 2) return true;
    // Clients waiting for acks, and connections that are going away, are served at once.
    return idle && (b.acks.length > 0 || this.ended || this.draining || this.aborted || this.closed);
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.finished) return;
    this.pumping = true;
    if (!this.closed) this.socket.pause();
    const processors = this.listener.processors;
    for (;;) {
      try {
        const frame = this.aborted ? null : this.nextFrame();
        if (frame) {
          try {
            await processors.run(() => this.handle(frame));
          } finally {
            this.hold(-frame.length);
          }
          if (this.shouldFlush(false)) await processors.run(() => this.flush());
          continue;
        }
        if (this.shouldFlush(true)) {
          await processors.run(() => this.flush());
          continue;
        }
        break;
      } catch (err) {
        if (!this.fail(err)) break;
      }
    }
    this.pumping = false;
    if (this.closed) return this.finish();
    if (this.aborted) return;
    if (this.ended || this.draining) {
      const partial = this.len - this.start;
      if (partial > 0 && !this.draining) {
        this.listener.warnConn(`Fluent Forward: the client at ${this.remote} closed the connection in the middle of a message (${partial} bytes dropped)`);
      }
      this.endSocket();
      return;
    }
    this.socket.resume();
  }

  /** Ends our side after the replies written so far; what still arrives is discarded. */
  private endSocket(): void {
    this.socket.end();
    // A paused socket never sees the client's FIN: keep reading so the connection can close.
    this.socket.resume();
    setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS).unref();
  }

  /**
   * Handles an error from the pump. True when the connection still stores and acknowledges the
   * messages before the bad one (a protocol error: nothing after it is read); false when it is dropped.
   */
  private fail(err: unknown): boolean {
    if (err instanceof StoreUnavailableError) {
      // deliver() logged it; the client resends what was not acknowledged.
      this.listener.ctx.log.debug(`Fluent Forward: closing the connection from ${this.remote}: ${err.message}`);
    } else if (err instanceof FluentKeyError) {
      this.listener.warnAuth(`Fluent Forward: closing the connection from ${this.remote}: ${err.message}`);
    } else {
      const reason = err instanceof MsgpackError ? `the data is not valid MessagePack (${err.message})` : errorMessage(err);
      this.listener.warnConn(`Fluent Forward: closed the connection from ${this.remote}: ${reason}`);
      if (!this.aborted && !this.closed) {
        this.hold(-(this.len - this.start));
        this.start = this.len;
        this.framer.reset();
        this.draining = true;
        this.socket.pause();
        return true;
      }
    }
    this.abort();
    return false;
  }

  private finish(): void {
    if (this.finished || this.pumping) return;
    this.finished = true;
    this.clearTimers();
    this.hold(-this.held);
    this.data = Buffer.alloc(0);
    this.start = this.len = 0;
    this.resolveDone();
  }

  private reply(value: unknown): void {
    const socket = this.socket;
    if (socket.destroyed || !socket.writable) return;
    socket.write(encodeMsgpack(value));
    if (socket.writableLength > MAX_UNREAD_REPLIES) {
      this.listener.warnConn(`Fluent Forward: closed the connection from ${this.remote}: the client does not read acknowledgements`);
      this.abort();
    }
  }

  // ------------------------------------------------------------ messages

  private async handle(frame: Buffer): Promise<void> {
    if (this.phase === 'handshake') return this.onPing(frame);
    const r = new MsgpackReader(frame);
    const n = r.arrayHeader();
    if (n === null) {
      // nil is a heartbeat; anything else is not this protocol (JSON, HTTP, another client).
      const v = r.value();
      if (v === null) return;
      throw new FluentConnectionError(`a message must be an array (got ${kindOf(v)}): is the client speaking the Forward protocol in MessagePack?`);
    }
    this.batch.bytes += frame.length;
    if (n < 2) {
      this.reject(`a message must hold a tag and events (got ${n} element${n === 1 ? '' : 's'})`);
      return;
    }
    const tag = textOf(r.value());
    const second = frame[r.pos]!;
    if (isArrayByte(second)) return this.forwardMode(r, n, tag);
    if (isRawByte(second)) return this.packedMode(r, n, tag);
    return this.messageMode(r, n, tag);
  }

  /** [tag, [[time, record], ...], option?] */
  private async forwardMode(r: MsgpackReader, n: number, tag: string | null): Promise<void> {
    const entriesAt = r.pos;
    r.skip();
    const option = n >= 3 ? optionOf(r.value()) : null;
    r.pos = entriesAt;
    const count = r.arrayHeader()!;
    if (this.accepts(tag, option, count)) {
      for (let i = 0; i < count; i++) {
        const at = r.pos;
        const entry = this.decodeRecord(r);
        if (entry !== undefined) this.addEntry(tag!, entry, r.pos - at);
        if ((i + 1) % YIELD_EVERY === 0) await this.breathe();
      }
    }
    this.ack(option);
  }

  /** [tag, entries (str or bin of concatenated [time, record] arrays, gzip when compressed), option?] */
  private async packedMode(r: MsgpackReader, n: number, tag: string | null): Promise<void> {
    let entries = r.bytes()!;
    const option = n >= 3 ? optionOf(r.value()) : null;
    if (this.accepts(tag, option, 1)) {
      const compressed = option?.compressed ?? 'text';
      if (compressed === 'gzip') {
        const max = this.listener.config.maxDecompressedBytes;
        try {
          entries = await gunzip(entries, { maxOutputLength: max });
        } catch (err) {
          const tooLarge = (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
          this.reject(
            tooLarge
              ? `a compressed chunk inflates beyond ${max / MB} MiB (OPSVORN_FLUENT_MAX_DECOMPRESSED_MB): lower the forward output's chunk_limit_size`
              : `a compressed chunk is not valid gzip (${errorMessage(err)})`,
          );
          return this.ack(option);
        }
      } else if (compressed !== 'text') {
        this.reject(`compression "${compressed}" is not supported (use gzip)`);
        return this.ack(option);
      }
      const er = new MsgpackReader(entries);
      try {
        for (let i = 0; !er.done; i++) {
          const at = er.pos;
          const entry = this.decodeRecord(er);
          if (entry !== undefined) this.addEntry(tag!, entry, er.pos - at);
          if ((i + 1) % YIELD_EVERY === 0) await this.breathe();
        }
      } catch (err) {
        if (!(err instanceof MsgpackError)) throw err;
        // Unlike top-level messages, packed entries are not framed before decoding: the rest is lost.
        this.reject(`the packed entries are cut short or not valid MessagePack (${err.message})`);
      }
    }
    this.ack(option);
  }

  /** [tag, time, record, option?] */
  private messageMode(r: MsgpackReader, n: number, tag: string | null): void {
    const time = r.value();
    const at = r.pos;
    const record = n >= 3 ? this.decodeRecord(r) : null;
    const size = r.pos - at;
    const option = n >= 4 ? optionOf(r.value()) : null;
    if (n < 3) this.reject('a message must hold a tag, a time and a record');
    else if (this.accepts(tag, option, 1) && record !== undefined) this.addEvent(tag!, time, record, size);
    this.ack(option);
  }

  /** Decodes one record or entry within its own limits; undefined (counted invalid) when it exceeds them. */
  private decodeRecord(r: MsgpackReader): MsgpackValue | undefined {
    const at = r.pos;
    try {
      const reader = new MsgpackReader(r.buf, at, r.end, RECORD_LIMITS);
      const v = reader.value();
      r.pos = reader.pos;
      return v;
    } catch (err) {
      r.pos = at;
      r.skip();
      this.reject(`an event is too large or too deeply nested (${errorMessage(err)})`);
      return undefined;
    }
  }

  /** Whether a message's events are to be read: a tag, and log events (not Fluent Bit metrics or traces). */
  private accepts(tag: string | null, option: MessageOption | null, events: number): boolean {
    const signal = option?.signal;
    if (signal !== null && signal !== undefined && signal !== 0) {
      const kind = SIGNALS[signal] ?? `signal ${signal}`;
      this.reject(`Fluent Bit ${kind} are not accepted over Fluent Forward (send them with Fluent Bit's opentelemetry output to /v1/${kind})`, 1);
      return false;
    }
    if (tag === null || !tag.trim()) {
      this.reject('a message must start with its tag (a string)', Math.max(1, events));
      return false;
    }
    return true;
  }

  /** [time, record] or Fluent Bit's [[time, metadata], record]. */
  private addEntry(tag: string, entry: MsgpackValue, size: number): void {
    if (!Array.isArray(entry) || entry.length < 2) {
      this.reject(`an event must be a [time, record] array (got ${kindOf(entry)})`);
      return;
    }
    this.addEvent(tag, entry[0]!, entry[1]!, size);
  }

  private addEvent(tag: string, timeValue: MsgpackValue, record: MsgpackValue, size: number): void {
    let time = timeValue;
    let metadata: Record<string, unknown> | null = null;
    if (Array.isArray(time)) {
      if (isMap(time[1])) metadata = plainValue(time[1]) as Record<string, unknown>;
      time = time[0] ?? null;
    }
    // Fluent Bit's group start and end markers, and Fluentd's empty events, carry no log.
    if (isGroupMarker(time) || record === null) return;
    if (!isMap(record)) {
      this.reject(`an event's record must be a map (got ${kindOf(record)})`);
      return;
    }
    let log: LogInput;
    try {
      log = fluentLog({ tag, time: eventTime(time), record: plainValue(record) as Record<string, unknown>, metadata }, { host: this.defaultHost });
    } catch (err) {
      this.reject(`an event cannot be read (${errorMessage(err)})`);
      return;
    }
    const b = this.batch;
    b.records.push(log);
    b.weight += size;
    this.hold(size);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushDue = true;
        void this.pump();
      }, this.listener.config.flushIntervalMs);
      this.flushTimer.unref();
    }
  }

  private reject(reason: string, events = 1): void {
    const b = this.batch;
    b.invalid += events;
    if (b.errors.length < 5 && !b.errors.includes(reason)) b.errors.push(reason);
  }

  private ack(option: MessageOption | null): void {
    if (option?.chunk) this.batch.acks.push(option.chunk);
  }

  /** Stores a full batch mid-message, and lets other connections run during long messages. */
  private async breathe(): Promise<void> {
    if (this.shouldFlush(false)) await this.flush();
    else await yieldToEventLoop();
  }

  /** Stores the batch, then acknowledges its chunks. Throws (no ack) when the records cannot be stored. */
  private async flush(): Promise<void> {
    const batch = this.batch;
    this.batch = emptyBatch();
    this.flushDue = false;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    try {
      if (batch.records.length || batch.invalid) await this.listener.store(batch, this.remote);
    } finally {
      this.hold(-batch.weight);
    }
    for (const chunk of batch.acks) this.reply({ ack: chunk });
  }

  // ------------------------------------------------------------ handshake

  /** ['PING', client_hostname, shared_key_salt, sha512_hex(salt + client_hostname + nonce + shared_key), username, sha512_hex(auth_salt + username + password)] */
  private onPing(frame: Buffer): void {
    const { config } = this.listener;
    const sharedKey = config.sharedKey!;
    let reason = 'the server requires the shared key handshake: set shared_key (and self_hostname) in the forward output';
    let accepted = false;
    let salt: Buffer | null = null;
    try {
      const r = new MsgpackReader(frame, 0, frame.length, PING_LIMITS);
      const n = r.arrayHeader();
      if (n !== null && n >= 4 && r.bytes()?.toString('latin1') === 'PING') {
        const hostname = r.bytes();
        salt = r.bytes();
        const digest = r.bytes();
        const username = n >= 6 ? r.bytes() : null;
        const passwordDigest = n >= 6 ? r.bytes() : null;
        this.clientHostname = hostname?.toString('utf8') || null;
        if (!hostname || !salt) reason = 'invalid PING message';
        else if (!digestMatches(digest, sha512hex(salt, hostname, this.nonce, sharedKey))) reason = 'shared_key mismatch';
        else if (config.user && !(username?.toString('utf8') === config.user.username && digestMatches(passwordDigest, sha512hex(this.authSalt!, username, config.user.password)))) {
          reason = 'username/password mismatch';
        } else accepted = true;
      }
    } catch {
      reason = 'invalid PING message';
    }
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    if (accepted && salt) {
      this.phase = 'ready';
      this.reply(['PONG', true, '', config.hostname, sha512hex(salt, config.hostname, this.nonce, sharedKey)]);
      return;
    }
    const who = this.clientHostname ? `${this.remote} (${this.clientHostname})` : this.remote;
    this.listener.warnAuth(`Fluent Forward: rejected the client at ${who}: ${reason}`);
    this.reply(['PONG', false, reason, '', '']);
    // Nothing else from this client is read; the PONG is delivered before the connection ends.
    this.aborted = true;
    this.endSocket();
  }
}

// ---------------------------------------------------------------- listener

export interface FluentStats {
  connections: number;
  events: number;
  invalid: number;
  rejectedClients: number;
}

export class FluentListener {
  /** Who the logs are attributed to (OPSVORN_FLUENT_INGEST_KEY), after start(). */
  principal: IntakePrincipal | null = null;
  /** Received bytes not yet stored, across connections. */
  inflight = 0;
  readonly processors = new Semaphore(PROCESSORS);
  readonly stats: FluentStats = { connections: 0, events: 0, invalid: 0, rejectedClients: 0 };
  readonly warnAuth: (message: string) => void;
  readonly warnConn: (message: string) => void;
  readonly warnData: (message: string) => void;
  private server: net.Server | null = null;
  private udp: dgram.Socket | null = null;
  private readonly connections = new Set<FluentConnection>();
  private stopping = false;

  constructor(
    readonly ctx: Ctx,
    readonly config: FluentConfig,
    private readonly graceMs = 5000,
  ) {
    const warn = (m: string) => ctx.log.warn(m);
    this.warnAuth = throttledLog(warn);
    this.warnConn = throttledLog(warn);
    this.warnData = throttledLog(warn);
  }

  /** The bound TCP port (useful with port 0), or null when not listening. */
  get port(): number | null {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : null;
  }

  /** The UDP heartbeat port, or null when it could not be bound. */
  get udpPort(): number | null {
    try {
      return this.udp?.address().port ?? null;
    } catch {
      return null;
    }
  }

  get openConnections(): number {
    return this.connections.size;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const { ctx, config } = this;
    this.stopping = false;
    if (config.key) {
      try {
        this.principal = await authenticateKey(ctx, config.key);
      } catch (err) {
        throw new Error(`OPSVORN_FLUENT_INGEST_KEY was rejected: ${errorMessage(err)}`);
      }
    }
    let server: net.Server;
    if (config.tls) {
      let cert: Buffer;
      let key: Buffer;
      try {
        [cert, key] = await Promise.all([readFile(config.tls.certFile), readFile(config.tls.keyFile)]);
      } catch (err) {
        throw new Error(`cannot read the TLS certificate or key: ${errorMessage(err)}`);
      }
      let secure: tls.Server;
      try {
        secure = tls.createServer({ cert, key, allowHalfOpen: true, handshakeTimeout: config.handshakeTimeoutMs });
      } catch (err) {
        throw new Error(`invalid TLS certificate or key: ${errorMessage(err)}`);
      }
      secure.on('secureConnection', (socket) => this.accept(socket));
      secure.on('tlsClientError', (err, socket) => ctx.log.debug(`Fluent Forward: TLS handshake with ${socket.remoteAddress ?? 'a client'} failed: ${errorMessage(err)}`));
      server = secure;
    } else {
      server = net.createServer({ allowHalfOpen: true }, (socket) => this.accept(socket));
    }
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      server.close();
      throw new Error(`cannot listen on ${hostPort(config.host, config.port)}: ${listenErrorMessage(err, config.port)}`);
    }
    server.maxConnections = config.maxConnections;
    server.on('error', (err) => ctx.log.error(`Fluent Forward: server error: ${errorMessage(err)}`));
    this.server = server;
    await this.startHeartbeats();

    const where = hostPort(config.host, this.port);
    const parts = [config.tls ? 'TLS' : 'cleartext', config.sharedKey ? `shared key handshake${config.user ? ' with credentials' : ''}` : 'no handshake'];
    if (this.principal) parts.push(`logs attributed to ingest key "${this.principal.name}"`);
    ctx.log.info(`Fluent Forward listening on ${where} (${parts.join(', ')})`);
    if (!isLoopback(config.host)) {
      if (!config.tls) ctx.log.warn(`Fluent Forward on ${where} is not encrypted: logs cross the network in clear text (set OPSVORN_FLUENT_TLS_CERT and OPSVORN_FLUENT_TLS_KEY)`);
      if (!config.sharedKey && !config.allowList) {
        ctx.log.warn(`Fluent Forward on ${where} accepts logs without any credentials from every client that can reach it: restrict it with OPSVORN_FLUENT_ALLOW_CIDRS or a firewall`);
      }
    }
  }

  /** Fluentd's legacy UDP heartbeat on the same port number (best effort: TCP works without it). */
  private async startHeartbeats(): Promise<void> {
    const { config, ctx } = this;
    const udp = dgram.createSocket(net.isIPv6(config.host) ? 'udp6' : 'udp4');
    try {
      await new Promise<void>((resolve, reject) => {
        udp.once('error', reject);
        udp.bind(this.port!, config.host, () => {
          udp.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      udp.close();
      ctx.log.warn(`Fluent Forward: UDP heartbeats are not answered (${listenErrorMessage(err, this.port!)}); clients using heartbeat_type udp should use transport`);
      return;
    }
    udp.on('error', (err) => ctx.log.debug(`Fluent Forward: UDP heartbeat error: ${errorMessage(err)}`));
    udp.on('message', (message, from) => {
      if (message.length > MAX_HEARTBEAT || (config.allowList && !config.allowList.allows(from.address))) return;
      udp.send(HEARTBEAT_REPLY, from.port, from.address);
    });
    this.udp = udp;
  }

  private accept(socket: net.Socket): void {
    const { config } = this;
    if (this.stopping) {
      socket.destroy();
      return;
    }
    if (config.allowList && !config.allowList.allows(socket.remoteAddress)) {
      this.stats.rejectedClients++;
      this.warnAuth(`Fluent Forward: refused a connection from ${socket.remoteAddress ?? 'an unknown address'} (not in OPSVORN_FLUENT_ALLOW_CIDRS)`);
      socket.destroy();
      return;
    }
    this.stats.connections++;
    const connection = new FluentConnection(this, socket);
    this.connections.add(connection);
    void connection.done.then(() => this.connections.delete(connection));
  }

  /** Stores a connection's batch (records and invalid events count toward usage). */
  async store(batch: Batch, from: string): Promise<void> {
    const { ctx, config } = this;
    if (config.key) {
      try {
        await authenticateKey(ctx, config.key);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode < 500) throw new FluentKeyError(`OPSVORN_FLUENT_INGEST_KEY is no longer accepted (${err.message}); logs are refused until it is replaced`);
        throw new FluentKeyError(`the ingest key cannot be verified right now (${errorMessage(err)}); the client retries unacknowledged chunks`);
      }
    }
    const delivery = await deliver(ctx, 'logs', 'fluent', { records: batch.records, invalid: batch.invalid, errors: batch.errors }, batch.bytes);
    this.stats.events += delivery.accepted;
    this.stats.invalid += delivery.rejected;
    if (delivery.rejected) {
      this.warnData(`Fluent Forward: skipped ${delivery.rejected} invalid event${delivery.rejected === 1 ? '' : 's'} from ${from}: ${delivery.errors.join('; ')}`);
    }
  }

  /**
   * Stops accepting connections; open connections stop reading, store and acknowledge what they
   * received, and close. Connections still open after the grace period are dropped (idempotent).
   */
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.stopping = true;
    this.udp?.close();
    this.udp = null;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const connections = [...this.connections];
    for (const c of connections) c.drain();
    let force: NodeJS.Timeout | null = null;
    const drained = Promise.all(connections.map((c) => c.done));
    await Promise.race([
      drained,
      new Promise<void>((resolve) => {
        force = setTimeout(() => {
          for (const c of this.connections) c.abort();
          resolve();
        }, this.graceMs);
      }),
    ]);
    if (force) clearTimeout(force);
    await drained;
    await closed;
  }
}

export function fluentService(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): TelemetryService {
  const { config, error } = fluentSettings(env);
  return listenerService(ctx, 'fluent', 'wire-fluent', { error, create: config ? () => new FluentListener(ctx, config) : null });
}
