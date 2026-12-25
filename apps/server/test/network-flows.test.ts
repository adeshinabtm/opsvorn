import dgram from 'node:dgram';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { changeEvents, metricSeries, networkEndpoints, networkExporters, networkFlowInterfaces, networkFlows, networkTraps } from '../src/db/schema';
import { sendTrap, SimulatedDevice } from '../src/telemetry/network/agent';
import { flowAggregator, servicePort } from '../src/telemetry/network/aggregate';
import { NetworkCollector, sniffDatagram } from '../src/telemetry/network/collector';
import { networkEnricher } from '../src/telemetry/network/enrich';
import { decodeIpfix, decodeNetflowV5, decodeNetflowV9, encodeIpfix, encodeNetflowV5, encodeNetflowV9, TemplateCache, type EncodeFlow } from '../src/telemetry/network/netflow';
import { DEFAULT_NETWORK_SETTINGS, updateNetworkSettings } from '../src/telemetry/network/settings';
import { decodeSflow, encodeSflow } from '../src/telemetry/network/sflow';
import { trapReceiver } from '../src/telemetry/network/traps';
import { TRAP } from '../src/telemetry/network/oids';
import type { NetworkSettings } from '../src/shared/network';

const flows: EncodeFlow[] = [
  { srcIp: '10.42.1.5', dstIp: '10.0.11.5', srcPort: 51515, dstPort: 5432, protocol: 6, bytes: 12_000, packets: 20, tcpFlags: 0x18, inIf: 3, outIf: 7 },
  { srcIp: '10.42.1.5', dstIp: '8.8.8.8', srcPort: 40000, dstPort: 53, protocol: 17, bytes: 160, packets: 2, inIf: 3, outIf: 1 },
];

