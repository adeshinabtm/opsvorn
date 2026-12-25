// The demo shop's public edge: a name server and an HTTPS endpoint on 127.0.0.1, so the DNS and TLS
// monitors have something real to check without the internet.
import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { mintCa, mintCert } from '../src/telemetry/certs/mint';

const DAY = 86_400_000;
const ADDRESS = [192, 0, 2, 10];

export interface DemoEdge {
  hostname: string;
  address: string;
  /** `ip:port` of the name server that knows `hostname`. */
  resolver: string;
  tlsPort: number;
  /** The certificate authority that signed the endpoint's certificate. */
  ca: string;
}

/** Answers A queries for `hostname`; every other name does not exist and other types have no records. */
function answer(query: Buffer, hostname: string): Buffer | null {
  if (query.length < 17) return null;
  const labels: string[] = [];
  let at = 12;
  while (at < query.length && query[at]) {
    const size = query[at]!;
    labels.push(query.toString('latin1', at + 1, at + 1 + size));
    at += size + 1;
  }
  const end = at + 5;
  if (end > query.length) return null;
  const known = labels.join('.').toLowerCase() === hostname;
  const found = known && query.readUInt16BE(at + 1) === 1;
  const head = Buffer.alloc(12);
  query.copy(head, 0, 0, 2);
  head.writeUInt16BE(known ? 0x8580 : 0x8583, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(found ? 1 : 0, 6);
  const record = found ? [Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 1, 0x2c, 0, 4, ...ADDRESS])] : [];
  return Buffer.concat([head, query.subarray(12, end), ...record]);
}

export async function startEdge(hostname = 'www.acme-shop.test'): Promise<DemoEdge> {
  const names = dgram.createSocket('udp4');
  names.on('message', (query, from) => {
    const reply = answer(query, hostname);
    if (reply) names.send(reply, from.port, from.address);
  });
  await new Promise<void>((resolve, reject) => {
    names.once('error', reject);
    names.bind(0, '127.0.0.1', resolve);
  });

  const now = Date.now();
  const ca = mintCa('Acme Shop CA', 'Acme');
  const leaf = mintCert(ca, { cn: hostname, sans: [hostname], notBefore: now - 16 * DAY, notAfter: now + 74.5 * DAY });
  const site = tls.createServer({ key: leaf.key, cert: leaf.cert + ca.cert }, (socket) => {
    socket.on('error', () => undefined);
    socket.setTimeout(10_000, () => socket.destroy());
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 3\r\nConnection: close\r\n\r\nok\n'));
  });
  site.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve, reject) => {
    site.once('error', reject);
    site.listen(0, '127.0.0.1', resolve);
  });

  return {
    hostname,
    address: ADDRESS.join('.'),
    resolver: `127.0.0.1:${names.address().port}`,
    tlsPort: (site.address() as AddressInfo).port,
    ca: ca.cert,
  };
}
