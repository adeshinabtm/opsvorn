import net from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenerAuthMode, type SyslogConfig, syslogConfig, syslogListenerSetup } from '../src/telemetry/shippers/config';
import { LineFramer, SyslogFramer } from '../src/telemetry/shippers/framing';
import { KeyGate } from '../src/telemetry/shippers/listener-auth';
import { listenerError } from '../src/telemetry/shippers/status';
import { parseStructuredData, parseSyslog, severityStatus, splitDatagram, syslogToLog } from '../src/telemetry/shippers/syslog';
import { messageKey, SyslogListener } from '../src/telemetry/shippers/syslog-listener';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { fixture, fixtureText, selfSignedCert, tcpSend, tlsSend, udpSend } from './shippers-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));

const NOW = Date.parse('2024-05-01T12:00:00Z');
const DAY = 86_400_000;
/** BSD timestamps without a zone are read in the receiver's local time. */
const local = (y: number, mo: number, d: number, h: number, mi: number, s: number, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const bsdNow = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const octets = (msg: string) => `${Buffer.byteLength(msg)} ${msg}`;

describe('syslog parser', () => {
  it.each([
    [
      'RFC 5424 with BOM and MSGID',
      "<34>1 2003-10-11T22:14:15.003Z mymachine.example.com su - ID47 - \uFEFF'su root' failed for lonvick on /dev/pts/8",
      { format: 'rfc5424', facility: 4, severity: 2, timestamp: Date.parse('2003-10-11T22:14:15.003Z'), hostname: 'mymachine.example.com', appName: 'su', procId: null, msgId: 'ID47', sd: [], message: "'su root' failed for lonvick on /dev/pts/8" },
    ],
    [
      'RFC 5424 with microseconds and an offset',
      "<165>1 2003-08-24T05:14:15.000003-07:00 192.0.2.1 myproc 8710 - - %% It's time to make the do-nuts.",
      { facility: 20, severity: 5, timestamp: Date.parse('2003-08-24T12:14:15.000Z'), hostname: '192.0.2.1', appName: 'myproc', procId: '8710', msgId: null, message: "%% It's time to make the do-nuts." },
    ],
    [
      'RFC 5424 with two SD elements and no MSG',
      '<165>1 2003-10-11T22:14:15.003Z mymachine.example.com evntslog - ID47 [exampleSDID@32473 iut="3" eventSource="Application" eventID="1011"][examplePriority@32473 class="high"]',
      {
        sd: [
          { id: 'exampleSDID@32473', params: { iut: '3', eventSource: 'Application', eventID: '1011' } },
          { id: 'examplePriority@32473', params: { class: 'high' } },
        ],
        message: '',
      },
    ],
    [
      'SD parameter escapes',
      '<14>1 2024-05-01T11:00:00Z h app - - [x@1 a="q\\"uote" b="back\\\\slash" c="br\\]acket"] m',
      { sd: [{ id: 'x@1', params: { a: 'q"uote', b: 'back\\slash', c: 'br]acket' } }], message: 'm' },
    ],
    ['all NILVALUEs', '<14>1 - - - - - -', { format: 'rfc5424', timestamp: null, hostname: null, appName: null, procId: null, msgId: null, sd: [], message: '' }],
    ['unterminated SD stays in the message', '<14>1 2024-05-01T11:00:00Z host app - - [bad sd no close msg', { sd: [], message: '[bad sd no close msg' }],
    [
      'RFC 3164',
      "<34>Oct 11 22:14:15 mymachine su: 'su root' failed for lonvick on /dev/pts/8",
      { format: 'rfc3164', facility: 4, severity: 2, timestamp: local(2023, 10, 11, 22, 14, 15), hostname: 'mymachine', appName: 'su', message: "'su root' failed for lonvick on /dev/pts/8" },
    ],
    ['RFC 3164 without a tag', '<13>Feb  5 17:32:18 10.0.0.99 Use the BFG!', { timestamp: local(2024, 2, 5, 17, 32, 18), hostname: '10.0.0.99', appName: null, message: 'Use the BFG!' }],
    [
      'RFC 3164 with a zone and a trailing year',
      "<165>Aug 24 05:34:00 CST 1987 mymachine myproc[10]: %% It's time to make the do-nuts.",
      { timestamp: Date.parse('1987-08-24T11:34:00Z'), hostname: 'mymachine', appName: 'myproc', procId: '10', message: "%% It's time to make the do-nuts." },
    ],
    [
      'an unparseable header keeps the whole text',
      "<0>1990 Oct 22 10:52:01 TZ-6 scapegoat.dmz.example.org 10.1.2.3 sched[0]: That's All Folks!",
      { facility: 0, severity: 0, timestamp: null, hostname: null, message: "1990 Oct 22 10:52:01 TZ-6 scapegoat.dmz.example.org 10.1.2.3 sched[0]: That's All Folks!" },
    ],
    ['no PRI defaults to user.notice', 'Oct 11 22:14:15 mymachine su: hello', { hasPri: false, facility: 1, severity: 5, hostname: 'mymachine', appName: 'su', message: 'hello' }],
    ['an ISO timestamp in a BSD message', '<13>2024-05-01T10:00:00.123+02:00 host app: x', { timestamp: Date.parse('2024-05-01T08:00:00.123Z'), hostname: 'host', appName: 'app', message: 'x' }],
    ['a missing hostname', '<30>Oct 11 22:14:15 sshd[123]: Accepted publickey', { hostname: null, appName: 'sshd', procId: '123', message: 'Accepted publickey' }],
    ['a single-digit day and fractional seconds', '<13>May  1 11:00:00.250 host app: frac', { timestamp: local(2024, 5, 1, 11, 0, 0, 250) }],
    ['zone names', '<13>Mar  1 10:00:00 PST host app: pst', { timestamp: Date.parse('2024-03-01T18:00:00Z'), hostname: 'host', message: 'pst' }],
    ['summer zone names', '<13>Mar  1 10:00:00 CEST host app: cest', { timestamp: Date.parse('2024-03-01T08:00:00Z') }],
    ['an explicit year', '<13>Mar  1 10:00:00 2023 host app: year', { timestamp: local(2023, 3, 1, 10, 0, 0), hostname: 'host' }],
    [
      'Cisco IOS with an unsynchronized clock',
      '<189>123: *Mar  1 00:00:41.123: %LINK-3-UPDOWN: Interface GigabitEthernet0/1, changed state to up',
      { timestamp: null, deviceTime: 'Mar  1 00:00:41.123', cisco: { sequence: '123', facility: 'LINK', severity: 3, mnemonic: 'UPDOWN' } },
    ],
    [
      'Cisco IOS with a hostname and UTC',
      '<187>45: switch01: Jan 12 10:20:30.456 UTC: %SYS-5-CONFIG_I: Configured from console by admin on vty0',
      { hostname: 'switch01', timestamp: Date.parse('2024-01-12T10:20:30.456Z'), cisco: { sequence: '45', facility: 'SYS', severity: 5, mnemonic: 'CONFIG_I' } },
    ],
    ['an out-of-range PRI is message text', '<999>hello', { hasPri: false, message: '<999>hello' }],
    ['trailing NUL, CR and LF are trimmed', '<14>hello world\0', { hasPri: true, message: 'hello world' }],
    ['CRLF', '<14>hello\r\n', { message: 'hello' }],
  ])('%s', (_name, line, expected) => {
    expect(parseSyslog(line, NOW)).toMatchObject(expected);
  });

  it('infers the year of BSD timestamps around New Year', () => {
    const ts = (line: string, now: number) => parseSyslog(line, now).timestamp;
    expect(ts('<13>Dec 31 23:59:58 h a: late', local(2025, 1, 1, 0, 0, 30))).toBe(local(2024, 12, 31, 23, 59, 58));
    expect(ts('<13>Jan  1 00:00:05 h a: early', local(2024, 12, 31, 23, 59, 0))).toBe(local(2025, 1, 1, 0, 0, 5));
    expect(ts('<13>Jan  1 00:00:05 h a: old', local(2024, 12, 15, 12, 0, 0))).toBe(local(2024, 1, 1, 0, 0, 5));
    expect(ts('<13>Jan  1 00:00:05 UTC h a: utc', Date.parse('2024-12-31T23:59:00Z'))).toBe(Date.parse('2025-01-01T00:00:05Z'));
  });

  it('drops the space that rsyslog keeps in front of RFC 5424 messages, but not an indentation', () => {
    const text = (rest: string) => parseSyslog(`<13>1 2024-05-01T11:59:00Z web-1 app 42 - - ${rest}`, NOW).message;
    expect(text('order placed')).toBe('order placed');
    expect(text(' order placed')).toBe('order placed');
    expect(text('  at checkout')).toBe('  at checkout');
  });

  it('parses structured data and maps severities', () => {
    expect(parseStructuredData('[a b="1"][c] rest', 0)).toEqual({ elements: [{ id: 'a', params: { b: '1' } }, { id: 'c', params: {} }], end: 12 });
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(severityStatus)).toEqual(['critical', 'critical', 'critical', 'error', 'warn', 'info', 'info', 'debug']);
  });

  it('splits datagrams only where a new PRI starts, keeping multi-line messages whole', () => {
    expect(splitDatagram('<13>one\n  at frame 1\n<14>two\r\n<15>three')).toEqual(['<13>one\n  at frame 1', '<14>two', '<15>three']);
    expect(splitDatagram('<13>single\nline two')).toEqual(['<13>single\nline two']);
  });
});

