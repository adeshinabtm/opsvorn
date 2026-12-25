import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import type { OutMessage } from '../messages';
import { flatPayload } from './automation';
import { redact } from './http';
import { renderTemplate, templateError, templateVars } from './templates';
import type { BuildEnv, ChannelDef, Config, RequestSpec } from './types';
import { bool, isResolved, opt, plain, req, s, sel } from './util';

// Non-HTTP transports. build() describes the packet for the preview; send() speaks the protocol.

const TRANSPORT_TIMEOUT_MS = 10_000;

function reason(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return e?.code ?? e?.message ?? 'connection failed';
}

/** Opens a TCP or TLS connection and resolves once it is ready to write. */
function connect(host: string, port: number, secure: boolean, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = secure ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host }) : net.connect({ host, port });
    const fail = (err: unknown) => {
      socket.destroy();
      reject(new Error(`Could not reach ${host}:${port}: ${reason(err)}`));
    };
    socket.setTimeout(timeoutMs, () => fail(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    socket.once('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      socket.off('error', fail);
      resolve(socket);
    });
  });
}

// ------------------------------------------------------------------ MQTT 3.1.1

const MQTT_CONNACK: Record<number, string> = {
  1: 'unacceptable protocol version',
  2: 'client identifier rejected',
  3: 'server unavailable',
  4: 'bad user name or password',
  5: 'not authorized',
};

function varint(n: number): Buffer {
  const out: number[] = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

const mqttString = (v: string | Buffer): Buffer => {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
};

const packet = (type: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([type]), varint(body.length), body]);

export function mqttConnectPacket(clientId: string, username?: string, password?: string, keepAlive = 30): Buffer {
  let flags = 0x02; // clean session
  if (username) flags |= 0x80;
  if (username && password) flags |= 0x40;
  const head = Buffer.concat([mqttString('MQTT'), Buffer.from([0x04, flags, keepAlive >> 8, keepAlive & 0xff])]);
  const payload = [mqttString(clientId)];
  if (username) payload.push(mqttString(username));
  if (username && password) payload.push(mqttString(password));
  return packet(0x10, Buffer.concat([head, ...payload]));
}

export function mqttPublishPacket(topic: string, payload: string, qos: 0 | 1, retain: boolean, packetId = 1): Buffer {
  const id = Buffer.alloc(qos ? 2 : 0);
  if (qos) id.writeUInt16BE(packetId);
  return packet(0x30 | (qos << 1) | (retain ? 1 : 0), Buffer.concat([mqttString(topic), id, Buffer.from(payload, 'utf8')]));
}

/** Splits complete MQTT packets off a byte stream. */
export function mqttPackets(buf: Buffer): { packets: Array<{ type: number; flags: number; body: Buffer }>; rest: Buffer } {
  const packets: Array<{ type: number; flags: number; body: Buffer }> = [];
  let offset = 0;
  for (;;) {
    if (buf.length - offset < 2) break;
    let len = 0;
    let mult = 1;
    let i = offset + 1;
    let complete = false;
    for (let n = 0; n < 4 && i < buf.length; n++, i++) {
      len += (buf[i]! & 0x7f) * mult;
      mult *= 128;
      if ((buf[i]! & 0x80) === 0) {
        complete = true;
        i++;
        break;
      }
    }
    if (!complete || buf.length < i + len) break;
    packets.push({ type: buf[offset]! >> 4, flags: buf[offset]! & 0x0f, body: buf.subarray(i, i + len) });
    offset = i + len;
  }
  return { packets, rest: buf.subarray(offset) };
}

interface Broker {
  secure: boolean;
  host: string;
  port: number;
}

export function parseBroker(v: unknown): Broker | null {
  try {
    const u = new URL(s(v).trim());
    const secure = u.protocol === 'mqtts:' || u.protocol === 'ssl:' || u.protocol === 'tls:';
    if (!secure && u.protocol !== 'mqtt:' && u.protocol !== 'tcp:') return null;
    if (!u.hostname) return null;
    return { secure, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (secure ? 8883 : 1883) };
  } catch {
    return null;
  }
}

