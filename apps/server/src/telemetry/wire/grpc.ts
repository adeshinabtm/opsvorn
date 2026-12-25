// A gRPC server on node:http2, following grpc/grpc doc/PROTOCOL-HTTP2.md: unary and
// server-streaming calls with length-prefixed protobuf messages, identity/deflate/gzip message
// compression, grpc-timeout deadlines, grpc-status/grpc-message trailers and trailers-only error
// responses. Limits: message size, request bytes in progress, connections, concurrent streams per
// connection and idle connections (GOAWAY). The OTLP/gRPC listener (grpc-otlp.ts) is built on it.
import http2 from 'node:http2';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { errorMessage, type Logger } from '../../lib/util';
import { ProtoWriter } from '../intake/protobuf';
import { type AllowList, hostPort, listenErrorMessage } from './listener-util';

export const GrpcStatus = {
  OK: 0,
  CANCELLED: 1,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
} as const;

/** Ends a call with a gRPC status; `retryAfterSeconds` adds a google.rpc.RetryInfo detail. */
export class GrpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'GrpcError';
  }
}

const KB = 1024;
const MB = 1024 * KB;
const round1 = (n: number) => Math.round(n * 10) / 10;
const formatBytes = (bytes: number) => (bytes >= MB ? `${round1(bytes / MB)} MiB` : bytes >= KB ? `${round1(bytes / KB)} KiB` : `${bytes} bytes`);

/** The grpc-message header value: UTF-8 with '%' and bytes outside printable ASCII percent-encoded. */
export function encodeGrpcMessage(message: string): string {
  let out = '';
  for (const b of Buffer.from(message.length > 1024 ? `${message.slice(0, 1021)}...` : message, 'utf8')) {
    out += b >= 0x20 && b <= 0x7e && b !== 0x25 ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const TIMEOUT_UNIT_MS: Record<string, number> = { H: 3_600_000, M: 60_000, S: 1000, m: 1, u: 1e-3, n: 1e-6 };

/** A grpc-timeout header in milliseconds: null when absent, NaN when malformed. */
export function parseGrpcTimeout(value: string | undefined): number | null {
  if (value === undefined) return null;
  const m = /^(\d{1,8})([HMSmun])$/.exec(value.trim());
  return m ? Number(m[1]) * TIMEOUT_UNIT_MS[m[2]!]! : NaN;
}

/** A length-prefixed message: compressed flag, 4-byte big-endian length, message. */
export function frameMessage(message: Uint8Array, compressed = false): Buffer {
  const head = Buffer.alloc(5);
  head[0] = compressed ? 1 : 0;
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

export const GRPC_ENCODINGS = ['identity', 'deflate', 'gzip'] as const;
const ACCEPT_ENCODING = GRPC_ENCODINGS.join(',');
const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);

async function decompress(encoding: string, data: Buffer, max: number): Promise<Buffer> {
  const opts = { maxOutputLength: max };
  try {
    if (encoding === 'gzip') return await gunzip(data, opts);
    // "deflate" is zlib-wrapped; accept raw deflate too.
    const zlibWrapped = data.length >= 2 && (data[0]! & 0x0f) === 8 && ((data[0]! << 8) | data[1]!) % 31 === 0;
    return zlibWrapped ? await inflate(data, opts) : await inflateRaw(data, opts);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      throw new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `The decompressed request message is larger than the ${formatBytes(max)} limit`);
    }
    throw new GrpcError(GrpcStatus.INTERNAL, `Cannot decompress the ${encoding} request message: ${errorMessage(err)}`);
  }
}

/** grpc-status-details-bin: google.rpc.Status with a google.rpc.RetryInfo detail. */
function retryDetails(code: number, message: string, seconds: number): string {
  const retryInfo = new ProtoWriter().message(1, new ProtoWriter().uint(1, seconds));
  const any = new ProtoWriter().string(1, 'type.googleapis.com/google.rpc.RetryInfo').message(2, retryInfo);
  return new ProtoWriter().uint(1, code).string(2, message).message(3, any).finish().toString('base64');
}

