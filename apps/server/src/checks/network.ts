import { spawn } from 'node:child_process';
import { getServers } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import type { CheckFact, CheckOutcome, DnsConfig, DnsRecordType, PingConfig, TcpConfig, TlsConfig } from '../shared/types';
import { reachableHost } from '../lib/outbound-guard';
import { DNS_TYPE_CODES, reverseName, wireQuery, type WireAnswer } from './dnswire';
import { timeoutText } from '../lib/util';

interface Ctx {
  timeoutMs: number;
}

const HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9.:_-]*$/;

function assertHost(host: string) {
  if (!host || !HOST_RE.test(host)) throw new Error(`Invalid host "${host}"`);
}

export function tcpCheck(config: TcpConfig, ctx: Ctx): Promise<CheckOutcome> {
  assertHost(config.host);
  return new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    const finish = (status: 'up' | 'down', message: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const latencyMs = Math.round(performance.now() - start);
      resolve({ status, latencyMs, message: status === 'up' ? `Connected in ${latencyMs}ms` : message });
    };
    const socket = config.tls
      ? tls.connect({ host: config.host, port: config.port, servername: net.isIP(config.host) ? undefined : config.host, rejectUnauthorized: false })
      : net.connect({ host: config.host, port: config.port });
    socket.once(config.tls ? 'secureConnect' : 'connect', () => finish('up', ''));
    socket.once('error', (err) => finish('down', err.message));
    const timer = setTimeout(() => finish('down', timeoutText(ctx.timeoutMs)), ctx.timeoutMs);
  });
}

/** Record types the OS resolver library can answer; everything else (and DNSSEC) goes over the wire. */
const SYSTEM_TYPES = new Set<DnsRecordType>(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'SOA', 'PTR', 'NAPTR']);

async function resolveRecords(resolver: Resolver, hostname: string, type: DnsRecordType): Promise<string[]> {
  switch (type) {
    case 'A':
      return resolver.resolve4(hostname);
    case 'AAAA':
      return resolver.resolve6(hostname);
    case 'CNAME':
      return resolver.resolveCname(hostname);
    case 'NS':
      return resolver.resolveNs(hostname);
    case 'PTR':
      return net.isIP(hostname) ? resolver.reverse(hostname) : resolver.resolvePtr(hostname);
    case 'MX':
      return (await resolver.resolveMx(hostname)).map((r) => `${r.priority} ${r.exchange}`);
    case 'TXT':
      return (await resolver.resolveTxt(hostname)).map((chunks) => chunks.join(''));
    case 'SRV':
      return (await resolver.resolveSrv(hostname)).map((r) => `${r.priority} ${r.weight} ${r.port} ${r.name}`);
    case 'NAPTR':
      return (await resolver.resolveNaptr(hostname)).map((r) => `${r.order} ${r.preference} "${r.flags}" "${r.service}" "${r.regexp}" ${r.replacement || '.'}`);
    case 'CAA':
      return (await resolver.resolveCaa(hostname)).map((r) => {
        const { critical, ...rest } = r as unknown as Record<string, unknown> & { critical: number };
        const [tag, value] = Object.entries(rest)[0] ?? ['', ''];
        return `${critical} ${tag} "${String(value)}"`;
      });
    case 'SOA': {
      const soa = await resolver.resolveSoa(hostname);
      return [`${soa.nsname} ${soa.hostmaster} ${soa.serial}`];
    }
    default:
      throw new Error(`${type} records need the udp, tcp or doh transport`);
  }
}

/** "1.1.1.1", "1.1.1.1:5353", "[2606:4700::1111]:53" or a bare IPv6 address. */
export function parseResolver(entry: string, defaultPort: number): { host: string; port: number } {
  const s = entry.trim();
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (bracket) return { host: bracket[1]!, port: bracket[2] ? Number(bracket[2]) : defaultPort };
  const parts = s.split(':');
  if (parts.length === 2) return { host: parts[0]!, port: Number(parts[1]) || defaultPort };
  return { host: s, port: defaultPort };
}

