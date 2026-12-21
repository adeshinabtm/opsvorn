import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeSnmpAgent, SimulatedDevice, staticMib } from '../src/telemetry/network/agent';
import { decodeMessage, encodeMessage, encOid, numberOf, PDU, textOf, V, type SnmpRequestPdu, type SnmpValue } from '../src/telemetry/network/ber';
import { HOST_RESOURCES, IF, IFX, SYSTEM, TRAP, trapInfo, v1TrapOid } from '../src/telemetry/network/oids';
import { collectHealth, pickProfile } from '../src/telemetry/network/profiles';
import { SnmpClient, SnmpError, type SnmpTarget } from '../src/telemetry/network/snmp';
import { parseTrap, summarizeTrap } from '../src/telemetry/network/traps';

const switchSpec = {
  sysName: 'core-sw-1',
  sysDescr: 'Cisco IOS Software, C9300 Software',
  sysObjectId: '1.3.6.1.4.1.9.1.2494',
  cpuPct: 37,
  memPct: 61,
  mibs: 'cisco' as const,
  interfaces: Array.from({ length: 30 }, (_, i) => ({ ifIndex: i + 1, name: `Gi1/0/${i + 1}`, speedBps: 1e9, inBps: 2e8, outBps: 1e8 })),
};

describe('BER codec', () => {
  it('round-trips every SNMP value type', () => {
    const values: SnmpValue[] = [
      V.int(0),
      V.int(-1),
      V.int(-129),
      V.int(2147483647),
      V.int(-2147483648),
      V.str('Gi0/1 — uplink'),
      V.oid('1.3.6.1.4.1.9.1.2494'),
      V.ip('10.0.0.254'),
      V.counter32(4294967295),
      V.gauge32(1e9),
      V.ticks(355_000_000),
      V.counter64(18446744073709551615n),
      V.counter64(0),
      V.null(),
      { type: 'noSuchObject' },
      { type: 'noSuchInstance' },
      { type: 'endOfMibView' },
    ];
    const pdu: SnmpRequestPdu = { type: PDU.response, requestId: 0x7fffffff, errorStatus: 0, errorIndex: 0, varbinds: values.map((value, i) => ({ oid: `1.3.6.1.2.1.99.${i}`, value })) };
    const decoded = decodeMessage(encodeMessage({ version: 1, community: 'públic', pdu }));
    expect(decoded.version).toBe(1);
    expect(decoded.community).toBe('públic');
    expect(decoded.pdu).toEqual(pdu);
  });

  it('encodes OIDs with large sub-identifiers and the joint first arcs', () => {
    expect(encOid('1.3.6.1').toString('hex')).toBe('06032b0601');
    expect(encOid('2.999.3').toString('hex')).toBe('0603883703');
    const oid = '1.3.6.1.4.1.4294967295.128.16383.16384';
    const pdu: SnmpRequestPdu = { type: PDU.get, requestId: 1, errorStatus: 0, errorIndex: 0, varbinds: [{ oid, value: V.null() }] };
    expect((decodeMessage(encodeMessage({ version: 1, community: 'c', pdu })).pdu as SnmpRequestPdu).varbinds[0]!.oid).toBe(oid);
  });

  it('rejects truncated and SNMPv3 messages', () => {
    const msg = encodeMessage({ version: 1, community: 'public', pdu: { type: PDU.get, requestId: 9, errorStatus: 0, errorIndex: 0, varbinds: [{ oid: SYSTEM.sysName, value: V.null() }] } });
    expect(() => decodeMessage(msg.subarray(0, msg.length - 3))).toThrow();
    const v3 = Buffer.from(msg);
    v3[4] = 3;
    expect(() => decodeMessage(v3)).toThrow(/v3|version/i);
  });

  it('reads numbers and text out of values', () => {
    expect(numberOf(V.counter64(2n ** 40n))).toBe(2 ** 40);
    expect(numberOf(V.str('42'))).toBe(42);
    expect(numberOf(undefined)).toBeNull();
    expect(textOf(V.str('core-sw-1\0'))).toBe('core-sw-1');
    expect(textOf(V.str('Gi0/1 — uplink'))).toBe('Gi0/1 — uplink');
    expect(textOf(V.bytes(Buffer.from([0, 0x1c, 0x73, 1, 2, 3])))).toBe('001c73010203');
  });
});

