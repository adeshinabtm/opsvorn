// Opens a plain-text connection, speaks just enough of the protocol to ask the server to switch to
// TLS (SMTP/IMAP/XMPP STARTTLS, POP3 STLS, FTP AUTH TLS, LDAP StartTLS, the PostgreSQL SSLRequest
// and the MySQL SSL request) and hands the socket back right before the TLS handshake.

import net from 'node:net';
import type { StartTlsKind } from '../../shared/certs';
import { children, readTlv } from './der';

export interface StartTlsTarget {
  connectHost: string;
  port: number;
  kind: StartTlsKind;
  /** The name to announce where the protocol asks for one (the XMPP stream's `to`). */
  domain: string;
}

const MAX_LINE = 8 * 1024;
/** Everything a server may send before the upgrade (greeting, capabilities…). */
const MAX_TOTAL = 64 * 1024;

const PROTOCOL: Record<StartTlsKind, string> = { smtp: 'SMTP', imap: 'IMAP', pop3: 'POP3', ftp: 'FTP', ldap: 'LDAP', xmpp: 'XMPP', postgres: 'PostgreSQL', mysql: 'MySQL' };

/** A protocol-level refusal (code ESTARTTLS): the server answered, but not with an upgrade. */
function refused(message: string): Error {
  return Object.assign(new Error(message), { code: 'ESTARTTLS' });
}

const clip = (s: string) => {
  const t = s.replace(/[^\x20-\x7e]+/g, ' ').trim();
  return t.length > 120 ? `${t.slice(0, 120)}…` : t;
};

/** Buffers what the server sends and hands it out by line, byte count or custom parser. */
class Reader {
  private buf: Buffer = Buffer.alloc(0);
  private total = 0;
  private failure: Error | null = null;
  private closed = false;
  private waiter: (() => void) | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onError);
  }

  private onData = (d: Buffer) => {
    this.total += d.length;
    if (this.total > MAX_TOTAL) {
      this.failure ??= refused('The server sent more than 64 KB before the TLS upgrade');
      this.socket.destroy();
    } else {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    }
    this.wake();
  };

  private onEnd = () => {
    this.closed = true;
    this.wake();
  };

  private onError = (err: Error) => {
    this.failure ??= err;
    this.wake();
  };

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  /** Waits until `parse` finds a complete message at the start of the buffer and consumes it. */
  async take<T>(parse: (buf: Buffer) => { value: T; used: number } | null): Promise<T> {
    for (;;) {
      const r = parse(this.buf);
      if (r) {
        this.buf = this.buf.subarray(r.used);
        return r.value;
      }
      if (this.failure) throw this.failure;
      if (this.closed) throw refused('The server closed the connection before the TLS upgrade');
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }

  line(): Promise<string> {
    return this.take((buf) => {
      const i = buf.indexOf(0x0a);
      if (i < 0) {
        if (buf.length > MAX_LINE) throw refused('The server sent a line longer than 8 KB');
        return null;
      }
      return { value: buf.toString('latin1', 0, i).replace(/\r$/, ''), used: i + 1 };
    });
  }

  bytes(n: number): Promise<Buffer> {
    return this.take((buf) => (buf.length >= n ? { value: Buffer.from(buf.subarray(0, n)), used: n } : null));
  }

  write(data: string | Buffer) {
    this.socket.write(data);
  }

  get pending(): number {
    return this.buf.length;
  }

  /** Stops reading so node:tls can take the socket over. */
  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    this.socket.off('error', this.onError);
    this.socket.on('error', () => undefined);
  }
}

/** An SMTP/FTP reply: "250 OK", or "250-first" … "250 last" (FTP allows free text in between). */
async function codedReply(r: Reader, proto: string): Promise<{ code: number; lines: string[] }> {
  const first = await r.line();
  const m = /^(\d{3})([ -]|$)(.*)$/.exec(first);
  if (!m) throw refused(`Not an ${proto} server: it answered “${clip(first)}”`);
  const lines = [m[3]!];
  if (m[2] === '-') {
    for (;;) {
      const line = await r.line();
      if (line === m[1] || line.startsWith(`${m[1]} `)) {
        lines.push(line.slice(4));
        break;
      }
      lines.push(line.startsWith(`${m[1]}-`) ? line.slice(4) : line);
    }
  }
  return { code: Number(m[1]), lines };
}

const replyText = (reply: { code: number; lines: string[] }) => clip(`${reply.code} ${reply.lines[0] ?? ''}`);

async function smtp(r: Reader) {
  const greeting = await codedReply(r, 'SMTP');
  if (greeting.code !== 220) throw refused(`The SMTP server refused the connection: ${replyText(greeting)}`);
  r.write('EHLO opsvorn.com\r\n');
  const ehlo = await codedReply(r, 'SMTP');
  if (ehlo.code !== 250) throw refused(`The SMTP server refused EHLO: ${replyText(ehlo)}`);
  if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l.trim()))) throw refused('The SMTP server does not offer STARTTLS');
  r.write('STARTTLS\r\n');
  const go = await codedReply(r, 'SMTP');
  if (go.code !== 220) throw refused(`The SMTP server refused STARTTLS: ${replyText(go)}`);
}