function compareRecords(config: DnsConfig, records: string[]) {
  const expected = (config.expected ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const normalized = records.map((r) => r.toLowerCase().replace(/\.$/, ''));
  return expected.filter((e) => {
    const want = e.toLowerCase().replace(/\.$/, '');
    return !normalized.some((r) => r === want || r.includes(want));
  });
}

async function systemDns(config: DnsConfig, ctx: Ctx): Promise<CheckOutcome> {
  const resolver = new Resolver({ timeout: Math.max(500, ctx.timeoutMs), tries: 1 });
  if (config.resolver) {
    const servers = config.resolver.split(',').map((s) => s.trim()).filter(Boolean);
    for (const s of servers) await reachableHost(parseResolver(s, 53).host);
    resolver.setServers(servers);
  }
  const start = performance.now();
  let records: string[];
  try {
    records = await resolveRecords(resolver, config.hostname, config.recordType);
  } finally {
    resolver.cancel();
  }
  const latencyMs = Math.round(performance.now() - start);
  const missing = compareRecords(config, records);
  if (missing.length) {
    return {
      status: 'down',
      latencyMs,
      message: `Expected ${config.recordType} record(s) missing: ${missing.join(', ')}`,
      details: { records },
    };
  }
  return { status: 'up', latencyMs, message: `${records.length} ${config.recordType} record(s) in ${latencyMs}ms`, details: { records } };
}

async function wireDns(config: DnsConfig, transport: 'udp' | 'tcp' | 'doh', ctx: Ctx): Promise<CheckOutcome> {
  const started = performance.now();
  const name = config.recordType === 'PTR' && net.isIP(config.hostname) ? reverseName(config.hostname) : config.hostname;
  const servers =
    transport === 'doh'
      ? [{ host: '', port: 0 }]
      : (config.resolver ? config.resolver.split(',') : getServers()).map((s) => parseResolver(s, config.port ?? 53)).filter((s) => s.host);
  if (!servers.length) return { status: 'down', latencyMs: 0, message: 'No DNS resolver configured on this host; set one on the monitor' };
  let answer: WireAnswer | undefined;
  const errors: string[] = [];
  for (const [i, server] of servers.entries()) {
    const left = ctx.timeoutMs - (performance.now() - started);
    if (left < 100) break;
    try {
      answer = await wireQuery({
        name,
        type: config.recordType,
        transport,
        server: server.host,
        port: server.port,
        dohUrl: config.dohUrl,
        dnssec: config.dnssec,
        trusted: !config.resolver && server.port === 53,
        timeoutMs: Math.round(left / (servers.length - i)),
      });
      break;
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  const latencyMs = Math.round(performance.now() - started);
  if (!answer) return { status: 'down', latencyMs, message: errors.join('; ') || timeoutText(ctx.timeoutMs) };
  const { message: msg } = answer;
  const want = DNS_TYPE_CODES[config.recordType];
  const matching = msg.answers.filter((r) => config.recordType === 'ANY' || r.type === want);
  const records = matching.map((r) => r.data);
  const chain = msg.answers.filter((r) => r.type === DNS_TYPE_CODES.CNAME && config.recordType !== 'CNAME');
  const sigs = msg.answers.filter((r) => r.type === DNS_TYPE_CODES.RRSIG).length;
  const facts: CheckFact[] = [
    { label: 'Resolver', value: answer.server },
    { label: 'Transport', value: answer.truncatedRetry ? 'UDP (truncated, retried over TCP)' : transport === 'doh' ? 'DNS-over-HTTPS' : transport.toUpperCase() },
    { label: 'Response code', value: msg.rcodeName },
    { label: 'Flags', value: (['aa', 'tc', 'rd', 'ra', 'ad', 'cd'] as const).filter((f) => msg.flags[f]).join(' ') || 'none' },
  ];
  if (matching.length) facts.push({ label: 'TTL', value: `${Math.min(...matching.map((r) => r.ttl))}s` });
  if (chain.length) facts.push({ label: 'CNAME chain', value: chain.map((r) => `${r.name} → ${r.data}`).join(', ') });
  if (config.dnssec) facts.push({ label: 'DNSSEC', value: msg.flags.ad ? `validated (AD)${sigs ? `, ${sigs} RRSIG` : ''}` : 'not validated' });
  const details = { records, facts };
  const down = (message: string): CheckOutcome => ({ status: 'down', latencyMs, message, details });
  if (msg.rcode === 3) return down(`NXDOMAIN: ${name} does not exist`);
  if (msg.rcode !== 0) return down(`Resolver answered ${msg.rcodeName}`);
  if (!records.length) return down(`No ${config.recordType} records for ${name}`);
  if (config.dnssec && !msg.flags.ad) return down('Answer is not DNSSEC-validated (the resolver did not set the AD flag)');
  const missing = compareRecords(config, records);
  if (missing.length) return down(`Expected ${config.recordType} record(s) missing: ${missing.join(', ')}`);
  return { status: 'up', latencyMs, message: `${records.length} ${config.recordType} record(s) in ${latencyMs}ms${config.dnssec ? ', DNSSEC validated' : ''}`, details };
}

export async function dnsCheck(config: DnsConfig, ctx: Ctx): Promise<CheckOutcome> {
  const wanted = config.transport ?? 'system';
  const needsWire = !SYSTEM_TYPES.has(config.recordType) || config.dnssec || (config.port !== undefined && config.port !== 53);
  if (wanted === 'system' && !needsWire) return systemDns(config, ctx);
  return wireDns(config, wanted === 'system' ? 'udp' : wanted, ctx);
}

export async function pingCheck(config: PingConfig, ctx: Ctx): Promise<CheckOutcome> {
  assertHost(config.host);
  const host = await reachableHost(config.host);
  const count = Math.min(Math.max(config.count ?? 3, 1), 10);
  const deadline = Math.max(1, Math.ceil(ctx.timeoutMs / 1000));
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const v6 = net.isIPv6(host);
  const cmd = v6 && isMac ? 'ping6' : 'ping';
  const args = isWin
    ? ['-n', String(count), '-w', String(ctx.timeoutMs), host]
    : isMac
      ? v6
        ? ['-c', String(count), host]
        : ['-c', String(count), '-t', String(deadline), host]
      : ['-c', String(count), '-w', String(deadline), ...(v6 ? ['-6'] : []), host];

  return new Promise((resolve) => {
    let out = '';
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), ctx.timeoutMs + 2000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 'down', latencyMs: 0, message: `ping failed: ${err.message}` });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const loss = /([\d.]+)%\s*(?:packet\s*)?loss/i.exec(out);
      const rtt = /=\s*([\d.]+)\/([\d.]+)\/([\d.]+)/.exec(out) ?? /Average\s*=\s*(\d+)ms/i.exec(out);
      const packetLoss = loss ? Number(loss[1]) : 100;
      const avg = rtt ? Number(rtt[2] ?? rtt[1]) : 0;
      const maxLoss = config.maxPacketLossPercent ?? 0;
      const ok = packetLoss < 100 && packetLoss <= maxLoss;
      resolve({
        status: ok ? 'up' : 'down',
        latencyMs: Math.round(avg),
        message: ok ? `${avg.toFixed(1)}ms avg, ${packetLoss}% loss` : packetLoss >= 100 ? 'Host unreachable (100% packet loss)' : `Packet loss ${packetLoss}% exceeds ${maxLoss}%`,
        details: { packetLoss },
      });
    });
  });
}

