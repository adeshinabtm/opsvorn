// SSH: identification exchange and a key exchange up to the server's host key. The server's signature
// over the exchange hash is verified, so a pinned fingerprint proves the server holds the private key.
// No login is attempted and the connection is closed before any encryption starts.
import { createECDH, createHash, createPublicKey, diffieHellman, generateKeyPairSync, getDiffieHellman, randomBytes, verify, type KeyObject } from 'node:crypto';
import type { CheckOutcome } from '../../shared/types';
import { cleanHost, fail, num, printable, runProtocol, str, type Conn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;

export const SSH_CLIENT_VERSION = 'SSH-2.0-Opsvorn_1.0';

const KEX: Record<string, { kind: 'x25519' | 'ecdh' | 'dh'; hash: string; group?: string }> = {
  'curve25519-sha256': { kind: 'x25519', hash: 'sha256' },
  'curve25519-sha256@libssh.org': { kind: 'x25519', hash: 'sha256' },
  'ecdh-sha2-nistp256': { kind: 'ecdh', hash: 'sha256', group: 'prime256v1' },
  'ecdh-sha2-nistp384': { kind: 'ecdh', hash: 'sha384', group: 'secp384r1' },
  'ecdh-sha2-nistp521': { kind: 'ecdh', hash: 'sha512', group: 'secp521r1' },
  'diffie-hellman-group14-sha256': { kind: 'dh', hash: 'sha256', group: 'modp14' },
  'diffie-hellman-group16-sha512': { kind: 'dh', hash: 'sha512', group: 'modp16' },
  'diffie-hellman-group18-sha512': { kind: 'dh', hash: 'sha512', group: 'modp18' },
  'diffie-hellman-group14-sha1': { kind: 'dh', hash: 'sha1', group: 'modp14' },
};
export const HOST_KEY_ALGS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];
const CIPHERS = ['chacha20-poly1305@openssh.com', 'aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'aes128-gcm@openssh.com', 'aes256-gcm@openssh.com', 'aes128-cbc', 'aes256-cbc'];
const MACS = ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512-etm@openssh.com', 'umac-128-etm@openssh.com', 'hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'];
const COMPRESSION = ['none', 'zlib@openssh.com', 'zlib'];
const WEAK = /^(diffie-hellman-group1-sha1|diffie-hellman-group-exchange-sha1|ssh-dss|arcfour.*|3des-cbc|blowfish-cbc|cast128-cbc|des-cbc.*|hmac-md5.*|hmac-sha1-96.*|umac-64@openssh\.com)$/;

// ---- wire helpers (exported for the tests' fake server)

export function sshString(b: Buffer | string): Buffer {
  const v = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(v.length);
  return Buffer.concat([len, v]);
}

/** Two's complement mpint of an unsigned big-endian magnitude. */
export function mpint(magnitude: Buffer): Buffer {
  let i = 0;
  while (i < magnitude.length && magnitude[i] === 0) i++;
  const v = magnitude.subarray(i);
  return sshString(v.length && v[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
}

export function sshPacket(payload: Buffer): Buffer {
  let pad = 8 - ((payload.length + 5) % 8);
  if (pad < 4) pad += 8;
  const out = Buffer.alloc(5 + payload.length + pad);
  out.writeUInt32BE(1 + payload.length + pad, 0);
  out[4] = pad;
  payload.copy(out, 5);
  randomBytes(pad).copy(out, 5 + payload.length);
  return out;
}

export function sshPacketSize(b: Buffer): number {
  if (b.length < 4) return 0;
  const n = b.readUInt32BE(0);
  if (n < 5 || n > 256 * 1024) fail('Invalid SSH packet length (not an SSH server, or encrypted data)');
  return 4 + n;
}

export function sshPayload(packet: Buffer): Buffer {
  const pad = packet[4]!;
  return packet.subarray(5, packet.length - pad);
}

export class SshReader {
  off = 0;
  constructor(readonly b: Buffer) {}
  byte(): number {
    if (this.off >= this.b.length) fail('Truncated SSH message');
    return this.b[this.off++]!;
  }
  uint32(): number {
    if (this.off + 4 > this.b.length) fail('Truncated SSH message');
    const v = this.b.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }
  string(): Buffer {
    const n = this.uint32();
    if (this.off + n > this.b.length) fail('Truncated SSH message');
    const v = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  names(): string[] {
    return this.string().toString('latin1').split(',').filter(Boolean);
  }
  bool(): boolean {
    return this.byte() !== 0;
  }
}

export function kexInitPayload(kex: string[], hostKeys: string[]): Buffer {
  return Buffer.concat([
    Buffer.from([20]),
    randomBytes(16),
    ...[kex, hostKeys, CIPHERS, CIPHERS, MACS, MACS, COMPRESSION, COMPRESSION, [], []].map((l) => sshString(l.join(','))),
    Buffer.from([0, 0, 0, 0, 0]),
  ]);
}

export function parseKexInit(payload: Buffer) {
  const r = new SshReader(payload);
  if (r.byte() !== 20) fail('Expected KEXINIT');
  r.off += 16;
  const kex = r.names();
  const hostKeys = r.names();
  const ciphers = r.names();
  r.names();
  const macs = r.names();
  r.names();
  const compression = r.names();
  r.names();
  r.names();
  r.names();
  const firstKexFollows = r.bool();
  return { kex, hostKeys, ciphers, macs, compression, firstKexFollows };
}

const stripZeros = (b: Buffer) => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
};
const leftPad = (b: Buffer, size: number) => (b.length >= size ? b.subarray(b.length - size) : Buffer.concat([Buffer.alloc(size - b.length), b]));
const CURVES: Record<string, { crv: string; size: number; hash: string }> = {
  nistp256: { crv: 'P-256', size: 32, hash: 'sha256' },
  nistp384: { crv: 'P-384', size: 48, hash: 'sha384' },
  nistp521: { crv: 'P-521', size: 66, hash: 'sha512' },
};

export interface HostKey {
  type: string;
  key: KeyObject;
  bits: number;
  curve?: string;
}

export function parseHostKey(blob: Buffer): HostKey {
  const r = new SshReader(blob);
  const type = r.string().toString('latin1');
  if (type === 'ssh-ed25519') {
    const pk = r.string();
    return { type, bits: 256, key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pk.toString('base64url') }, format: 'jwk' }) };
  }
  if (type.startsWith('ecdsa-sha2-')) {
    const curve = r.string().toString('latin1');
    const q = r.string();
    const c = CURVES[curve];
    if (!c || q[0] !== 4 || q.length !== 1 + 2 * c.size) fail(`Unsupported ECDSA host key (${curve})`);
    const key = createPublicKey({ key: { kty: 'EC', crv: c.crv, x: q.subarray(1, 1 + c.size).toString('base64url'), y: q.subarray(1 + c.size).toString('base64url') }, format: 'jwk' });
    return { type, bits: Number(c.crv.slice(2)), key, curve };
  }
  if (type === 'ssh-rsa') {
    const e = stripZeros(r.string());
    const n = stripZeros(r.string());
    const bits = n.length * 8 - Math.clz32(n[0]!) + 24;
    return { type, bits, key: createPublicKey({ key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') }, format: 'jwk' }) };
  }
  fail(`Unsupported host key type ${type}`);
}

export function verifyHostSignature(hk: HostKey, alg: string, H: Buffer, signature: Buffer): boolean {
  const r = new SshReader(signature);
  const sigType = r.string().toString('latin1');
  const sig = r.string();
  if (sigType !== alg) fail(`Signature type ${sigType} does not match the negotiated ${alg}`);
  if (hk.type === 'ssh-ed25519') return verify(null, H, hk.key, sig);
  if (hk.curve) {
    const c = CURVES[hk.curve]!;
    const sr = new SshReader(sig);
    const rs = Buffer.concat([leftPad(stripZeros(sr.string()), c.size), leftPad(stripZeros(sr.string()), c.size)]);
    return verify(c.hash, H, { key: hk.key, dsaEncoding: 'ieee-p1363' }, rs);
  }
  return verify(alg === 'rsa-sha2-512' ? 'sha512' : alg === 'rsa-sha2-256' ? 'sha256' : 'sha1', H, hk.key, sig);
}

export function sshFingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

const keyFamily = (alg: string) => (alg.startsWith('rsa-sha2-') || alg === 'ssh-rsa' ? 'rsa' : alg);

// ---- the exchange

interface Exchange {
  serverVersion: string;
  preamble: string[];
  kex: string;
  hostKeyAlg: string;
  hostKey: HostKey;
  fingerprint: string;
  server: ReturnType<typeof parseKexInit>;
}

async function nextMessage(conn: Conn, p: Probe): Promise<Buffer> {
  for (;;) {
    const payload = sshPayload(await conn.frame(sshPacketSize));
    const type = payload[0];
    if (type === 2 || type === 4) continue;
    if (type === 1) {
      const r = new SshReader(payload.subarray(1));
      const code = r.uint32();
      const text = r.string().toString('utf8');
      p.received(`DISCONNECT ${code} ${text}`);
      fail(`Server disconnected: ${text || `reason ${code}`}`);
    }
    return payload;
  }
}

async function exchange(p: Probe, host: string, port: number, hostKeyPrefs: string[]): Promise<Exchange> {
  const conn = await p.connect({ host, port });
  conn.write(`${SSH_CLIENT_VERSION}\r\n`);
  p.sent(SSH_CLIENT_VERSION);
  const preamble: string[] = [];
  let serverVersion = '';
  for (let i = 0; i < 50; i++) {
    const line = await conn.line(1024);
    if (line.startsWith('SSH-')) {
      serverVersion = line;
      break;
    }
    preamble.push(line);
  }
  p.received(serverVersion || '(no identification line)');
  if (!serverVersion) fail('No SSH identification string from the server');
  if (!/^SSH-(2\.0|1\.99)-/.test(serverVersion)) fail(`Unsupported SSH protocol version: ${printable(serverVersion)}`);

  const kexNames = Object.keys(KEX);
  const clientInit = kexInitPayload(kexNames, hostKeyPrefs);
  conn.write(sshPacket(clientInit));
  p.sent('KEXINIT');
  const serverInit = await nextMessage(conn, p);
  if (serverInit[0] !== 20) fail(`Expected KEXINIT, got message ${serverInit[0]}`);
  const server = parseKexInit(serverInit);
  p.received(`KEXINIT (${server.kex.length} kex, ${server.hostKeys.length} host key algorithms)`);
  const kex = kexNames.find((k) => server.kex.includes(k));
  const hostKeyAlg = hostKeyPrefs.find((k) => server.hostKeys.includes(k));
  if (!kex) fail(`No supported key exchange (server offers ${server.kex.join(', ')})`);
  if (!hostKeyAlg) fail(`No supported host key algorithm (server offers ${server.hostKeys.join(', ')})`);
  if (server.firstKexFollows && (server.kex[0] !== kex || server.hostKeys[0] !== hostKeyAlg)) await nextMessage(conn, p);

  const k = KEX[kex]!;
  let clientPub: Buffer;
  let secret: (serverPub: Buffer) => Buffer;
  if (k.kind === 'x25519') {
    const pair = generateKeyPairSync('x25519');
    clientPub = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url');
    secret = (q) => diffieHellman({ privateKey: pair.privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: q.toString('base64url') }, format: 'jwk' }) });
  } else if (k.kind === 'ecdh') {
    const ecdh = createECDH(k.group!);
    clientPub = ecdh.generateKeys();
    secret = (q) => ecdh.computeSecret(q);
  } else {
    const dh = getDiffieHellman(k.group!);
    clientPub = dh.generateKeys();
    secret = (f) => dh.computeSecret(stripZeros(f));
  }
  const clientPubWire = k.kind === 'dh' ? mpint(clientPub) : sshString(clientPub);
  conn.write(sshPacket(Buffer.concat([Buffer.from([30]), clientPubWire])));
  p.sent(`${k.kind === 'dh' ? 'KEXDH_INIT' : 'KEX_ECDH_INIT'} (${kex})`);
  const reply = await nextMessage(conn, p);
  if (reply[0] !== 31) fail(`Expected the key exchange reply, got message ${reply[0]}`);
  const r = new SshReader(reply.subarray(1));
  const hostKeyBlob = r.string();
  const serverPub = r.string();
  const signature = r.string();
  p.received(`${k.kind === 'dh' ? 'KEXDH_REPLY' : 'KEX_ECDH_REPLY'} (host key, signature)`);
  let shared: Buffer;
  try {
    shared = secret(serverPub);
  } catch {
    fail('Invalid server key exchange value');
  }
  const H = createHash(k.hash)
    .update(
      Buffer.concat([
        sshString(SSH_CLIENT_VERSION),
        sshString(serverVersion),
        sshString(clientInit),
        sshString(serverInit),
        sshString(hostKeyBlob),
        clientPubWire,
        sshString(serverPub),
        mpint(shared),
      ]),
    )
    .digest();
  const hostKey = parseHostKey(hostKeyBlob);
  if (keyFamily(hostKeyAlg) !== keyFamily(hostKey.type)) fail(`Host key type ${hostKey.type} does not match ${hostKeyAlg}`);
  if (!verifyHostSignature(hostKey, hostKeyAlg, H, signature)) fail('Host key signature verification failed — possible man-in-the-middle');
  const disconnect = Buffer.concat([Buffer.from([1, 0, 0, 0, 11]), sshString('opsvorn check complete'), sshString('')]);
  try {
    conn.write(sshPacket(disconnect));
  } catch {
    // closed already
  }
  conn.close();
  return { serverVersion, preamble, kex, hostKeyAlg, hostKey, fingerprint: sshFingerprint(hostKeyBlob), server };
}

