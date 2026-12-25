// Ports for senders on this machine or its network that do not speak HTTPS, and Prometheus endpoints
// that only this machine can reach. StatsD is aggregated here, because its sets and relative gauges
// need all values in one place. The workspace reads everything else as it was received.
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer as createWebServer, type RequestListener } from 'node:http';
import { createServer, isIPv6, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { parseStatsd, StatsdAggregator, type StatsdEvent } from '../telemetry/intake/statsd';
import { LineFramer, SyslogFramer } from '../telemetry/shippers/framing';
import type { MetricSample } from '../telemetry/types';
import type { GrpcServer } from '../telemetry/wire/grpc';
import { Outbox } from './outbox';

const WINDOW = 10_000;
const MAX_MESSAGE = 64 * 1024;
const MAX_SCRAPE = 8 * 1024 * 1024;
const RECEIVE_BUFFER = 4 * 1024 * 1024;

export interface ListenerOptions {
  host: string;
  tags: Record<string, string>;
  /** Null turns a protocol off. */
  ports: Record<'grpc' | 'tracing' | 'statsd' | 'syslog' | 'graphite' | 'netflow' | 'traps', number | null>;
  addresses: string[];
  graphiteTemplates: string[];
  prometheus: Array<{ name: string; url: string }>;
  /** Makes a server for each address. */
  otlp: () => GrpcServer;
  tracer: RequestListener;
  post: (data: Buffer<ArrayBuffer>) => Promise<void>;
  repeat: (what: string, everyMs: number, job: () => Promise<void>) => void;
  message: (err: unknown) => string;
  /** Told about received data that could not be used. */
  skipped: (count: number, errors: string[]) => void;
  /** Told about an address this machine does not have. */
  absent: (address: string) => void;
}

type Receive = (data: Buffer, from: string) => void;
/** Opens a port on an address. `lost` asks to open it again. */
type Open = (port: number, address: string, lost: () => void) => Promise<void>;

interface Input {
  label: string;
  setting: string;
  port: number | null;
  open: Open[];
}

/** Exporters are known by their address, so one on this machine gets the address other machines see. */
function ownAddress() {
  return Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
}
const isLoopback = (address: string) => address === '::1' || address.startsWith('127.');

export function startListeners({ host, tags, ports, addresses, graphiteTemplates, prometheus, otlp, tracer, post, repeat, message, skipped, absent }: ListenerOptions) {
  const sender = { host, tags };
  const statsd = new StatsdAggregator({ flushMs: WINDOW, maxSeries: 20_000 });
  let window = { invalid: 0, errors: [] as string[], bytes: 0 };
  const metrics = new Outbox<MetricSample>('StatsD metrics', (samples) => {
    const about = window;
    window = { invalid: 0, errors: [], bytes: 0 };
    return { protocol: 'statsd', ...sender, samples, ...about };
  });
  const events = new Outbox<StatsdEvent>('StatsD events', (items) => ({ protocol: 'statsd', ...sender, events: items }));
  const texts = (protocol: 'syslog' | 'graphite', more = {}) => {
    const box = new Outbox<{ from: string; at: number; text: string }>(`${protocol} messages`, (items) => ({ protocol, ...sender, items, ...more }));
    const receive = (data: Buffer, from: string) => box.add({ from, at: Date.now(), text: data.toString('utf8') }, data.length);
    return { box, receive };
  };
  const syslog = texts('syslog');
  const graphite = texts('graphite', { templates: graphiteTemplates });
  const network = new Outbox<{ from: string; at: number; data: string }>('network messages', (items) => ({ protocol: 'network', ...sender, items }));
  const exported = (data: Buffer, from: string) => network.add({ from: isLoopback(from) ? ownAddress() ?? from : from, at: Date.now(), data: data.toString('base64') }, data.length * 1.4);
  const scrapes = new Outbox<object>('Prometheus readings', (items) => ({ protocol: 'prometheus', ...sender, scrapes: items }), 50, 64 * 1024 * 1024);
  const boxes = [metrics, events, syslog.box, graphite.box, network, scrapes];

  const closers = new Set<() => void>();
  let closed = false;

  const datagrams = (receive: Receive): Open => async (port, address, lost) => {
    const socket = createSocket(isIPv6(address) ? { type: 'udp6', ipv6Only: true } : { type: 'udp4' });
    const close = () => {
      closers.delete(close);
      socket.close();
    };
    socket.bind(port, address);
    try {
      await once(socket, 'listening');
    } catch (err) {
      socket.close();
      throw err;
    }
    closers.add(close);
    socket.on('message', (data, from) => receive(data, from.address));
    socket.on('error', () => {
      if (closers.has(close)) close();
      lost();
    });
    try {
      socket.setRecvBufferSize(RECEIVE_BUFFER);
    } catch {
      // The limit of the system applies.
    }
  };

  const streams = (framer: () => SyslogFramer | LineFramer, receive: Receive): Open => async (port, address) => {
    const connections = new Set<Socket>();
    const server = createServer((socket) => {
      const frames = framer();
      const from = socket.remoteAddress ?? address;
      const each = (frame: Buffer) => receive(frame, from);
      connections.add(socket);
      socket.setTimeout(600_000, () => socket.destroy());
      socket.on('data', (chunk) => frames.push(chunk, each));
      socket.on('error', () => undefined);
      socket.on('close', () => {
        connections.delete(socket);
        frames.end(each);
      });
    });
    server.maxConnections = 1000;
    server.listen({ port, host: address, ipv6Only: true });
    await once(server, 'listening');
    closers.add(() => {
      server.close();
      for (const socket of connections) socket.destroy();
    });
  };

  const inputs: Input[] = [
    {
      label: 'OpenTelemetry over gRPC', setting: 'OPSVORN_GRPC_PORT', port: ports.grpc,
      open: [async (port, address) => {
        const server = otlp();
        await server.listen(address, port);
        closers.add(() => void server.close());
      }],
    },
    {
      label: 'traces of Datadog libraries', setting: 'OPSVORN_TRACING_PORT', port: ports.tracing,
      open: [async (port, address) => {
        const server = createWebServer(tracer);
        server.listen({ port, host: address, ipv6Only: true });
        await once(server, 'listening');
        closers.add(() => server.close());
      }],
    },
    { label: 'StatsD', setting: 'OPSVORN_STATSD_PORT', port: ports.statsd, open: [datagrams((data) => statsd.add(parseStatsd(data.toString('utf8')), data.length))] },
    { label: 'syslog', setting: 'OPSVORN_SYSLOG_PORT', port: ports.syslog, open: [datagrams(syslog.receive), streams(() => new SyslogFramer(MAX_MESSAGE), syslog.receive)] },
    { label: 'Graphite', setting: 'OPSVORN_GRAPHITE_PORT', port: ports.graphite, open: [datagrams(graphite.receive), streams(() => new LineFramer(MAX_MESSAGE), graphite.receive)] },
    { label: 'network flows', setting: 'OPSVORN_NETFLOW_PORT', port: ports.netflow, open: [datagrams(exported)] },
    { label: 'SNMP traps', setting: 'OPSVORN_TRAPS_PORT', port: ports.traps, open: [datagrams(exported)] },
  ];

  const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? ((err as Error).cause as NodeJS.ErrnoException | undefined)?.code;

  function explain(err: unknown, { port, setting }: Input, address: string) {
    const code = codeOf(err);
    if (code === 'EADDRINUSE') return new Error(`another program uses port ${port} of ${address}. Set ${setting} to a free port, or to 0 to turn this off.`);
    if (code === 'EACCES') return new Error(`port ${port} is reserved for the system. Choose a port above 1023, or let the Linux installer set ${setting}=${port}: it also gives the agent this right.`);
    return err;
  }

  for (const input of inputs) {
    const { port } = input;
    if (!port) continue;
    const open = new Set<string>();
    let announced = false;
    repeat(`Receiving ${input.label}`, 15_000, async () => {
      const problems: unknown[] = [];
      for (const address of addresses) {
        for (const [kind, openPort] of input.open.entries()) {
          const id = `${kind} ${address}`;
          if (open.has(id) || closed) continue;
          try {
            await openPort(port, address, () => open.delete(id));
          } catch (err) {
            if (codeOf(err) === 'EADDRNOTAVAIL' && address !== '::1') {
              absent(address);
              continue;
            }
            // Not every machine has IPv6.
            if (address !== '::1' || codeOf(err) === 'EADDRINUSE') {
              problems.push(explain(err, input, address));
              continue;
            }
          }
          open.add(id);
        }
      }
      if (problems.length) throw problems[0];
      if (!announced) console.log(`Receiving ${input.label} on port ${port}.`);
      announced = true;
    });
  }

  function endWindow() {
    const result = statsd.flush();
    window.invalid += result.invalid;
    window.bytes += result.bytes;
    window.errors = [...new Set([...window.errors, ...result.errors])].slice(0, 5);
    for (const sample of result.records) metrics.add(sample, 200);
    for (const event of result.events) events.add(event, 200 + event.text.length);
    if (result.invalid) skipped(result.invalid, result.errors);
    if (result.dropped) console.warn(`${result.dropped} StatsD values were skipped: there are more than 20,000 different combinations of name and tags.`);
  }
  let timer: NodeJS.Timeout | undefined;
  function schedule() {
    // Windows begin at the same moments on every machine.
    timer = setTimeout(() => {
      endWindow();
      schedule();
    }, WINDOW - (Date.now() % WINDOW) + 20);
    timer.unref();
  }
  if (ports.statsd) schedule();

  for (const { name, url } of prometheus) {
    const target = new URL(url);
    const { username, password } = target;
    target.username = target.password = '';
    const headers = {
      accept: 'text/plain;version=0.0.4;q=0.9,application/openmetrics-text;version=1.0.0;q=0.8,*/*;q=0.1',
      ...(username && { authorization: `Basic ${Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`).toString('base64')}` }),
    };
    repeat(`Reading ${target.href}`, 30_000, async () => {
      const at = Date.now();
      let text: string | null = null;
      let contentType: string | null = null;
      let problem: unknown;
      try {
        const res = await fetch(target, { headers, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        contentType = res.headers.get('content-type');
        text = await limitedText(res);
      } catch (err) {
        problem = err;
      }
      // A failed reading is sent too: the metric "up" becomes 0.
      scrapes.add({ name, url: target.href, at, durationMs: Date.now() - at, contentType, text, error: problem ? message(problem) : null }, (text?.length ?? 0) + 200);
      if (problem) throw problem;
    });
  }

  const sendAll = async () => {
    for (const box of boxes) await box.send(post);
  };
  if (prometheus.length || Object.values(ports).some(Boolean)) repeat('Sending received data', 2000, sendAll);

  return {
    /** Stops receiving and sends what is left. */
    async close() {
      closed = true;
      for (const close of closers) close();
      clearTimeout(timer);
      if (ports.statsd) endWindow();
      await sendAll();
    },
  };
}

async function limitedText(res: Response) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of res.body ?? []) {
    length += chunk.length;
    if (length > MAX_SCRAPE) throw new Error('the answer is larger than 8 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
