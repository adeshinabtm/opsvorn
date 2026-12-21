// Helpers for the shippers tests: a self-signed certificate built with node:crypto (DER by hand),
// socket senders for the syslog/Graphite listeners and fixture loading.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));
const utcTime = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const ECDSA_SHA256 = '2a8648ce3d040302';
const COMMON_NAME = '550403';
const SUBJECT_ALT_NAME = '551d11';

/** A self-signed P-256 certificate for `localhost` / 127.0.0.1, valid for a day either side of now. */
export function selfSignedCert(): { cert: string; key: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = seq(der(0x31, seq(oid(COMMON_NAME), der(0x0c, Buffer.from('localhost')))));
  const now = Date.now();
  const san = seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, crypto.randomBytes(8).fill(0x7f, 0, 1)),
    seq(oid(ECDSA_SHA256)),
    name,
    seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(seq(oid(SUBJECT_ALT_NAME), der(0x04, san)))),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, seq(oid(ECDSA_SHA256)), der(0x03, Buffer.from([0]), signature));
  const b64 = certDer.toString('base64').replace(/.{64}/g, '$&\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64.trimEnd()}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

/** Sends each message as one datagram. */
export async function udpSend(port: number, messages: Array<string | Buffer>): Promise<void> {
  const client = dgram.createSocket('udp4');
  try {
    for (const m of messages) {
      await new Promise<void>((resolve, reject) => client.send(m, port, '127.0.0.1', (err) => (err ? reject(err) : resolve())));
    }
  } finally {
    client.close();
  }
}

function finish(socket: net.Socket, chunks: Array<string | Buffer>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.once('close', () => resolve());
    void (async () => {
      for (const c of chunks) {
        if (!socket.write(c)) await new Promise((r) => socket.once('drain', r));
        await new Promise((r) => setImmediate(r));
      }
      socket.end();
    })();
  });
}

/** Writes the chunks over one TCP connection (one write per chunk), then closes it. */
export async function tcpSend(port: number, chunks: Array<string | Buffer>): Promise<void> {
  const socket = net.connect({ port, host: '127.0.0.1' });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  await finish(socket, chunks);
}

/** The same over TLS, trusting only `ca`. */
export async function tlsSend(port: number, ca: string, chunks: Array<string | Buffer>): Promise<void> {
  const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: [ca] });
  await new Promise<void>((resolve, reject) => {
    socket.once('secureConnect', resolve);
    socket.once('error', reject);
  });
  await finish(socket, chunks);
}

export function fixture(name: string): Buffer {
  return fs.readFileSync(fileURLToPath(new URL(`./fixtures/shippers/${name}`, import.meta.url)));
}

export function fixtureText(name: string): string {
  return fixture(name).toString('utf8');
}

/** A request recorded from a real client by the capture scripts (credentials replaced by `<key>`). */
export interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** The raw body when it was compressed (`body` is then the decoded text). */
  bodyBase64?: string;
}

/** The recorded requests of a fixture, with `<key>` replaced by `key`, ready to replay. */
export function captured(name: string, key: string): Array<CapturedRequest & { payload: string | Buffer }> {
  return (JSON.parse(fixtureText(name)) as CapturedRequest[]).map((r) => ({
    ...r,
    headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, v.replace('<key>', key)])),
    payload: r.bodyBase64 ? Buffer.from(r.bodyBase64, 'base64') : r.body,
  }));
}