describe('SNMP client against a simulated agent', () => {
  const device = new SimulatedDevice(switchSpec);
  const agent = new FakeSnmpAgent({ source: device, community: 'n0c' });
  const small = new FakeSnmpAgent({ source: device, community: 'n0c', maxResponseBytes: 600 });
  const client = new SnmpClient();
  let target: SnmpTarget;
  let smallTarget: SnmpTarget;

  beforeAll(async () => {
    target = { host: '127.0.0.1', port: await agent.start(), community: 'n0c', version: '2c', timeoutMs: 500, retries: 1 };
    smallTarget = { ...target, port: await small.start() };
  });
  afterAll(async () => {
    await client.close();
    await agent.stop();
    await small.stop();
  });

  it('gets scalars and reports missing objects', async () => {
    const res = await client.get(target, [SYSTEM.sysName, SYSTEM.sysObjectID, '1.3.6.1.2.1.1.99.0']);
    expect(textOf(res.get(SYSTEM.sysName))).toBe('core-sw-1');
    expect(res.get(SYSTEM.sysObjectID)).toEqual(V.oid(switchSpec.sysObjectId));
    expect(res.get('1.3.6.1.2.1.1.99.0')?.type).toBe('noSuchObject');
  });

  it('walks table columns with GETBULK, even when responses are cut short', async () => {
    for (const t of [target, smallTarget]) {
      const cols = await client.walkColumns(t, [IFX.ifName, IF.ifOperStatus, IFX.ifHCInOctets], { maxRepetitions: 25 });
      expect([...cols.get(IFX.ifName)!.values()].map((v) => textOf(v))).toEqual(switchSpec.interfaces.map((i) => i.name));
      expect(cols.get(IF.ifOperStatus)!.size).toBe(30);
      expect(cols.get(IFX.ifHCInOctets)!.get('7')?.type).toBe('counter64');
    }
  });

  it('walks with GETNEXT over SNMPv1 (no 64-bit counters)', async () => {
    const v1 = { ...target, version: '1' as const };
    const names = await client.walk(v1, IF.ifDescr);
    expect(names).toHaveLength(30);
    expect((await client.walk(v1, IFX.ifHCInOctets)).length).toBe(0);
  });

  it('times out on a wrong community and on an offline agent', async () => {
    await expect(client.get({ ...target, community: 'wrong', timeoutMs: 150, retries: 0 }, [SYSTEM.sysName])).rejects.toMatchObject({ code: 'timeout' });
    agent.online = false;
    const err = await client.get({ ...target, timeoutMs: 100, retries: 1 }, [SYSTEM.sysName]).catch((e: unknown) => e);
    agent.online = true;
    expect(err).toBeInstanceOf(SnmpError);
    expect((err as SnmpError).code).toBe('timeout');
  });

  it('delivers to a routed address while errors name the device', async () => {
    const routed: SnmpTarget = { ...target, host: '10.0.0.1', port: 161, via: { host: '127.0.0.1', port: target.port } };
    expect(textOf((await client.get(routed, [SYSTEM.sysName])).get(SYSTEM.sysName))).toBe('core-sw-1');
    agent.online = false;
    const err = await client.get({ ...routed, timeoutMs: 100, retries: 0 }, [SYSTEM.sysName]).catch((e: unknown) => e);
    agent.online = true;
    expect((err as SnmpError).message).toContain('No response from 10.0.0.1:161');
  });

  it('reads CPU and memory through the vendor profile', async () => {
    const profile = pickProfile(switchSpec.sysObjectId);
    expect(profile.id).toBe('cisco');
    const health = await collectHealth(client, target, profile);
    // The simulated CPU swings ±12% around its base.
    expect(health.cpuPct).toBeGreaterThan(31);
    expect(health.cpuPct).toBeLessThan(43);
    expect(health.memPct).toBeCloseTo(61, 0);
  });

  it('falls back to HOST-RESOURCES for unknown vendors', async () => {
    const linux = new SimulatedDevice({ sysName: 'edge-fw', sysDescr: 'Linux', sysObjectId: '1.3.6.1.4.1.99999.1', cpuPct: 12, memPct: 48, mibs: 'host-resources', interfaces: [] });
    const a = new FakeSnmpAgent({ source: linux });
    const t: SnmpTarget = { host: '127.0.0.1', port: await a.start(), community: 'public', version: '2c', timeoutMs: 500 };
    try {
      const profile = pickProfile('1.3.6.1.4.1.99999.1');
      expect(profile.id).toBe('generic');
      const health = await collectHealth(client, t, profile);
      // Two processors at 100% and 80% of the (swinging) base load.
      expect(health.cpuPct).toBeGreaterThan(8);
      expect(health.cpuPct).toBeLessThan(13);
      expect(health.memPct).toBeCloseTo(48, 0);
      expect(pickProfile('1.3.6.1.4.1.9.1.1', 'juniper').id).toBe('juniper');
    } finally {
      await a.stop();
    }
  });

  it('serves a static MIB', async () => {
    const a = new FakeSnmpAgent({ source: staticMib({ [SYSTEM.sysDescr]: V.str('printer'), [`${HOST_RESOURCES.hrProcessorLoad}.1`]: V.int(5) }) });
    const t: SnmpTarget = { host: '127.0.0.1', port: await a.start(), community: 'public', version: '2c', timeoutMs: 500 };
    try {
      expect((await client.walk(t, HOST_RESOURCES.hrProcessorLoad)).map((vb) => numberOf(vb.value))).toEqual([5]);
    } finally {
      await a.stop();
    }
  });
});