describe('syslog to log mapping', () => {
  it('maps facility, severity, structured data, the opsvorn element and the sender', () => {
    const msg = parseSyslog('<165>1 2024-05-01T11:59:00Z web-1 checkout 4242 ORD [opsvorn key="vgi_abcdefghijklmnop1234" env="prod" service="api" tags="team:core,canary"][meta@123 region="eu"][flag] order placed', NOW);
    expect(syslogToLog(msg, { sender: '10.0.0.5', now: NOW })).toEqual({
      timestamp: Date.parse('2024-05-01T11:59:00Z'),
      status: 'info',
      message: 'order placed',
      service: 'api',
      host: 'web-1',
      source: 'syslog',
      env: 'prod',
      attributes: {
        'syslog.facility': 'local4',
        'syslog.severity': 5,
        'syslog.procid': '4242',
        'syslog.msgid': 'ORD',
        'syslog.sender': '10.0.0.5',
        'syslog.sd.meta@123.region': 'eu',
        'syslog.sd.flag': true,
      },
      tags: { facility: 'local4', team: 'core', canary: '' },
    });
  });

  it('merges JSON messages, falls back to the sender and the receive time, and keeps Cisco fields', () => {
    const json = syslogToLog(parseSyslog('<11>1 - api-1 api - - - {"level":"error","msg":"boom","user":"u1","time":"2024-05-01T11:58:00Z"}', NOW), { now: NOW });
    expect(json).toMatchObject({ status: 'error', message: 'boom', timestamp: Date.parse('2024-05-01T11:58:00Z'), attributes: { user: 'u1' } });
    const bare = syslogToLog(parseSyslog('<14>1 - - - - - - hi', NOW), { sender: '192.0.2.7', now: NOW });
    expect(bare).toMatchObject({ host: '192.0.2.7', timestamp: NOW, service: null, message: 'hi' });
    const cisco = syslogToLog(parseSyslog('<189>123: *Mar  1 00:00:41.123: %LINK-3-UPDOWN: Interface Gi0/1, changed state to up', NOW), { now: NOW });
    expect(cisco).toMatchObject({
      status: 'info',
      timestamp: NOW,
      attributes: { 'cisco.sequence': '123', 'cisco.facility': 'LINK', 'cisco.severity': 3, 'cisco.mnemonic': 'UPDOWN', 'syslog.device_time': 'Mar  1 00:00:41.123' },
    });
  });

  it('re-stamps device times older than the retention, keeping the original', () => {
    const log = syslogToLog(parseSyslog('<14>1 2003-10-11T22:14:15.003Z host app - - - wrong clock', NOW), { now: NOW, minTimestamp: NOW - 30 * DAY });
    expect(log.timestamp).toBe(NOW);
    expect(log.attributes!['syslog.device_time']).toBe('2003-10-11T22:14:15.003Z');
  });

  it('takes the key from the opsvorn element or a leading RFC 3164 token, removing it from the message', () => {
    const sd = parseSyslog('<14>1 2024-05-01T11:59:00Z host app 12 - [opsvorn@32473 key="vgi_abcdefghijklmnop1234" env="staging"] keyed', NOW);
    expect(messageKey(sd)).toBe('vgi_abcdefghijklmnop1234');
    const bsd = parseSyslog('<14>Oct 11 22:14:15 host app: vgi_abcdefghijklmnop1234 keyed 3164', NOW);
    expect(messageKey(bsd)).toBe('vgi_abcdefghijklmnop1234');
    expect(bsd.message).toBe('keyed 3164');
    expect(messageKey(parseSyslog('<14>1 2024-05-01T11:59:00Z host app - - - vgi_abcdefghijklmnop1234 not a 3164 message', NOW))).toBeNull();
  });
});