describe('flow decoders', () => {
  it('sniffs datagram formats', () => {
    expect(sniffDatagram(encodeNetflowV5(flows))).toBe('netflow5');
    expect(sniffDatagram(encodeNetflowV9(flows))).toBe('netflow9');
    expect(sniffDatagram(encodeIpfix(flows))).toBe('ipfix');
    expect(sniffDatagram(encodeSflow('192.0.2.1', []))).toBe('sflow');
    expect(sniffDatagram(Buffer.from([0x30, 0x26, 0x02, 0x01]))).toBe('snmp');
    expect(sniffDatagram(Buffer.from('hello'))).toBeNull();
  });

  it('decodes NetFlow v5 and applies the header sampling rate', () => {
    const r = decodeNetflowV5(encodeNetflowV5(flows, { sampling: 10 }));
    expect(r).toMatchObject({ format: 'netflow5', sampling: 10, dropped: 0 });
    expect(r.records[0]).toEqual({ srcIp: '10.42.1.5', dstIp: '10.0.11.5', srcPort: 51515, dstPort: 5432, protocol: 6, bytes: 120_000, packets: 200, flows: 1, tcpFlags: 0x18, inIf: 3, outIf: 7 });
    expect(() => decodeNetflowV5(Buffer.from([0, 5, 0, 9]))).toThrow();
  });

  it('decodes NetFlow v9 with templates cached per exporter and source id', () => {
    const cache = new TemplateCache();
    const early = decodeNetflowV9(encodeNetflowV9(flows, { withTemplate: false, domain: 7 }), '192.0.2.1', cache);
    expect(early).toMatchObject({ records: [], dropped: 1 });
    const first = decodeNetflowV9(encodeNetflowV9(flows, { domain: 7, sampling: 100 }), '192.0.2.1', cache);
    expect(first.sampling).toBe(100);
    expect(first.records.map((f) => [f.dstIp, f.bytes, f.packets])).toEqual([
      ['10.0.11.5', 1_200_000, 2000],
      ['8.8.8.8', 16_000, 200],
    ]);
    const later = decodeNetflowV9(encodeNetflowV9(flows.slice(0, 1), { withTemplate: false, domain: 7 }), '192.0.2.1', cache);
    expect(later.records[0]).toMatchObject({ bytes: 1_200_000, inIf: 3, outIf: 7, tcpFlags: 0x18 });
    expect(decodeNetflowV9(encodeNetflowV9(flows, { withTemplate: false, domain: 8 }), '192.0.2.1', cache).dropped).toBe(1);
    expect(decodeNetflowV9(encodeNetflowV9(flows, { withTemplate: false, domain: 7 }), '192.0.2.2', cache).dropped).toBe(1);
  });

  it('decodes IPFIX: IPv6, biflows, variable-length options and template withdrawal', () => {
    const cache = new TemplateCache();
    expect(decodeIpfix(encodeIpfix(flows, { sampling: 4 }), '192.0.2.9', cache).records[1]).toMatchObject({ dstIp: '8.8.8.8', bytes: 640, packets: 8 });

    const template = Buffer.concat([
      u16(300, 10),
      u16(27, 16, 28, 16, 7, 2, 11, 2, 4, 1, 1, 8, 2, 8),
      u16(0x8001, 8),
      u32(29305),
      u16(0x8002, 8),
      u32(29305),
      u16(10, 4),
    ]);
    const options = Buffer.concat([u16(400, 2, 1), u16(10, 4, 82, 0xffff)]);
    const name = Buffer.from('xe-0/0/1');
    const record = Buffer.concat([
      Buffer.from('20010db8000000000000000000000010', 'hex'),
      Buffer.from('20010db8000000000000000000000020', 'hex'),
      u16(443, 51000),
      Buffer.from([6]),
      u64(1500),
      u64(3),
      u64(64_000),
      u64(50),
      u32(7),
    ]);
    const msg = ipfix(5, [set(2, template), set(3, options), set(400, Buffer.concat([u32(7), Buffer.from([name.length]), name])), set(300, record)]);
    const r = decodeIpfix(msg, '192.0.2.9', cache);
    expect(r.dropped).toBe(0);
    expect(r.interfaceNames).toEqual(new Map([[7, 'xe-0/0/1']]));
    expect(r.records).toEqual([
      { srcIp: '2001:db8::10', dstIp: '2001:db8::20', srcPort: 443, dstPort: 51000, protocol: 6, bytes: 1500, packets: 3, flows: 1, tcpFlags: 0, inIf: 7, outIf: null },
      { srcIp: '2001:db8::20', dstIp: '2001:db8::10', srcPort: 51000, dstPort: 443, protocol: 6, bytes: 64_000, packets: 50, flows: 0, tcpFlags: 0, inIf: null, outIf: 7 },
    ]);
    decodeIpfix(ipfix(5, [set(2, u16(300, 0))]), '192.0.2.9', cache);
    expect(decodeIpfix(ipfix(5, [set(300, record)]), '192.0.2.9', cache)).toMatchObject({ records: [], dropped: 1 });
    expect(() => decodeIpfix(Buffer.alloc(12), '192.0.2.9', cache)).toThrow();
  });

  it('decodes sFlow flow samples (Ethernet headers, VLANs, IPv6) and counters', () => {
    const counters = { ifIndex: 12, ifType: 6, speedBps: 10e9, admin: 'up' as const, oper: 'up' as const, inOctets: 5e12, outOctets: 4e12, inPackets: 1e6, outPackets: 2e6, inErrors: 3, outErrors: 0, inDiscards: 9, outDiscards: 1 };
    const r = decodeSflow(
      encodeSflow('192.0.2.50', [
        { kind: 'flow', samplingRate: 512, inIf: 12, outIf: 14, packet: { srcIp: '10.0.1.21', dstIp: '10.0.11.5', srcPort: 40100, dstPort: 5432, protocol: 6, length: 1500, vlan: 20 } },
        { kind: 'flow', samplingRate: 512, inIf: 12, outIf: 14, packet: { srcIp: '2001:db8::1', dstIp: '2001:db8:1::99', srcPort: 5353, dstPort: 53, protocol: 17, length: 120 } },
        { kind: 'flow', samplingRate: 256, inIf: 12, outIf: 14, format: 'ip', packet: { srcIp: '10.0.2.14', dstIp: '10.0.12.31', srcPort: 50000, dstPort: 6379, protocol: 6, length: 300 } },
        { kind: 'counters', counters },
      ]),
    );
    expect(r.agent).toBe('192.0.2.50');
    expect(r.records.map((f) => [f.srcIp, f.dstIp, f.dstPort, f.protocol, f.bytes, f.packets, f.inIf])).toEqual([
      ['10.0.1.21', '10.0.11.5', 5432, 6, 1500 * 512, 512, 12],
      ['2001:db8::1', '2001:db8:1::99', 53, 17, 120 * 512, 512, 12],
      ['10.0.2.14', '10.0.12.31', 6379, 6, 300 * 256, 256, 12],
    ]);
    expect(r.counters).toEqual([counters]);
  });

  it('picks the service side of a conversation', () => {
    expect(servicePort(6, 51515, 5432)).toBe(5432);
    expect(servicePort(6, 443, 61000)).toBe(443);
    expect(servicePort(6, 40001, 40002)).toBe(40001);
    expect(servicePort(1, 0, 0)).toBe(0);
  });
});