async function imap(r: Reader) {
  const greeting = await r.line();
  if (/^\* BYE\b/i.test(greeting)) throw refused(`The IMAP server refused the connection: ${clip(greeting)}`);
  if (!/^\* (OK|PREAUTH)\b/i.test(greeting)) throw refused(`Not an IMAP server: it answered “${clip(greeting)}”`);
  r.write('a1 STARTTLS\r\n');
  for (;;) {
    const line = await r.line();
    if (line.startsWith('* ')) continue;
    if (/^a1 OK\b/i.test(line)) return;
    throw refused(`The IMAP server refused STARTTLS: ${clip(line)}`);
  }
}

async function pop3(r: Reader) {
  const greeting = await r.line();
  if (!greeting.startsWith('+OK')) throw refused(`Not a POP3 server, or it refused the connection: “${clip(greeting)}”`);
  r.write('STLS\r\n');
  const go = await r.line();
  if (!go.startsWith('+OK')) throw refused(`The POP3 server refused STLS: ${clip(go)}`);
}

async function ftp(r: Reader) {
  let greeting = await codedReply(r, 'FTP');
  // 120: "service ready in nnn minutes", followed by the real greeting.
  while (greeting.code === 120) greeting = await codedReply(r, 'FTP');
  if (greeting.code !== 220) throw refused(`The FTP server refused the connection: ${replyText(greeting)}`);
  r.write('AUTH TLS\r\n');
  const go = await codedReply(r, 'FTP');
  if (go.code !== 234) throw refused(`The FTP server refused AUTH TLS: ${replyText(go)}`);
}

const LDAP_RESULTS: Record<number, string> = { 1: 'operationsError', 2: 'protocolError', 12: 'unavailableCriticalExtension', 51: 'busy', 52: 'unavailable', 53: 'unwillingToPerform', 80: 'other' };
const START_TLS_OID = '1.3.6.1.4.1.1466.20037';

/** One BER element (LDAP messages always use definite lengths). */
async function berElement(r: Reader): Promise<Buffer> {
  const head = await r.bytes(2);
  let len = head[1]!;
  let lenBytes: Buffer = Buffer.alloc(0);
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw refused('Not an LDAP server (invalid BER length)');
    lenBytes = await r.bytes(n);
    len = lenBytes.reduce((a, b) => a * 256 + b, 0);
  }
  if (len > MAX_TOTAL) throw refused('Not an LDAP server (oversized response)');
  return Buffer.concat([head, lenBytes, await r.bytes(len)]);
}

async function ldap(r: Reader) {
  const name = Buffer.from(START_TLS_OID, 'latin1');
  // LDAPMessage { messageID 1, ExtendedRequest [APPLICATION 23] { requestName [0] START_TLS_OID } }
  const request = Buffer.concat([Buffer.from([0x30, 0x05 + 2 + name.length, 0x02, 0x01, 0x01, 0x77, 2 + name.length, 0x80, name.length]), name]);
  r.write(request);
  const msg = await berElement(r);
  let code: number;
  let diagnostic = '';
  try {
    const top = readTlv(msg, 0);
    if (top.tag !== 0x30) throw new Error('not a SEQUENCE');
    const op = children(msg, top)[1];
    if (!op) throw new Error('no protocolOp');
    // ExtendedResponse is [APPLICATION 24]; a Notice of Disconnection is one too (messageID 0).
    if (op.tag !== 0x78) throw refused(`The LDAP server answered StartTLS with an unexpected message (tag 0x${op.tag.toString(16)})`);
    const [result, , diag] = children(msg, op);
    if (!result || result.tag !== 0x0a) throw new Error('no resultCode');
    code = msg.subarray(result.start, result.end).reduce((a, b) => a * 256 + b, 0);
    if (diag?.tag === 0x04) diagnostic = msg.toString('utf8', diag.start, diag.end);
  } catch (err) {
    if ((err as { code?: string }).code === 'ESTARTTLS') throw err;
    throw refused('Not an LDAP server: the StartTLS response could not be parsed');
  }
  if (code !== 0) {
    const what = LDAP_RESULTS[code] ? `${LDAP_RESULTS[code]} (${code})` : `result ${code}`;
    throw refused(`The LDAP server refused StartTLS: ${what}${diagnostic ? `, ${clip(diagnostic)}` : ''}`);
  }
}

async function postgres(r: Reader) {
  const request = Buffer.alloc(8);
  request.writeInt32BE(8, 0);
  request.writeInt32BE(80_877_103, 4);
  r.write(request);
  const [answer] = await r.bytes(1);
  if (answer === 0x53) return; // 'S'
  if (answer === 0x4e) throw refused('The PostgreSQL server does not accept SSL connections (ssl = off)'); // 'N'
  throw refused('Not a PostgreSQL server: it did not answer the SSL request');
}