describe('RFC 6587 framing', () => {
  const run = (framer: SyslogFramer | LineFramer, chunks: Array<string | Buffer>, close = false) => {
    const out: string[] = [];
    for (const c of chunks) framer.push(Buffer.from(c), (f) => out.push(f.toString('utf8')));
    if (close) framer.end((f) => out.push(f.toString('utf8')));
    return out;
  };

  it('reassembles octet-counted frames across chunks and mixes them with LF, CRLF and digit-leading lines', () => {
    const framer = new SyslogFramer(1024);
    expect(run(framer, ['1', '5 <13>hel', 'lo world', '<14>line two\n<15>line three\r\n123 not a count\n\n18 <13>multi\nline msg'])).toEqual([
      '<13>hello world',
      '<14>line two',
      '<15>line three',
      '123 not a count',
      '<13>multi\nline msg',
    ]);
    expect(framer.stats).toEqual({ frames: 5, truncated: 0 });
  });

  it('switches to NUL trailers so newlines stay inside messages (Python SysLogHandler over TCP)', () => {
    const bytes = fixture('syslog/python-tcp.bin');
    const framer = new SyslogFramer(65536);
    const frames = run(framer, [...bytes].map((b) => Buffer.from([b])));
    expect(frames).toHaveLength(3);
    expect(frames[2]).toMatch(/^<27>billing\[\d+\]: ERROR could not compute tax\nTraceback \(most recent call last\):\n[\s\S]*ZeroDivisionError: division by zero$/);
  });

  it('cuts oversized frames to the limit and discards the rest', () => {
    const lf = new SyslogFramer(16);
    expect(run(lf, [`<14>${'a'.repeat(30)}\n<15>ok\n`, `<14>${'b'.repeat(30)}`, 'more of the same\n<15>after\n'])).toEqual(['<14>aaaaaaaaaaaa', '<15>ok', '<14>bbbbbbbbbbbb', '<15>after']);
    expect(lf.stats.truncated).toBe(2);
    const counted = new SyslogFramer(16);
    const big = `<14>${'c'.repeat(36)}`;
    expect(run(counted, [`40 ${big.slice(0, 20)}`, `${big.slice(20)}<15>next\n`])).toEqual(['<14>cccccccccccc', '<15>next']);
    expect(counted.stats.truncated).toBe(1);
  });

  it('emits an unterminated last message when the connection closes', () => {
    expect(run(new SyslogFramer(1024), ['<14>first\n<14>no trailer'], true)).toEqual(['<14>first', '<14>no trailer']);
  });

  it('frames Graphite lines with CRLF, blank lines and oversized lines', () => {
    const framer = new LineFramer(20);
    expect(run(framer, ['a.b 1 1700000000\r\nc.d 2', ' 1700000000\n\n', 'x'.repeat(30), 'yyy\nok 1\nlast 2'], true)).toEqual([
      'a.b 1 1700000000',
      'c.d 2 1700000000',
      'x'.repeat(20),
      'ok 1',
      'last 2',
    ]);
    expect(framer.stats.truncated).toBe(1);
  });
});