describe('aggregation and collectors', () => {
  let opsvorn: Opsvorn;
  const settings = (over: Partial<Record<keyof NetworkSettings['collectors'], { enabled: boolean; port: number }>>): NetworkSettings => ({
    ...DEFAULT_NETWORK_SETTINGS,
    listenHost: '127.0.0.1',
    collectors: { ...DEFAULT_NETWORK_SETTINGS.collectors, ...over },
  });
  const noEnv = { collectors: {}, listenHost: null };

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    await opsvorn.ctx.db.insert(networkEndpoints).values([
      { cidr: '10.0.11.5', name: 'pg-primary-1', kind: 'vm', service: 'postgres' },
      { cidr: '10.42.0.0/16', name: 'k8s pods', kind: 'pod', service: null },
      { cidr: '10.42.1.0/24', name: 'checkout pods', kind: 'pod', service: 'checkout' },
    ]);
    await networkEnricher(opsvorn.ctx).refresh();
  });
  afterAll(async () => opsvorn?.close());
  beforeEach(async () => {
    flowAggregator(opsvorn.ctx).reset();
    await opsvorn.ctx.db.delete(networkFlows);
    await opsvorn.ctx.db.delete(networkExporters);
  });

  it('enriches, aggregates per minute and writes flows, interfaces, exporters and metrics', async () => {
    const agg = flowAggregator(opsvorn.ctx);
    const now = Date.now();
    const records = decodeNetflowV5(encodeNetflowV5(flows)).records;
    expect(agg.add({ exporter: '192.0.2.1', format: 'netflow5', records, receivedAt: now, datagrams: 1, sampling: 1 })).toBe(2);
    agg.add({ exporter: '192.0.2.1', format: 'netflow5', records: records.slice(0, 1), receivedAt: now, datagrams: 1, interfaceNames: new Map([[3, 'Gi0/3']]) });
    const res = await agg.flush({ all: true, now });
    expect(res).toMatchObject({ flows: 2, interfaces: 3, exporters: 1 });

    const rows = await opsvorn.ctx.db.select().from(networkFlows);
    const pg = rows.find((r) => r.dstIp === '10.0.11.5')!;
    expect(pg).toMatchObject({ srcName: 'checkout pods', srcKind: 'pod', srcService: 'checkout', dstName: 'pg-primary-1', dstService: 'postgres', port: 5432, protocol: 6, bytes: 24_000, flows: 2 });
    expect(rows.find((r) => r.dstIp === '8.8.8.8')).toMatchObject({ dstKind: 'external', port: 53 });
    const ifRows = await opsvorn.ctx.db.select().from(networkFlowInterfaces).where(eq(networkFlowInterfaces.exporter, '192.0.2.1'));
    expect(ifRows.find((r) => r.ifIndex === 3 && r.direction === 'in')?.bytes).toBe(24_160);
    const [exp] = await opsvorn.ctx.db.select().from(networkExporters);
    expect(exp).toMatchObject({ ip: '192.0.2.1', formats: ['netflow5'], datagrams: 2, flows: 3 });
    expect(exp!.interfaces['3']).toMatchObject({ name: 'Gi0/3' });

    agg.add({ exporter: '192.0.2.1', format: 'netflow9', records: records.slice(1), receivedAt: now + 1000, datagrams: 1 });
    await agg.flush({ all: true });
    const [merged] = await opsvorn.ctx.db.select().from(networkExporters);
    expect(merged).toMatchObject({ formats: ['netflow5', 'netflow9'], datagrams: 3, flows: 4 });
    expect(merged!.interfaces['3']).toMatchObject({ name: 'Gi0/3' });

    const series = await opsvorn.ctx.db.select().from(metricSeries).where(eq(metricSeries.name, 'network.flow.bytes'));
    expect(series.map((s) => s.tags)).toContainEqual({ exporter: '192.0.2.1', protocol: 'tcp', direction: 'internal', port: '5432', src_service: 'checkout', dst_service: 'postgres' });
    expect(series.every((s) => s.host === null)).toBe(true);
  });

  it('keeps the top conversations of a minute and folds the rest into "other"', async () => {
    await updateNetworkSettings(opsvorn.ctx, { topConversations: 100 });
    try {
      const agg = flowAggregator(opsvorn.ctx);
      const records = Array.from({ length: 150 }, (_, i) => ({
        srcIp: `10.42.2.${i + 1}`,
        dstIp: i % 2 ? '1.1.1.1' : '10.0.11.5',
        srcPort: 40000 + i,
        dstPort: 443,
        protocol: 6,
        bytes: 1000 + i,
        packets: 1,
        flows: 1,
        tcpFlags: 0,
        inIf: null,
        outIf: null,
      }));
      agg.add({ exporter: '192.0.2.1', format: 'ipfix', records });
      await agg.flush({ all: true });
      const rows = await opsvorn.ctx.db.select().from(networkFlows);
      const other = rows.filter((r) => r.srcIp === 'other');
      expect(rows.length - other.length).toBe(100);
      expect(other.map((r) => [r.dstKind, r.protocol, r.port]).sort()).toEqual([
        ['external', -1, -1],
        ['internal', -1, -1],
      ]);
      expect(rows.reduce((n, r) => n + r.bytes, 0)).toBe(records.reduce((n, r) => n + r.bytes, 0));
      expect(Math.min(...rows.filter((r) => r.srcIp !== 'other').map((r) => r.bytes))).toBe(1050);
    } finally {
      await updateNetworkSettings(opsvorn.ctx, { topConversations: DEFAULT_NETWORK_SETTINGS.topConversations });
    }
  });

  it('receives NetFlow, sFlow and acknowledged informs over UDP and reconfigures live', async () => {
    const collector = new NetworkCollector(opsvorn.ctx);
    const client = dgram.createSocket('udp4');
    const busy = dgram.createSocket('udp4');
    try {
      await collector.apply(settings({ netflow: { enabled: true, port: 0 }, sflow: { enabled: true, port: 0 }, traps: { enabled: true, port: 0 } }), noEnv);
      const status = collector.status();
      expect(status.filter((s) => s.listening).map((s) => s.kind)).toEqual(['netflow', 'sflow', 'traps']);
      const send = (buf: Buffer, port: number) => new Promise<void>((resolve, reject) => client.send(buf, port, '127.0.0.1', (err) => (err ? reject(err) : resolve())));
      await send(encodeNetflowV5(flows), collector.port('netflow')!);
      await send(Buffer.from('garbage!'), collector.port('netflow')!);
      await send(
        encodeSflow('192.0.2.77', [{ kind: 'flow', samplingRate: 100, inIf: 1, outIf: 2, packet: { srcIp: '10.0.2.14', dstIp: '10.0.12.31', srcPort: 50000, dstPort: 6379, protocol: 6, length: 400 } }]),
        collector.port('sflow')!,
      );
      const device = new SimulatedDevice({ sysName: 'tor-1', sysDescr: 'Arista', sysObjectId: '1.3.6.1.4.1.30065.1', interfaces: [{ ifIndex: 5, name: 'Ethernet5', speedBps: 25e9, oper: 'down' }] });
      const acked = await sendTrap({ host: '127.0.0.1', port: collector.port('traps')! }, { version: 'inform', trapOid: TRAP.linkDown, varbinds: device.linkVarbinds(5), timeoutMs: 2000 });
      expect(acked).toBe(true);

      await until(() => collector.status().find((s) => s.kind === 'sflow')!.datagrams === 1 && collector.status().find((s) => s.kind === 'netflow')!.datagrams === 2);
      const byKind = Object.fromEntries(collector.status().map((s) => [s.kind, s]));
      expect(byKind.netflow).toMatchObject({ datagrams: 2, dropped: 1 });
      expect(byKind.traps).toMatchObject({ datagrams: 1, dropped: 0 });

      await flowAggregator(opsvorn.ctx).flush({ all: true });
      const exporters = (await opsvorn.ctx.db.select().from(networkExporters)).map((e) => [e.ip, e.formats]);
      expect(exporters).toEqual(expect.arrayContaining([['127.0.0.1', ['netflow5']], ['192.0.2.77', ['sflow']]]));
      const redis = (await opsvorn.ctx.db.select().from(networkFlows)).find((r) => r.dstIp === '10.0.12.31');
      expect(redis).toMatchObject({ bytes: 40_000, packets: 100, exporter: '192.0.2.77' });

      await trapReceiver(opsvorn.ctx).flush();
      const [trap] = await opsvorn.ctx.db.select().from(networkTraps);
      expect(trap).toMatchObject({ sourceIp: '127.0.0.1', version: 'inform', trapName: 'linkDown', severity: 'critical', summary: 'Interface Ethernet5 (ifIndex 5) is down' });
      const events = await opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'snmp-trap'));
      expect(events[0]).toMatchObject({ kind: 'infrastructure', alertType: 'error' });

      // Turning NetFlow off closes its socket; a port in use is reported instead of crashing.
      await new Promise<void>((resolve) => busy.bind(0, '127.0.0.1', resolve));
      const taken = busy.address().port;
      await collector.apply(settings({ netflow: { enabled: false, port: 0 }, sflow: { enabled: true, port: taken }, traps: { enabled: true, port: 0 } }), noEnv);
      const after = Object.fromEntries(collector.status().map((s) => [s.kind, s]));
      expect(after.netflow).toMatchObject({ enabled: false, listening: false });
      expect(after.sflow!.listening).toBe(false);
      expect(after.sflow!.error).toMatch(/cannot listen/);
      expect(after.traps!.listening).toBe(true);

      // The trap community allow-list drops other communities.
      await updateNetworkSettings(opsvorn.ctx, { trapCommunities: ['s3cret'] });
      await sendTrap({ host: '127.0.0.1', port: collector.port('traps')! }, { community: 'public', trapOid: TRAP.coldStart });
      await sendTrap({ host: '127.0.0.1', port: collector.port('traps')! }, { community: 's3cret', trapOid: TRAP.coldStart });
      await until(() => collector.status().find((s) => s.kind === 'traps')!.datagrams === 3);
      expect(trapReceiver(opsvorn.ctx).stats.rejected).toBe(1);
      await trapReceiver(opsvorn.ctx).flush();
      expect((await opsvorn.ctx.db.select().from(networkTraps)).map((t) => t.trapName).sort()).toEqual(['coldStart', 'linkDown']);
    } finally {
      await updateNetworkSettings(opsvorn.ctx, { trapCommunities: [] });
      client.close();
      busy.close();
      await collector.stop();
    }
  });
});

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function u16(...v: number[]): Buffer {
  const b = Buffer.alloc(v.length * 2);
  v.forEach((x, i) => b.writeUInt16BE(x, i * 2));
  return b;
}

function u32(...v: number[]): Buffer {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeUInt32BE(x, i * 4));
  return b;
}

function u64(v: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(v));
  return b;
}

function set(id: number, body: Buffer): Buffer {
  return Buffer.concat([u16(id, body.length + 4), body]);
}

function ipfix(domain: number, sets: Buffer[]): Buffer {
  const body = Buffer.concat(sets);
  return Buffer.concat([u16(10, 16 + body.length), u32(Math.floor(Date.now() / 1000), 1, domain), body]);
}