export function tlsCheck(config: TlsConfig, ctx: Ctx): Promise<CheckOutcome> {
  assertHost(config.host);
  const port = config.port ?? 443;
  const minDays = config.minDaysRemaining ?? 14;
  return new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    const finish = (outcome: CheckOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const socket = tls.connect({
      host: config.host,
      port,
      servername: config.servername || (net.isIP(config.host) ? undefined : config.host),
      rejectUnauthorized: false,
      ...(config.ca?.trim() ? { ca: [...tls.rootCertificates, config.ca] } : {}),
    });
    socket.once('secureConnect', () => {
      const latencyMs = Math.round(performance.now() - start);
      const peer = socket.getPeerCertificate();
      if (!peer?.valid_to) return finish({ status: 'down', latencyMs, message: 'No peer certificate presented' });
      const validTo = new Date(peer.valid_to);
      const daysRemaining = Math.floor((validTo.getTime() - Date.now()) / 86_400_000);
      const subject = peer.subject as unknown as Record<string, string> | undefined;
      const issuer = peer.issuer as unknown as Record<string, string> | undefined;
      const cert = {
        subject: subject?.CN,
        issuer: issuer?.O ?? issuer?.CN,
        validFrom: new Date(peer.valid_from).toISOString(),
        validTo: validTo.toISOString(),
        daysRemaining,
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : undefined,
      };
      let message = `Certificate valid for ${daysRemaining} more day(s)`;
      let status: 'up' | 'down' = 'up';
      if (!socket.authorized) {
        status = 'down';
        message = `Certificate not trusted: ${cert.authorizationError ?? 'unknown error'}`;
      } else if (daysRemaining < minDays) {
        status = 'down';
        message = daysRemaining < 0 ? `Certificate expired ${-daysRemaining} day(s) ago` : `Certificate expires in ${daysRemaining} day(s) (threshold ${minDays})`;
      }
      finish({ status, latencyMs, message, details: { cert } });
    });
    socket.once('error', (err) => finish({ status: 'down', latencyMs: Math.round(performance.now() - start), message: err.message }));
    const timer = setTimeout(
      () => finish({ status: 'down', latencyMs: ctx.timeoutMs, message: timeoutText(ctx.timeoutMs) }),
      ctx.timeoutMs,
    );
  });
}