const mqttTopic = (config: Config, msg: OutMessage, env: BuildEnv) => renderTemplate(s(config.topic).trim(), templateVars(msg, env)).trim();
const mqttQos = (config: Config): 0 | 1 => (s(config.qos) === '1' ? 1 : 0);

function mqttPayload(config: Config, msg: OutMessage, env: BuildEnv): string {
  return s(config.format) === 'text' ? `${msg.title}\n\n${plain(msg)}` : JSON.stringify(flatPayload(msg, env));
}

/** Connects, publishes one message (waiting for PUBACK at QoS 1) and disconnects. */
export async function mqttPublish(
  broker: Broker,
  opts: { clientId: string; username?: string; password?: string; topic: string; payload: string; qos: 0 | 1; retain: boolean },
  timeoutMs = TRANSPORT_TIMEOUT_MS,
): Promise<void> {
  const socket = await connect(broker.host, broker.port, broker.secure, timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      let buf: Buffer = Buffer.alloc(0);
      let stage: 'connack' | 'puback' = 'connack';
      const done = (err?: Error) => {
        socket.removeAllListeners('data');
        if (err) reject(err);
        else resolve();
      };
      const publish = () => {
        socket.write(mqttPublishPacket(opts.topic, opts.payload, opts.qos, opts.retain));
        if (opts.qos === 0) done();
        else stage = 'puback';
      };
      socket.on('data', (chunk: Buffer) => {
        const { packets, rest } = mqttPackets(Buffer.concat([buf, chunk]));
        buf = rest;
        for (const p of packets) {
          if (stage === 'connack' && p.type === 2) {
            const code = p.body[1] ?? 0;
            if (code !== 0) return done(new Error(`MQTT broker refused the connection: ${MQTT_CONNACK[code] ?? `code ${code}`}`));
            publish();
          } else if (stage === 'puback' && p.type === 4) return done();
        }
      });
      socket.once('close', () => done(new Error(`MQTT broker closed the connection before ${stage === 'connack' ? 'accepting it' : 'acknowledging the message'}`)));
      socket.once('error', (err) => done(new Error(`MQTT connection failed: ${reason(err)}`)));
      socket.setTimeout(timeoutMs, () => done(new Error(`MQTT broker did not answer within ${Math.round(timeoutMs / 1000)}s`)));
      socket.write(mqttConnectPacket(opts.clientId, opts.username, opts.password));
    });
    socket.write(Buffer.from([0xe0, 0x00]));
  } finally {
    socket.end();
    setTimeout(() => socket.destroy(), 1000).unref();
  }
}