describe('syslog configuration', () => {
  it('reads OPSVORN_SYSLOG_* settings and reports problems', () => {
    expect(syslogConfig({})).toBeNull();
    expect(syslogConfig({ OPSVORN_SYSLOG_PORT: '14005', OPSVORN_SYSLOG_HOST: '0.0.0.0', OPSVORN_SYSLOG_MAX_MESSAGE_BYTES: '100', OPSVORN_SYSLOG_ALLOW_UNAUTHENTICATED: 'yes' })).toEqual({
      host: '0.0.0.0',
      port: 14005,
      tlsPort: null,
      tls: null,
      problems: [],
      ingestKey: null,
      allowUnauthenticated: true,
      maxMessageBytes: 480,
      maxConnections: 1000,
      idleTimeoutMs: 600_000,
    });
    expect(syslogConfig({ OPSVORN_SYSLOG_PORT: '99999' })).toMatchObject({ port: null, problems: ['OPSVORN_SYSLOG_PORT must be a port number (1-65535)'] });
    expect(syslogConfig({ OPSVORN_SYSLOG_TLS_PORT: '6514' })).toMatchObject({
      port: null,
      tlsPort: null,
      problems: ['OPSVORN_SYSLOG_TLS_PORT needs OPSVORN_SYSLOG_TLS_CERT and OPSVORN_SYSLOG_TLS_KEY (PEM or file path)'],
    });
    expect(syslogConfig({ OPSVORN_SYSLOG_TLS_PORT: '6514', OPSVORN_SYSLOG_TLS_CERT: '/nonexistent/cert.pem', OPSVORN_SYSLOG_TLS_KEY: '/nonexistent/key.pem' })!.problems).toEqual([
      'cannot read OPSVORN_SYSLOG_TLS_CERT file: ENOENT',
      'cannot read OPSVORN_SYSLOG_TLS_KEY file: ENOENT',
    ]);
    const { cert, key } = selfSignedCert();
    const inline = syslogConfig({ OPSVORN_SYSLOG_TLS_PORT: '6514', OPSVORN_SYSLOG_TLS_CERT: cert.trim().replace(/\n/g, '\\n'), OPSVORN_SYSLOG_TLS_KEY: key });
    expect(inline).toMatchObject({ port: null, tlsPort: 6514, problems: [] });
    expect(inline!.tls!.cert).toBe(cert.trim());
  });

  it('chooses the authentication mode from the bind address and settings', () => {
    expect(listenerAuthMode('127.0.0.1', { ingestKey: null, allowUnauthenticated: false })).toBe('open');
    expect(listenerAuthMode('::1', { ingestKey: null, allowUnauthenticated: false })).toBe('open');
    expect(listenerAuthMode('0.0.0.0', { ingestKey: null, allowUnauthenticated: false })).toBe('message-key');
    expect(listenerAuthMode('0.0.0.0', { ingestKey: null, allowUnauthenticated: true })).toBe('open');
    expect(listenerAuthMode('127.0.0.1', { ingestKey: 'vgi_x', allowUnauthenticated: false })).toBe('listener-key');
    expect(syslogListenerSetup({ OPSVORN_SYSLOG_PORT: '14005', OPSVORN_SYSLOG_HOST: '10.0.0.2' })).toEqual({
      enabled: true,
      host: '10.0.0.2',
      port: 14005,
      extra: { udp: 14005, tlsPort: null, auth: 'message-key', maxMessageBytes: 65536, error: null },
      tls: false,
    });
    expect(syslogListenerSetup({})).toMatchObject({ enabled: false, port: null });
  });
});