export function sshCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('ssh', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const port = num(c.port) ?? 22;
    const want = str(c.fingerprint).trim().replace(/=+$/, '');
    let x = await exchange(p, host, port, HOST_KEY_ALGS);
    const offered = [x.fingerprint];
    if (want && x.fingerprint !== want) {
      // The server may hold several host keys; ask for each other key type it offers.
      const tried = new Set([keyFamily(x.hostKeyAlg)]);
      for (const alg of HOST_KEY_ALGS) {
        if (!x.server.hostKeys.includes(alg) || tried.has(keyFamily(alg))) continue;
        tried.add(keyFamily(alg));
        p.note(`· fingerprint differs, retrying with ${alg}`);
        const next = await exchange(p, host, port, [alg]);
        offered.push(next.fingerprint);
        if (next.fingerprint === want) {
          x = next;
          break;
        }
      }
    }
    const software = x.serverVersion.replace(/^SSH-[\d.]+-/, '');
    p.fact('Server', software, 'software');
    p.result.banner = x.serverVersion;
    if (x.preamble.length) p.fact('Pre-banner text', x.preamble.join(' / '));
    p.fact('Host key', `${x.hostKey.type === 'ssh-rsa' ? 'RSA' : x.hostKey.type} · ${x.hostKey.bits} bits`, undefined);
    p.result.hostKeyType = x.hostKey.type;
    p.fact('Fingerprint', x.fingerprint, 'fingerprint');
    p.fact('Key exchange', x.kex, 'kex');
    p.fact('Signature', `${x.hostKeyAlg} verified`);
    const weak = [...new Set([...x.server.kex, ...x.server.hostKeys, ...x.server.ciphers, ...x.server.macs].filter((a) => WEAK.test(a)))];
    if (weak.length) p.fact('Weak algorithms offered', weak.join(', '));
    p.result.weakAlgorithms = weak;
    const expectBanner = str(c.expectBanner);
    if (expectBanner && !x.serverVersion.includes(expectBanner) && !x.preamble.some((l) => l.includes(expectBanner))) fail(`Banner "${x.serverVersion}" does not contain "${expectBanner}"`);
    if (want && x.fingerprint !== want) fail(`Host key mismatch: expected ${want}, server presented ${offered.join(' / ')}`);
    return `${software} · ${x.hostKey.type}${want ? ' (pinned key matches)' : ''}`;
  });
}