const mqtt: ChannelDef = {
  type: 'mqtt',
  label: 'MQTT',
  category: 'other',
  description: 'Publish to an MQTT 3.1.1 broker topic (Mosquitto, EMQX, HiveMQ, AWS IoT) over TCP or TLS',
  docsUrl: 'https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html',
  preview: 'webhook',
  noApiUrl: true,
  templates: true,
  keywords: ['iot', 'mosquitto', 'emqx', 'hivemq', 'broker', 'home automation'],
  fields: [
    req('brokerUrl', 'Broker URL', 'text', { placeholder: 'mqtts://broker.example.com:8883', help: 'mqtt:// (1883) or mqtts:// (8883, TLS)' }),
    req('topic', 'Topic', 'text', { placeholder: 'opsvorn/alerts/{{severity}}', help: 'May use template variables' }),
    opt('username', 'Username'),
    opt('password', 'Password', 'password'),
    sel('qos', 'QoS', ['0', '1'], { help: '1 waits for the broker to acknowledge the message' }),
    sel('format', 'Payload', ['json', 'text']),
    opt('retain', 'Retain message', 'boolean'),
    opt('clientId', 'Client ID', 'text', { placeholder: 'opsvorn-<random>' }),
  ],
  validate(c) {
    if (!parseBroker(c.brokerUrl)) return 'Broker URL must look like mqtt://host:1883 or mqtts://host:8883';
    const err = templateError(s(c.topic));
    if (err) return `Topic: ${err}`;
    if (/[+#]/.test(s(c.topic).replace(/\{\{[\s\S]*?\}\}/g, ''))) return 'Topic cannot contain the wildcards + or #';
    if (s(c.clientId).length > 64) return 'Client ID is too long';
    return null;
  },
  build(config, msg, env): RequestSpec {
    const broker = parseBroker(config.brokerUrl);
    const topic = mqttTopic(config, msg, env);
    return {
      transport: 'mqtt',
      method: 'PUBLISH',
      url: broker ? `${broker.secure ? 'mqtts' : 'mqtt'}://${broker.host}:${broker.port}/${topic}` : s(config.brokerUrl),
      headers: { qos: String(mqttQos(config)), retain: String(bool(config.retain)), 'client-id': s(config.clientId).trim() || 'opsvorn-<random>' },
      body: mqttPayload(config, msg, env),
    };
  },
  async send(config, msg, _deps, env) {
    const broker = parseBroker(config.brokerUrl);
    if (!broker) throw new Error('Broker URL is not valid');
    const topic = mqttTopic(config, msg, env);
    if (!topic || /[+#\u0000]/.test(topic)) throw new Error('The rendered topic is empty or contains wildcards');
    const password = s(config.password);
    try {
      await mqttPublish(broker, {
        clientId: s(config.clientId).trim() || `opsvorn-${env.nonce.slice(0, 12)}`,
        username: s(config.username).trim() || undefined,
        password: password || undefined,
        topic,
        payload: mqttPayload(config, msg, env),
        qos: mqttQos(config),
        retain: bool(config.retain),
      });
    } catch (err) {
      throw new Error(redact((err as Error).message, password.length >= 4 ? [password] : []));
    }
  },
};

// ------------------------------------------------------------------ syslog (RFC 5424)

const FACILITIES: Record<string, number> = { user: 1, daemon: 3, auth: 4, local0: 16, local1: 17, local2: 18, local3: 19, local4: 20, local5: 21, local6: 22, local7: 23 };
const SEVERITY_NAMES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];

/** Syslog severity: crit for critical alerts down to notice for recoveries. */
export function syslogSeverity(msg: OutMessage): number {
  if (msg.kind === 'test') return 6;
  if (isResolved(msg)) return 5;
  if (msg.state === 'acknowledged') return 5;
  return { critical: 2, high: 3, warning: 4, info: 6 }[msg.severity] ?? 4;
}

const sdEscape = (v: string): string => v.replace(/["\\\]]/g, (c) => `\\${c}`);
const header = (v: string, max: number): string => v.replace(/[^\x21-\x7e]/g, '').slice(0, max) || '-';

/** One RFC 5424 line with the alert identity as structured data. */
export function syslogLine(config: Config, msg: OutMessage, env: BuildEnv): string {
  const facility = FACILITIES[s(config.facility)] ?? 16;
  const pri = facility * 8 + syslogSeverity(msg);
  let host = s(config.hostname).trim();
  if (!host) {
    try {
      host = new URL(env.baseUrl).hostname;
    } catch {
      host = 'opsvorn';
    }
  }
  const params: Array<[string, string]> = [
    ['state', msg.state],
    ['severity', msg.severity],
    ...(msg.alertId ? ([['alertId', String(msg.alertId)]] as Array<[string, string]>) : []),
    ...(msg.monitorId ? ([['monitorId', msg.monitorId]] as Array<[string, string]>) : []),
    ['url', msg.url],
  ];
  const sd = `[opsvorn@32473 ${params.map(([k, v]) => `${k}="${sdEscape(v)}"`).join(' ')}]`;
  const text = `${msg.title}: ${plain(msg)}`.replace(/\r?\n+/g, ' | ');
  return `<${pri}>1 ${env.now.toISOString()} ${header(host, 255)} ${header(s(config.appName).trim() || 'opsvorn', 48)} - ${header(msg.state, 32)} ${sd} ${text}`;
}

const syslogProtocol = (c: Config): 'udp' | 'tcp' | 'tls' => (['tcp', 'tls'].includes(s(c.protocol)) ? (s(c.protocol) as 'tcp' | 'tls') : 'udp');
const syslogPort = (c: Config): number => Number(c.port) || (syslogProtocol(c) === 'tls' ? 6514 : 514);
const UDP_MAX = 2048;

/** UDP lines are cut to fit one datagram; TCP and TLS use RFC 6587 octet counting. */
export function syslogFrame(line: string, protocol: 'udp' | 'tcp' | 'tls'): Buffer {
  const bytes = Buffer.from(line, 'utf8');
  if (protocol === 'udp') return bytes.length > UDP_MAX ? Buffer.from(bytes.subarray(0, UDP_MAX).toString('utf8').replace(/\uFFFD$/, ''), 'utf8') : bytes;
  return Buffer.concat([Buffer.from(`${bytes.length} `), bytes]);
}

async function syslogSend(host: string, port: number, protocol: 'udp' | 'tcp' | 'tls', frame: Buffer, timeoutMs = TRANSPORT_TIMEOUT_MS): Promise<void> {
  if (protocol === 'udp') {
    const socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Could not reach ${host}:${port}: ETIMEDOUT`)), timeoutMs);
        socket.once('error', (err) => {
          clearTimeout(timer);
          reject(new Error(`Could not reach ${host}:${port}: ${reason(err)}`));
        });
        socket.send(frame, port, host, (err) => {
          clearTimeout(timer);
          if (err) reject(new Error(`Could not reach ${host}:${port}: ${reason(err)}`));
          else resolve();
        });
      });
    } finally {
      socket.close();
    }
    return;
  }
  const socket = await connect(host, port, protocol === 'tls', timeoutMs);
  await new Promise<void>((resolve, reject) => {
    socket.once('error', (err) => reject(new Error(`Syslog connection failed: ${reason(err)}`)));
    socket.end(frame, () => resolve());
  }).finally(() => setTimeout(() => socket.destroy(), 1000).unref());
}

const HOST = /^[A-Za-z0-9.:[\]-]+$/;

const syslog: ChannelDef = {
  type: 'syslog',
  label: 'Syslog',
  category: 'other',
  description: 'Send RFC 5424 syslog lines to a collector or SIEM over UDP, TCP or TLS',
  docsUrl: 'https://datatracker.ietf.org/doc/html/rfc5424',
  preview: 'webhook',
  noApiUrl: true,
  templates: true,
  keywords: ['siem', 'rsyslog', 'syslog-ng', 'splunk', 'qradar', 'logs'],
  fields: [
    req('host', 'Host', 'text', { placeholder: 'syslog.example.com' }),
    sel('protocol', 'Protocol', ['udp', 'tcp', 'tls']),
    opt('port', 'Port', 'number', { placeholder: '514 (6514 for TLS)' }),
    sel('facility', 'Facility', Object.keys(FACILITIES), { help: 'Defaults to local0' }),
    opt('appName', 'App name', 'text', { placeholder: 'opsvorn' }),
    opt('hostname', 'Hostname field', 'text', { placeholder: 'the Opsvorn host' }),
  ],
  validate(c) {
    if (!HOST.test(s(c.host).trim())) return 'Host must be a host name or IP address';
    const port = Number(c.port);
    if (s(c.port).trim() && (!Number.isInteger(port) || port < 1 || port > 65535)) return 'Port must be between 1 and 65535';
    return null;
  },
  build(config, msg, env): RequestSpec {
    const protocol = syslogProtocol(config);
    const line = syslogLine(config, msg, env);
    const pri = Number(/^<(\d+)>/.exec(line)?.[1] ?? 0);
    return {
      transport: 'syslog',
      method: protocol.toUpperCase(),
      url: `syslog://${s(config.host).trim()}:${syslogPort(config)}`,
      headers: { facility: s(config.facility) || 'local0', severity: SEVERITY_NAMES[pri % 8]!, framing: protocol === 'udp' ? 'datagram' : 'octet-counting' },
      body: line,
    };
  },
  async send(config, msg, _deps, env) {
    const protocol = syslogProtocol(config);
    await syslogSend(s(config.host).trim().replace(/^\[|\]$/g, ''), syslogPort(config), protocol, syslogFrame(syslogLine(config, msg, env), protocol));
  },
};

export const transportChannels: ChannelDef[] = [mqtt, syslog];