describe('syslog listener', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  const config = (over: Partial<SyslogConfig> = {}): SyslogConfig => ({
    host: '127.0.0.1',
    port: 0,
    tlsPort: null,
    tls: null,
    problems: [],
    ingestKey: null,
    allowUnauthenticated: false,
    maxMessageBytes: 64 * 1024,
    maxConnections: 100,
    idleTimeoutMs: 60_000,
    ...over,
  });

  it('receives real client traffic over UDP, TCP and TLS, records usage and reports senders as hosts', async () => {
    const { cert, key } = selfSignedCert();
    const listener = new SyslogListener(h.opsvorn.ctx, config({ tlsPort: 0, tls: { cert, key } }));
    await listener.start();
    try {
      const { tcp, udp, tls } = listener.ports;
      expect([tcp, udp, tls].every((p) => typeof p === 'number' && p > 0)).toBe(true);
      const datagrams = (name: string) => (JSON.parse(fixtureText(name)) as { datagrams: string[] }).datagrams;
      await udpSend(udp!, [...datagrams('syslog/syslog-client-udp-5424.json'), ...datagrams('syslog/python-udp.json')]);
      const stream = fixture('syslog/syslog-client-tcp-5424.bin');
      const pieces: Buffer[] = [];
      for (let i = 0; i < stream.length; i += 37) pieces.push(stream.subarray(i, i + 37));
      await tcpSend(tcp!, pieces);
      await tcpSend(tcp!, [fixture('syslog/python-tcp.bin')]);
      const t1 = new Date(Date.now() - 1000).toISOString();
      const t2 = new Date().toISOString();
      await tlsSend(tls!, cert, [
        octets(`<86>1 ${t1} vpn-gw sshd 311 - [origin ip="192.0.2.10"] Accepted publickey for deploy`),
        octets(`<83>1 ${t2} vpn-gw sshd 311 - - Connection closed by 198.51.100.9 port 52210 [preauth]`),
      ]);
      await vi.waitFor(() => expect(listener.counters.messages).toBe(14));
      await listener.batcher.flush();

      expect(listener.counters).toEqual({ messages: 14, accepted: 14, unauthorized: 0 });
      expect(listener.sockets.counters).toMatchObject({ connections: 3, datagrams: 6, frames: 14, truncated: 0, rejectedConnections: 0 });
      expect(stores.logs).toHaveLength(14);
      const orders = stores.logs.filter((l) => l.message === 'order 1042 placed total=18.50 currency=USD');
      expect(orders).toHaveLength(2);
      for (const o of orders) expect(o).toMatchObject({ host: 'web-1.example.com', service: 'checkout', status: 'info', source: 'syslog', tags: { facility: 'local0' } });
      expect(stores.logs.filter((l) => l.message === 'inventory low')).toEqual([
        expect.objectContaining({ status: 'warn', attributes: expect.objectContaining({ sku: 'SKU-77', remaining: 3 }) }),
        expect.objectContaining({ status: 'warn', attributes: expect.objectContaining({ sku: 'SKU-77', remaining: 3 }) }),
      ]);
      const traces = stores.logs.filter((l) => l.message.startsWith('ERROR could not compute tax\nTraceback'));
      expect(traces).toHaveLength(2);
      for (const t of traces) expect(t).toMatchObject({ host: '127.0.0.1', service: 'billing', status: 'error', attributes: expect.objectContaining({ 'syslog.sender': '127.0.0.1' }) });
      expect(stores.logs.filter((l) => l.host === 'vpn-gw')).toEqual([
        expect.objectContaining({ timestamp: Date.parse(t1), status: 'info', service: 'sshd', tags: { facility: 'authpriv' }, attributes: expect.objectContaining({ 'syslog.sd.origin.ip': '192.0.2.10' }) }),
        expect.objectContaining({ timestamp: Date.parse(t2), status: 'error', message: 'Connection closed by 198.51.100.9 port 52210 [preauth]' }),
      ]);
    } finally {
      await listener.stop();
    }
    expect(listener.ports).toEqual({ tcp: null, udp: null, tls: null });

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    expect(sources.find((s) => s.source === 'syslog')).toMatchObject({ signals: ['logs'], lastDay: 14 });
    const { hosts } = await h.api<{ hosts: Json[] }>('GET', '/infrastructure/hosts?q=vpn-gw');
    expect(hosts).toEqual([expect.objectContaining({ name: 'vpn-gw', sources: expect.arrayContaining(['syslog']) })]);
  });

  it('closes idle connections and refuses connections over the limit', async () => {
    const listener = new SyslogListener(h.opsvorn.ctx, config({ maxConnections: 1, idleTimeoutMs: 200 }));
    await listener.start();
    try {
      const port = listener.ports.tcp!;
      const open = () =>
        new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect({ port, host: '127.0.0.1' }, () => resolve(s));
          s.once('error', reject);
        });
      const closed = (s: net.Socket) => new Promise<void>((resolve) => (s.destroyed ? resolve() : s.once('close', () => resolve())));
      const first = await open();
      await vi.waitFor(() => expect(listener.sockets.counters.openConnections).toBe(1));
      const second = await open();
      second.on('error', () => undefined);
      await closed(second);
      expect(listener.sockets.counters.rejectedConnections).toBe(1);
      const start = Date.now();
      await closed(first);
      expect(Date.now() - start).toBeLessThan(5_000);
      await vi.waitFor(() => expect(listener.sockets.counters.openConnections).toBe(0));
    } finally {
      await listener.stop();
    }
  });

  it('binds the transports it can and reports the one that failed', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const taken = (blocker.address() as net.AddressInfo).port;
    const listener = new SyslogListener(h.opsvorn.ctx, config({ port: taken }));
    try {
      await listener.start();
      expect(listener.ports).toMatchObject({ tcp: null, udp: taken });
      expect(listenerError('syslog')).toBe(`tcp: 127.0.0.1:${taken} is already in use`);
      expect(syslogListenerSetup({ OPSVORN_SYSLOG_PORT: String(taken) }).extra!.error).toBe(`tcp: 127.0.0.1:${taken} is already in use`);
    } finally {
      await listener.stop();
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('requires a valid key in each message on a non-loopback bind', async () => {
    const listener = new SyslogListener(h.opsvorn.ctx, config({ host: '0.0.0.0' }));
    expect(listener.gate.mode).toBe('message-key');
    const unknown = `vgi_${'x'.repeat(32)}`;
    const ts = new Date().toISOString();
    await listener.start();
    try {
      await udpSend(listener.ports.udp!, [
        `<14>1 ${ts} h1 app - - [opsvorn key="${h.key}" env="prod"] with an SD key`,
        `<14>${bsdNow()} h2 app: ${h.key} with a leading key`,
        `<14>1 ${ts} h3 app - - [opsvorn key="${unknown}"] unknown key`,
        `<14>1 ${ts} h4 app - - - no key`,
        `<14>1 ${ts} h5 app - - [opsvorn key="not-a-key"] malformed key`,
      ]);
      await vi.waitFor(() => expect(listener.counters.messages).toBe(5));
      await vi.waitFor(() => expect(listener.counters.accepted + listener.counters.unauthorized).toBe(5));
      await listener.batcher.flush();
    } finally {
      await listener.stop();
    }
    expect(listener.counters).toEqual({ messages: 5, accepted: 2, unauthorized: 3 });
    expect(stores.logs.map((l) => [l.host, l.message, l.env]).sort()).toEqual([
      ['h1', 'with an SD key', 'prod'],
      ['h2', 'with a leading key', null],
    ]);
    expect(JSON.stringify(stores.logs)).not.toContain(h.key);
  });

  it('accepts everything under OPSVORN_SYSLOG_INGEST_KEY and refuses to start with an invalid one', async () => {
    const keyed = new SyslogListener(h.opsvorn.ctx, config({ host: '0.0.0.0', ingestKey: h.key }));
    expect(keyed.gate.mode).toBe('listener-key');
    await keyed.start();
    await keyed.handle([`<14>1 ${new Date().toISOString()} h1 app - - - keyless`], '10.0.0.5', 'tcp', 60);
    await keyed.stop();
    expect(stores.logs.map((l) => l.message)).toEqual(['keyless']);

    const bad = new SyslogListener(h.opsvorn.ctx, config({ ingestKey: `vgi_${'y'.repeat(32)}` }));
    await expect(bad.start()).rejects.toThrow(/^OPSVORN_SYSLOG_INGEST_KEY: /);
    expect(bad.ports).toEqual({ tcp: null, udp: null, tls: null });
  });

  it('caches key verdicts and bounds lookups of unknown keys', async () => {
    const gate = new KeyGate(h.opsvorn.ctx, '0.0.0.0', { ingestKey: null, allowUnauthenticated: false });
    expect(gate.check('not-a-key')).toBe('invalid');
    const first = gate.check(h.key);
    expect(first).toBeInstanceOf(Promise);
    expect(await first).toBe('ok');
    expect(gate.check(h.key)).toBe('ok');

    const fresh = new KeyGate(h.opsvorn.ctx, '0.0.0.0', { ingestKey: null, allowUnauthenticated: false });
    const now = Date.now();
    const lookups = Array.from({ length: 50 }, (_, i) => fresh.check(`vgi_unknown_${String(i).padStart(8, '0')}`, now));
    expect(lookups.every((v) => v instanceof Promise)).toBe(true);
    expect(fresh.check('vgi_unknown_over_budget', now)).toBe('unavailable');
    expect(await Promise.all(lookups)).toEqual(Array(50).fill('invalid'));
    expect(fresh.check('vgi_unknown_00000000', now)).toBe('invalid');
  });
});