function statusHeaders(code: number, message: string, retryAfterSeconds?: number): http2.OutgoingHttpHeaders {
  const headers: http2.OutgoingHttpHeaders = { 'grpc-status': String(code) };
  if (message) headers['grpc-message'] = encodeGrpcMessage(message);
  if (retryAfterSeconds && code !== GrpcStatus.OK) headers['grpc-status-details-bin'] = retryDetails(code, message, retryAfterSeconds);
  return headers;
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export interface GrpcCall {
  /** /package.Service/Method */
  readonly path: string;
  /** Request headers (gRPC metadata). */
  readonly metadata: http2.IncomingHttpHeaders;
  readonly remoteAddress: string | undefined;
  /** Aborted when the client cancels or the deadline passes. */
  readonly signal: AbortSignal;
  /** Aborted when the server starts shutting down (long-lived streams should end). */
  readonly shutdown: AbortSignal;
}

export interface GrpcMethod {
  /** Runs before the request message is read (authentication); throw a GrpcError to refuse the call. */
  authorize?(call: GrpcCall): Promise<void> | void;
  /** A unary method: returns the response message. */
  unary?(request: Buffer, call: GrpcCall): Promise<Buffer> | Buffer;
  /** A server-streaming method: sends messages, then resolves (status OK) or throws (a GrpcError status). */
  serverStream?(request: Buffer, call: GrpcCall, send: (message: Buffer) => void): Promise<void>;
}

export interface GrpcServerOptions {
  /** For log and error messages, e.g. "OTLP/gRPC". */
  name: string;
  log: Omit<Logger, 'child'>;
  /** Methods by path (/package.Service/Method). */
  methods: ReadonlyMap<string, GrpcMethod>;
  /** The error message for a path no method serves. */
  unknownMethod?(path: string): string;
  /** Largest request message, compressed or not. */
  maxMessageBytes: number;
  /** Request bytes buffered across all calls; beyond it calls fail with UNAVAILABLE (clients retry). */
  maxInflightBytes: number;
  maxConcurrentStreams: number;
  maxConnections: number;
  /** Connections without calls for this long are closed with GOAWAY (0 = never). */
  idleTimeoutMs: number;
  /** Client addresses allowed to call (null = everyone). */
  allowList: AllowList | null;
  /** PEM certificate and key: serve TLS (h2) instead of cleartext HTTP/2 (h2c). */
  tls: { cert: Buffer; key: Buffer } | null;
}

// Larger flow-control windows than the HTTP/2 default (64 KiB) let big export batches arrive quickly.
const STREAM_WINDOW = 1 * MB;
const SESSION_WINDOW = 8 * MB;

class ServerCall implements GrpcCall {
  readonly controller = new AbortController();
  /** Request bytes held in memory (counted against maxInflightBytes). */
  held = 0;
  requestComplete: boolean;
  private done = false;

  constructor(
    readonly stream: http2.ServerHttp2Stream,
    readonly path: string,
    readonly metadata: http2.IncomingHttpHeaders,
    readonly remoteAddress: string | undefined,
    readonly shutdown: AbortSignal,
    private readonly contentType: string,
  ) {
    this.requestComplete = stream.endAfterHeaders;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get finished(): boolean {
    return this.done || this.stream.destroyed || this.stream.closed;
  }

  private headers(): http2.OutgoingHttpHeaders {
    return { ':status': 200, 'content-type': this.contentType, 'grpc-accept-encoding': ACCEPT_ENCODING };
  }

  /** Sends a response message (headers first). */
  send(message: Buffer): void {
    if (this.finished) return;
    try {
      if (!this.stream.headersSent) this.stream.respond(this.headers(), { waitForTrailers: true });
      this.stream.write(frameMessage(message));
    } catch {
      // The client went away.
    }
  }

  /** A unary call's response message and OK status. */
  reply(message: Buffer): void {
    if (this.finished) return;
    this.done = true;
    try {
      this.stream.respond(this.headers(), { waitForTrailers: true });
      this.stream.once('wantTrailers', () => this.sendTrailers(statusHeaders(GrpcStatus.OK, '')));
      this.stream.end(frameMessage(message));
    } catch {
      // The client went away.
    }
  }

  /** Ends the call: trailers after the messages sent so far, or a trailers-only response. */
  finish(code: number, message: string, retryAfterSeconds?: number): void {
    if (this.finished) return;
    this.done = true;
    const status = statusHeaders(code, message, retryAfterSeconds);
    try {
      if (this.stream.headersSent) {
        this.stream.once('wantTrailers', () => this.sendTrailers(status));
        this.stream.end();
      } else {
        this.stream.respond({ ...this.headers(), ...status }, { endStream: true });
      }
      // Tell the client to stop sending a request that will not be read (after the response).
      if (!this.requestComplete) this.stream.close(http2.constants.NGHTTP2_NO_ERROR);
    } catch {
      // The client went away.
    }
  }

  private sendTrailers(headers: http2.OutgoingHttpHeaders): void {
    try {
      this.stream.sendTrailers(headers);
    } catch {
      // The stream was reset meanwhile.
    }
  }
}

function plainResponse(stream: http2.ServerHttp2Stream, status: number, text: string, extra: http2.OutgoingHttpHeaders = {}): void {
  try {
    stream.respond({ ':status': status, 'content-type': 'text/plain; charset=utf-8', ...extra });
    stream.end(`${text}\n`);
    if (!stream.endAfterHeaders) stream.close(http2.constants.NGHTTP2_NO_ERROR);
  } catch {
    // The client went away.
  }
}

interface SessionState {
  /** Streams in progress. */
  active: number;
  idleTimer: NodeJS.Timeout | null;
}

export class GrpcServer {
  private server: http2.Http2Server | null = null;
  private readonly sessions = new Map<http2.Http2Session, SessionState>();
  private readonly closing = new AbortController();
  private inflight = 0;

  constructor(readonly options: GrpcServerOptions) {}

  /** The bound port (useful with port 0), or null when not listening. */
  get port(): number | null {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : null;
  }

  /** Open client connections. */
  get connections(): number {
    return this.sessions.size;
  }

  /** Request bytes currently held in memory. */
  get inflightBytes(): number {
    return this.inflight;
  }

  async listen(host: string, port: number): Promise<void> {
    if (this.server) return;
    const { tls, maxConcurrentStreams } = this.options;
    const settings: http2.Settings = { maxConcurrentStreams, initialWindowSize: STREAM_WINDOW };
    let server: http2.Http2Server;
    try {
      // Both server kinds emit the same session and stream events.
      server = tls
        ? (http2.createSecureServer({ cert: tls.cert, key: tls.key, allowHTTP1: false, settings }) as unknown as http2.Http2Server)
        : http2.createServer({ settings });
    } catch (err) {
      throw new Error(`invalid TLS certificate or key: ${errorMessage(err)}`);
    }
    server.on('session', (session) => this.onSession(session));
    server.on('stream', (stream, headers) => this.onStream(stream, headers));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      server.close();
      throw new Error(`cannot listen on ${hostPort(host, port)}: ${listenErrorMessage(err, port)}`, { cause: err });
    }
    server.maxConnections = this.options.maxConnections;
    server.on('error', (err) => this.options.log.error(`${this.options.name}: server error: ${errorMessage(err)}`));
    this.server = server;
  }

  /**
   * Stops accepting connections, sends GOAWAY on every connection and lets calls in progress finish;
   * connections still open after `graceMs` are closed (idempotent).
   */
  async close(graceMs = 5000): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.closing.abort();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const session of this.sessions.keys()) session.close();
    const force = setTimeout(() => {
      for (const session of this.sessions.keys()) session.destroy();
    }, graceMs);
    await closed;
    clearTimeout(force);
  }

  private onSession(session: http2.ServerHttp2Session): void {
    const state: SessionState = { active: 0, idleTimer: null };
    this.sessions.set(session, state);
    session.on('error', (err) => this.options.log.debug(`${this.options.name}: connection error: ${errorMessage(err)}`));
    session.once('close', () => {
      if (state.idleTimer) clearTimeout(state.idleTimer);
      this.sessions.delete(session);
    });
    if (this.closing.signal.aborted) {
      session.close();
      return;
    }
    try {
      session.setLocalWindowSize(SESSION_WINDOW);
    } catch {
      // The connection is already closing.
    }
    this.armIdleTimer(session, state);
  }

  private armIdleTimer(session: http2.Http2Session, state: SessionState): void {
    const ms = this.options.idleTimeoutMs;
    if (!ms || state.active || state.idleTimer || session.closed || session.destroyed) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (!state.active) session.close();
    }, ms);
    state.idleTimer.unref();
  }

  private onStream(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void {
    const session = stream.session;
    const state = session ? this.sessions.get(session) : undefined;
    if (session && state) {
      state.active++;
      if (state.idleTimer) clearTimeout(state.idleTimer);
      state.idleTimer = null;
      stream.once('close', () => {
        state.active--;
        this.armIdleTimer(session, state);
      });
    }
    stream.on('error', (err) => this.options.log.debug(`${this.options.name}: stream error: ${errorMessage(err)}`));
    void this.handle(stream, headers);
  }

  private async handle(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): Promise<void> {
    const { name, methods, allowList } = this.options;
    if (headers[':method'] !== 'POST') return plainResponse(stream, 405, `This is the ${name} port: gRPC calls are HTTP/2 POST requests`, { allow: 'POST' });
    const contentType = first(headers['content-type']) ?? '';
    const media = /^application\/grpc(?:\+([\w.-]+))?\s*(?:;|$)/i.exec(contentType);
    if (!media) return plainResponse(stream, 415, `This is the ${name} port: the Content-Type must be application/grpc (got "${contentType}")`);

    const path = first(headers[':path']) ?? '';
    const remoteAddress = stream.session?.socket?.remoteAddress;
    const call = new ServerCall(stream, path, headers, remoteAddress, this.closing.signal, media[1] ? contentType.split(';')[0]!.trim() : 'application/grpc');
    if (media[1] && media[1].toLowerCase() !== 'proto') return call.finish(GrpcStatus.UNIMPLEMENTED, `Only protobuf messages are supported, not application/grpc+${media[1]}`);
    if (allowList && !allowList.allows(remoteAddress)) return call.finish(GrpcStatus.PERMISSION_DENIED, `This client address is not allowed to use the ${name} port`);
    const method = methods.get(path);
    if (!method) return call.finish(GrpcStatus.UNIMPLEMENTED, this.options.unknownMethod?.(path) ?? `Unknown method ${path}`);
    if (this.closing.signal.aborted) return call.finish(GrpcStatus.UNAVAILABLE, `The ${name} server is shutting down`);
    const encoding = (first(headers['grpc-encoding']) ?? 'identity').trim().toLowerCase();
    if (!(GRPC_ENCODINGS as readonly string[]).includes(encoding)) {
      return call.finish(GrpcStatus.UNIMPLEMENTED, `Unsupported grpc-encoding "${encoding}" (supported: ${GRPC_ENCODINGS.join(', ')})`);
    }
    const timeout = parseGrpcTimeout(first(headers['grpc-timeout']));
    if (Number.isNaN(timeout)) return call.finish(GrpcStatus.INVALID_ARGUMENT, `Malformed grpc-timeout "${first(headers['grpc-timeout'])}"`);

    let deadline: NodeJS.Timeout | undefined;
    // Deadlines beyond setTimeout's range (~24 days) are as good as none.
    if (timeout !== null && timeout <= 2_147_483_647) {
      deadline = setTimeout(() => {
        const err = new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded');
        call.finish(err.code, err.message);
        call.controller.abort(err);
      }, timeout);
    }
    stream.once('close', () => {
      clearTimeout(deadline);
      call.controller.abort(new GrpcError(GrpcStatus.CANCELLED, 'The call was cancelled'));
    });

    try {
      await method.authorize?.(call);
      const request = await this.readRequest(call, encoding);
      if (method.unary) call.reply(await method.unary(request, call));
      else if (method.serverStream) {
        await method.serverStream(request, call, (message) => call.send(message));
        call.finish(GrpcStatus.OK, '');
      } else call.finish(GrpcStatus.UNIMPLEMENTED, `${path} is not implemented`);
    } catch (err) {
      if (err instanceof GrpcError) call.finish(err.code, err.message, err.retryAfterSeconds);
      else {
        this.options.log.error(`${name}: ${path} failed: ${errorMessage(err)}`, err);
        call.finish(GrpcStatus.INTERNAL, 'Internal server error');
      }
    } finally {
      clearTimeout(deadline);
      this.inflight -= call.held;
      call.held = 0;
    }
  }

  /** Reads the call's single request message (decompressed). */
  private readRequest(call: ServerCall, encoding: string): Promise<Buffer> {
    const { maxMessageBytes, maxInflightBytes, name } = this.options;
    const { stream, signal } = call;
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let declared = -1;
      let settled = false;
      const settle = (err: unknown, message?: Buffer) => {
        if (settled) return;
        settled = true;
        stream.off('data', onData);
        stream.off('end', onEnd);
        signal.removeEventListener('abort', onAbort);
        if (err) {
          stream.pause();
          reject(err);
        } else resolve(message!);
      };
      const onAbort = () => settle(signal.reason);
      const onData = (chunk: Buffer) => {
        if (this.inflight + chunk.length > maxInflightBytes) {
          return settle(new GrpcError(GrpcStatus.UNAVAILABLE, `The ${name} server is busy (${formatBytes(maxInflightBytes)} of requests in progress); retry later`, 1));
        }
        this.inflight += chunk.length;
        call.held += chunk.length;
        chunks.push(chunk);
        size += chunk.length;
        if (declared < 0 && size >= 5) {
          declared = (chunks.length === 1 ? chunk : Buffer.concat(chunks, size)).readUInt32BE(1);
          if (declared > maxMessageBytes) {
            return settle(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `The request message (${formatBytes(declared)}) is larger than the ${formatBytes(maxMessageBytes)} limit`));
          }
        }
        if (declared >= 0 && size > declared + 5) settle(new GrpcError(GrpcStatus.INVALID_ARGUMENT, `${call.path} takes a single request message`));
      };
      const onEnd = () => {
        call.requestComplete = true;
        if (size === 0) return settle(new GrpcError(GrpcStatus.INTERNAL, 'The call has no request message'));
        if (declared < 0 || size < declared + 5) return settle(new GrpcError(GrpcStatus.INTERNAL, 'The request message is truncated'));
        const body = Buffer.concat(chunks, size);
        const payload = body.subarray(5);
        if (body[0] === 0) return settle(null, payload);
        if (body[0] !== 1) return settle(new GrpcError(GrpcStatus.INTERNAL, `Invalid message compression flag ${body[0]}`));
        if (encoding === 'identity') return settle(new GrpcError(GrpcStatus.INTERNAL, 'The request message is marked compressed, but the call has no grpc-encoding'));
        decompress(encoding, payload, maxMessageBytes).then((message) => {
          if (settled) return;
          this.inflight += message.length;
          call.held += message.length;
          settle(null, message);
        }, settle);
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      stream.on('data', onData);
      stream.once('end', onEnd);
    });
  }
}