const MYSQL_CLIENT_SSL = 0x0800;
// LONG_PASSWORD | PROTOCOL_41 | SSL | SECURE_CONNECTION | PLUGIN_AUTH
const MYSQL_CAPABILITIES = 0x0001 | 0x0200 | MYSQL_CLIENT_SSL | 0x8000 | 0x80000;

async function mysql(r: Reader) {
  const header = await r.bytes(4);
  const length = header[0]! | (header[1]! << 8) | (header[2]! << 16);
  if (length > MAX_TOTAL) throw refused('Not a MySQL server (oversized greeting)');
  const sequence = header[3]!;
  const body = await r.bytes(length);
  if (body[0] === 0xff) {
    let message = body.toString('utf8', 3);
    if (message.startsWith('#')) message = message.slice(6);
    throw refused(`The MySQL server refused the connection: ${clip(message)}`);
  }
  if (body[0] !== 10) throw refused('Not a MySQL server (unsupported handshake protocol)');
  const versionEnd = body.indexOf(0, 1);
  // version NUL, connection id (4), auth-plugin-data part 1 (8), filler (1), capability flags (2)
  const capsAt = versionEnd + 1 + 4 + 8 + 1;
  if (versionEnd < 0 || body.length < capsAt + 2) throw refused('Not a MySQL server (truncated handshake)');
  if (!(body.readUInt16LE(capsAt) & MYSQL_CLIENT_SSL)) throw refused(`The MySQL server (${clip(body.toString('latin1', 1, versionEnd))}) does not support SSL`);
  // SSLRequest: capabilities (4), max packet size (4), character set (1), 23 reserved bytes.
  const packet = Buffer.alloc(4 + 32);
  packet.writeUIntLE(32, 0, 3);
  packet[3] = (sequence + 1) & 0xff;
  packet.writeUInt32LE(MYSQL_CAPABILITIES, 4);
  packet.writeUInt32LE(16 * 1024 * 1024, 8);
  packet[12] = 45; // utf8mb4_general_ci
  r.write(packet);
}

const xmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/'/g, '&apos;').replace(/</g, '&lt;');

async function xmpp(r: Reader, domain: string, port: number) {
  const ns = port === 5269 ? 'jabber:server' : 'jabber:client';
  r.write(`<?xml version='1.0'?><stream:stream to='${xmlAttr(domain)}' xmlns='${ns}' xmlns:stream='http://etherx.jabber.org/streams' version='1.0'>`);
  // XML is ASCII up to here, so latin1 keeps string offsets equal to byte offsets.
  const features = await r.take((buf) => {
    const s = buf.toString('latin1');
    const error = /<stream:error>\s*<([a-z-]+)/.exec(s);
    if (error) throw refused(`The XMPP server refused the stream: ${error[1]}`);
    const empty = /<stream:features\s*\/>/.exec(s);
    if (empty) return { value: '', used: empty.index + empty[0].length };
    const end = s.indexOf('</stream:features>');
    if (end < 0) return null;
    return { value: s.slice(0, end), used: end + '</stream:features>'.length };
  });
  if (!/<starttls[\s/>]/.test(features)) throw refused(`The XMPP server for ${domain} does not offer STARTTLS`);
  r.write(`<starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>`);
  await r.take((buf) => {
    const s = buf.toString('latin1');
    const proceed = /<proceed\b[^>]*\/>|<proceed\b[^>]*>\s*<\/proceed>/.exec(s);
    if (proceed) return { value: true, used: proceed.index + proceed[0].length };
    if (/<failure\b/.test(s)) throw refused('The XMPP server refused STARTTLS');
    return null;
  });
}

/**
 * Connects and negotiates the upgrade. Resolves with the connected socket, ready for
 * `tls.connect({ socket })`. Rejects with the socket error (ECONNREFUSED, ETIMEOUT…) or an
 * ESTARTTLS error explaining what the server said.
 */
export async function openStartTls(target: StartTlsTarget, timeoutMs: number): Promise<net.Socket> {
  const socket = net.connect({ host: target.connectHost, port: target.port });
  socket.setNoDelay(true);
  const timer = setTimeout(() => socket.destroy(Object.assign(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`), { code: 'ETIMEOUT' })), timeoutMs);
  const reader = new Reader(socket);
  try {
    switch (target.kind) {
      case 'smtp':
        await smtp(reader);
        break;
      case 'imap':
        await imap(reader);
        break;
      case 'pop3':
        await pop3(reader);
        break;
      case 'ftp':
        await ftp(reader);
        break;
      case 'ldap':
        await ldap(reader);
        break;
      case 'xmpp':
        await xmpp(reader, target.domain, target.port);
        break;
      case 'postgres':
        await postgres(reader);
        break;
      case 'mysql':
        await mysql(reader);
        break;
    }
    if (reader.pending > 0) throw refused(`The ${PROTOCOL[target.kind]} server sent data before the TLS handshake`);
  } catch (err) {
    clearTimeout(timer);
    reader.detach();
    socket.destroy();
    throw err;
  }
  clearTimeout(timer);
  reader.detach();
  return socket;
}