describe('trap decoding', () => {
  const v2 = (trapOid: string, varbinds: SnmpRequestPdu['varbinds'], type: number = PDU.trapV2) =>
    decodeMessage(
      encodeMessage({
        version: 1,
        community: 'traps',
        pdu: { type, requestId: 5, errorStatus: 0, errorIndex: 0, varbinds: [{ oid: SYSTEM.sysUpTime, value: V.ticks(12_345) }, { oid: TRAP.snmpTrapOID, value: V.oid(trapOid) }, ...varbinds] },
      }),
    );

  it('names and grades v2c traps and informs', () => {
    const t = parseTrap(v2(TRAP.linkDown, [{ oid: `${IF.ifIndex}.3`, value: V.int(3) }, { oid: `${IF.ifAdminStatus}.3`, value: V.int(1) }, { oid: `${IF.ifOperStatus}.3`, value: V.int(2) }]), '10.0.0.1')!;
    expect(t).toMatchObject({ version: '2c', trapName: 'linkDown', severity: 'critical', uptimeSeconds: 123.45, community: 'traps' });
    expect(t.varbinds).toHaveLength(3);
    expect(summarizeTrap(t)).toBe('Interface ifIndex 3 is down');
    expect(summarizeTrap(t, 'Gi1/0/3')).toBe('Interface Gi1/0/3 (ifIndex 3) is down');
    const inform = parseTrap(v2('1.3.6.1.2.1.15.0.2', [{ oid: '1.3.6.1.2.1.15.3.1.14.192.0.2.7', value: V.bytes(Buffer.from([6, 4])) }], PDU.inform), '10.0.0.1')!;
    expect(inform).toMatchObject({ version: 'inform', trapName: 'bgpBackwardTransNotification', severity: 'critical' });
    expect(summarizeTrap(inform)).toBe('BGP session with 192.0.2.7 left Established');
    expect(parseTrap(v2('1.3.6.1.4.1.424242.0.7', []), '10.0.0.1')).toMatchObject({ trapName: '1.3.6.1.4.1.424242.0.7', severity: 'info' });
    const ospf = parseTrap(v2('1.3.6.1.2.1.14.16.2.2', [{ oid: '1.3.6.1.2.1.14.10.1.6.10.200.0.1.0', value: V.int(1) }]), '10.0.0.2')!;
    expect(summarizeTrap(ospf)).toBe('OSPF neighbor 10.200.0.1 is now down');
    const ccm = parseTrap(v2('1.3.6.1.4.1.9.9.43.2.0.1', [{ oid: '1.3.6.1.4.1.9.9.43.1.1.6.1.3.42', value: V.int(1) }, { oid: '1.3.6.1.4.1.9.9.43.1.1.6.1.5.42', value: V.int(3) }]), '10.0.0.1')!;
    expect(summarizeTrap(ccm)).toBe('Configuration changed from the CLI (running config)');
  });

  it('maps SNMPv1 generic and enterprise traps to notification OIDs', () => {
    expect(v1TrapOid('1.3.6.1.4.1.9', 2, 0)).toBe(TRAP.linkDown);
    expect(v1TrapOid('1.3.6.1.4.1.2636.4.1', 6, 2)).toBe('1.3.6.1.4.1.2636.4.1.0.2');
    expect(trapInfo('1.3.6.1.4.1.2636.4.1.2')).toMatchObject({ name: 'jnxFanFailure', severity: 'critical' });
    const msg = decodeMessage(
      encodeMessage({ version: 0, community: 'public', pdu: { type: PDU.trapV1, enterprise: '1.3.6.1.4.1.9', agentAddr: '192.0.2.10', genericTrap: 0, specificTrap: 0, timestamp: 500, varbinds: [] } }),
    );
    expect(parseTrap(msg, '10.9.9.9')).toMatchObject({ version: '1', trapName: 'coldStart', agentAddr: '192.0.2.10', uptimeSeconds: 5 });
  });
});
