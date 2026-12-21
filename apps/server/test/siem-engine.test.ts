// Pure SIEM building blocks: IP/CIDR math, threat-intel parsing and matching, detection math and
// the out-of-the-box catalog. No database.
import { describe, expect, it } from 'vitest';
import type { LogEntry } from '../src/shared/logs';
import { MITRE_TACTICS, MITRE_TECHNIQUES, SIEM_PACKS } from '../src/shared/siem';
import { SIEM_CATALOG } from '../src/security/siem/catalog';
import { anomalyScore, geoPoint, matchSequence, mergeSamples, severityForValue, simulateSignals, slidingDistinct, travelCheck, type Detection } from '../src/security/siem/detect';
import { cidrContains, countryCentroid, countryCode, formatCidr, formatIp, haversineKm, isPrivateIp, parseCidr, parseIp } from '../src/security/siem/geo';
import { IntelMatcher, normalizeIndicator, parseIndicatorCsv, splitCsvLine, type IndicatorRef } from '../src/security/siem/intel';
import { inputOf, parseDefinition, parseRuleInput } from '../src/security/siem/rules';

const ip = (s: string) => {
  const p = parseIp(s);
  if (!p) throw new Error(`unparsable ${s}`);
  return p;
};
const cidr = (s: string) => {
  const c = parseCidr(s);
  if (!c) throw new Error(`unparsable ${s}`);
  return c;
};

describe('IP addresses and networks', () => {
  it('parses and canonicalizes IPv4 and IPv6', () => {
    expect(formatIp(ip('192.0.2.10'))).toBe('192.0.2.10');
    expect(formatIp(ip('2001:DB8:0:0:0:0:0:1'))).toBe('2001:db8::1');
    expect(formatIp(ip('[2001:db8::1]%eth0'))).toBe('2001:db8::1');
    expect(ip('::ffff:192.0.2.1').value & 0xffffffffn).toBe(ip('192.0.2.1').value);
    for (const bad of ['256.1.1.1', '01.2.3.4', '1.2.3', '1::2::3', 'example.com', '']) expect(parseIp(bad)).toBeNull();
  });

  it('matches addresses against networks of the same family', () => {
    expect(formatCidr(cidr('10.1.2.3/8'))).toBe('10.0.0.0/8');
    expect(cidrContains(cidr('203.0.113.0/24'), ip('203.0.113.77'))).toBe(true);
    expect(cidrContains(cidr('203.0.113.0/24'), ip('203.0.114.1'))).toBe(false);
    expect(cidrContains(cidr('2001:db8::/32'), ip('2001:db8:ffff::9'))).toBe(true);
    expect(cidrContains(cidr('0.0.0.0/0'), ip('2001:db8::1'))).toBe(false);
    for (const bad of ['1.2.3.4/33', '1.2.3.4/a', '1.2.3.4', '1.2.3.4/8/1']) expect(parseCidr(bad)).toBeNull();
  });

  it('never geolocates private, loopback, link-local or CGNAT addresses', () => {
    for (const a of ['10.0.0.5', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1']) expect(isPrivateIp(a), a).toBe(true);
    for (const a of ['172.32.0.1', '203.0.113.5', '8.8.8.8', '2001:db8::1', 'not-an-ip']) expect(isPrivateIp(a), a).toBe(false);
  });

  it('measures great-circle distances and resolves countries', () => {
    const london = { lat: 51.5074, lon: -0.1278 };
    expect(haversineKm(london, { lat: 48.8566, lon: 2.3522 })).toBeGreaterThan(330);
    expect(haversineKm(london, { lat: 48.8566, lon: 2.3522 })).toBeLessThan(360);
    expect(Math.round(haversineKm(london, london))).toBe(0);
    expect(countryCode(' us ')).toBe('US');
    expect(countryCode('Great Britain')).toBe('GB');
    expect(countryCode('Russian Federation')).toBe('RU');
    expect(countryCode('XX')).toBeNull();
    expect(countryCode('Atlantis')).toBeNull();
    expect(countryCentroid('br')).not.toBeNull();
  });
});

describe('threat intel', () => {
  it('normalizes defanged IPs, networks, URLs and domains', () => {
    expect(normalizeIndicator('1.2.3[.]4')).toEqual({ value: '1.2.3.4', kind: 'ip' });
    expect(normalizeIndicator('hxxps://Evil[.]Example/path?x=1')).toEqual({ value: 'evil.example', kind: 'domain' });
    expect(normalizeIndicator('*.bad.example.')).toEqual({ value: 'bad.example', kind: 'domain' });
    expect(normalizeIndicator('203.0.113.9/24')).toEqual({ value: '203.0.113.0/24', kind: 'cidr' });
    expect(normalizeIndicator('203.0.113.9/32')).toEqual({ value: '203.0.113.9', kind: 'ip' });
    expect(normalizeIndicator('2001:DB8::0:1')).toEqual({ value: '2001:db8::1', kind: 'ip' });
    expect(normalizeIndicator('10.0.0.0/4')).toEqual({ error: expect.stringContaining('too broad') });
    expect(normalizeIndicator('999.1.1.1')).toEqual({ error: expect.stringContaining('is not an IP address') });
    expect(normalizeIndicator('   ')).toEqual({ error: 'empty value' });
  });

  it('splits quoted CSV cells', () => {
    expect(splitCsvLine('"a, b", c ,"say ""hi"""')).toEqual(['a, b', 'c', 'say "hi"']);
    expect(splitCsvLine('x;y', ';')).toEqual(['x', 'y']);
  });

  it('reads indicator lists with a header in any column order', () => {
    const csv = ['# exported feed', 'threat,indicator,confidence,notes', 'botnet,198.51.100.7,90,"seen, twice"', ',evil[.]example,abc,', '', 'scanner,999.1.1.1,50,bad'].join('\r\n');
    const res = parseIndicatorCsv(`\uFEFF${csv}`);
    expect(res.total).toBe(3);
    expect(res.items).toEqual([
      { line: 3, value: '198.51.100.7', kind: 'ip', threat: 'botnet', confidence: 90, description: 'seen, twice' },
      { line: 4, value: 'evil.example', kind: 'domain', threat: '', confidence: null, description: '' },
    ]);
    expect(res.errors).toEqual([{ line: 6, message: expect.stringContaining('999.1.1.1') }]);
  });

  it('reads headerless tab-separated lists with the default columns', () => {
    const res = parseIndicatorCsv('203.0.113.5\tbotnet\t180\n203.0.113.0/25\ttor exit');
    expect(res.items.map((i) => [i.value, i.kind, i.threat, i.confidence])).toEqual([
      ['203.0.113.5', 'ip', 'botnet', 100],
      ['203.0.113.0/25', 'cidr', 'tor exit', null],
    ]);
  });

  it('matches IPs, networks, URLs, e-mail domains and parent domains, never substrings', () => {
    const m = new IntelMatcher();
    const ref = (value: string, kind: IndicatorRef['kind']): IndicatorRef => ({ value, kind, threat: kind, listId: 'l1', listName: 'Feed', severity: 'high' });
    m.add(ref('198.51.100.7', 'ip'));
    m.add(ref('203.0.113.0/24', 'cidr'));
    m.add(ref('evil.example', 'domain'));
    expect(m.size).toBe(3);
    const hits = (v: string) => m.match(v).map((r) => r.value);
    expect(hits('198.51.100.7')).toEqual(['198.51.100.7']);
    expect(hits('http://198.51.100.7:8080/login')).toEqual(['198.51.100.7']);
    expect(hits('203.0.113.200')).toEqual(['203.0.113.0/24']);
    expect(hits('https://cdn.EVIL.example/x.js')).toEqual(['evil.example']);
    expect(hits('mallory@mail.evil.example')).toEqual(['evil.example']);
    expect(hits('evil.example.com')).toEqual([]);
    expect(hits('notevil.example')).toEqual([]);
    expect(hits('198.51.100.8')).toEqual([]);
  });
});

describe('detection math', () => {
  it('raises severity with the highest case reached, never below the rule', () => {
    const cases = [
      { threshold: 50, severity: 'high' as const },
      { threshold: 100, severity: 'critical' as const },
    ];
    expect(severityForValue('medium', 120, cases)).toBe('critical');
    expect(severityForValue('medium', 60, cases)).toBe('high');
    expect(severityForValue('high', 10, [{ threshold: 5, severity: 'low' }])).toBe('high');
  });

  it('counts distinct values in a sliding window, including history before the range', () => {
    const events = [
      { t: 0, v: 'a' },
      { t: 1000, v: 'b' },
      { t: 2000, v: 'a' },
      { t: 15_000, v: 'c' },
      { t: 16_000, v: 'd' },
      { t: 17_000, v: 'e' },
    ];
    expect(slidingDistinct(events, 10_000, 0, '>=', 3)).toEqual({ peak: 3, crossedAt: 17_000, fresh: 6, first: 0, last: 17_000 });
    expect(slidingDistinct(events, 10_000, 16_000, '>=', 3)).toMatchObject({ peak: 3, crossedAt: 17_000, fresh: 2 });
    expect(slidingDistinct(events, 10_000, 0, '>', 3)).toBeNull();
    // The window ending at 2000 sees a, b and c although only the last event is in range.
    const history = [
      { t: 0, v: 'a' },
      { t: 1000, v: 'b' },
      { t: 2000, v: 'c' },
    ];
    expect(slidingDistinct(history, 10_000, 2000, '>=', 3)).toMatchObject({ peak: 3, crossedAt: 2000, fresh: 1 });
    expect(slidingDistinct([], 10_000, 0, '>=', 1)).toBeNull();
  });

  it('scores anomalies with a noise floor', () => {
    const spike = anomalyScore([3, 3, 3, 3], 83, 3, 10);
    expect(spike.anomalous).toBe(true);
    expect(spike.mean).toBe(3);
    expect(spike.z).toBeCloseTo(80 / Math.sqrt(3), 5);
    // A flat history is floored at √mean, so a small blip is not an anomaly.
    expect(anomalyScore([4, 4, 4, 4], 9, 3, 1).anomalous).toBe(false);
    expect(anomalyScore([0, 0, 0], 5, 3, 10).anomalous).toBe(false);
    expect(anomalyScore([10, 20, 10, 20], 25, 2, 1)).toMatchObject({ anomalous: true, mean: 15, stdDev: 5, z: 2 });
    expect(anomalyScore([10, 20, 10, 20], 24, 2, 1).anomalous).toBe(false);
    expect(anomalyScore([10, 20, 10, 20], 0, 0, 0).anomalous).toBe(false);
  });

  it('matches ordered sequences within a time limit', () => {
    const failures = [1000, 2000, 3000, 4000, 5000];
    expect(matchSequence([failures, [6000]], 6000, [5, 1], 10_000)).toEqual({ start: 1000, counts: [5, 1] });
    expect(matchSequence([failures, [6000]], 6000, [6, 1], 10_000)).toBeNull();
    expect(matchSequence([failures, [6000]], 6000, [5, 1], 4500)).toBeNull();
    // Failures after the success do not count.
    expect(matchSequence([[7000, 8000, 9000, 9500, 9900], [6000]], 6000, [5, 1], 10_000)).toBeNull();
    expect(matchSequence([[100], [200], [300]], 300, [1, 1, 1], 1000)).toEqual({ start: 100, counts: [1, 1, 1] });
    expect(matchSequence([[250], [200], [300]], 300, [1, 1, 1], 1000)).toBeNull();
    expect(matchSequence([], 0, [], 1000)).toBeNull();
  });

  it('places logins by coordinates or country and flags impossible travel', () => {
    expect(geoPoint(null, '48.85', '2.35')).toEqual({ lat: 48.85, lon: 2.35, country: null });
    expect(geoPoint('FR', '0', '0')).toEqual({ ...countryCentroid('FR'), country: 'FR' });
    expect(geoPoint('Atlantis', null, null)).toBeNull();
    const london = { lat: 51.5074, lon: -0.1278, country: 'GB', t: 0 };
    const newYork = { lat: 40.7128, lon: -74.006, country: 'US', t: 3_600_000 };
    const hop = travelCheck(london, newYork, 1000, 500);
    expect(hop.impossible).toBe(true);
    expect(hop.minutes).toBe(60);
    expect(hop.distanceKm).toBeGreaterThan(5500);
    expect(travelCheck(london, { ...newYork, t: 12 * 3_600_000 }, 1000, 500).impossible).toBe(false);
    const paris = { lat: 48.8566, lon: 2.3522, country: 'FR', t: 0 };
    expect(travelCheck(london, paris, 1000, 500).impossible).toBe(false);
    expect(travelCheck(london, paris, 1000, 100).impossible).toBe(true);
  });

  it('keeps the newest unique samples', () => {
    const log = (id: string, minute: number): LogEntry => ({ id, timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), message: id }) as LogEntry;
    const merged = mergeSamples([log('c', 3), log('a', 1)], [log('a', 1), log('b', 2), log('d', 0)], 3);
    expect(merged.map((s) => s.id)).toEqual(['c', 'b', 'a']);
  });

  it('simulates signal merging with keep-alive and maximum duration', () => {
    const det = (key: string, first: number, severity: Detection['severity'] = 'medium'): Detection & { suppressKey: string } => ({
      suppressKey: key,
      groupKey: key,
      groupValues: { user: key },
      title: `t-${key}`,
      message: `m-${first}`,
      severity,
      entities: [],
      matchCount: 2,
      firstSeen: first,
      lastSeen: first + 1000,
      samples: [],
      facts: {},
    });
    const MIN = 60_000;
    const sim = simulateSignals([det('k', 5 * MIN, 'high'), det('k', 0), det('k', 30 * MIN), det('j', MIN)], 10 * MIN, 60 * MIN);
    expect(sim.map((s) => [s.groupKey, s.count, s.matchCount, s.severity])).toEqual([
      ['k', 1, 2, 'medium'],
      ['k', 2, 4, 'high'],
      ['j', 1, 2, 'medium'],
    ]);
    expect(sim[1]!.message).toBe(`m-${5 * MIN}`);
    // A long keep-alive still splits at the maximum duration.
    const capped = simulateSignals([det('k', 0), det('k', 9 * MIN), det('k', 18 * MIN)], 10 * MIN, 15 * MIN);
    expect(capped.map((s) => s.count)).toEqual([1, 2]);
    expect(simulateSignals([det('a', 0), det('b', MIN), det('c', 2 * MIN)], MIN, MIN, 2).map((s) => s.groupKey)).toEqual(['c', 'b']);
  });
});

describe('out-of-the-box content', () => {
  const tactics = new Set(MITRE_TACTICS.map((t) => t.id));
  const techniques = new Map(MITRE_TECHNIQUES.map((t) => [t.id, t]));

  it('ships valid, uniquely keyed rules mapped to MITRE ATT&CK', () => {
    expect(SIEM_CATALOG.length).toBeGreaterThanOrEqual(40);
    expect(new Set(SIEM_CATALOG.map((r) => r.key)).size).toBe(SIEM_CATALOG.length);
    expect(new Set(SIEM_CATALOG.map((r) => r.name)).size).toBe(SIEM_CATALOG.length);
    for (const r of SIEM_CATALOG) {
      expect(() => parseRuleInput(inputOf(r)), r.key).not.toThrow();
      expect(tactics.has(r.tactic), `${r.key} tactic ${r.tactic}`).toBe(true);
      expect(techniques.get(r.technique)?.tactics, `${r.key} technique ${r.technique}`).toContain(r.tactic);
      expect(r.description.length, r.key).toBeGreaterThan(20);
      expect(r.triage.length, r.key).toBeGreaterThan(20);
    }
  });

  it('covers every content pack and every detection method', () => {
    const packs = new Set(SIEM_PACKS.map((p) => p.id));
    for (const r of SIEM_CATALOG) expect(packs.has(r.pack), `${r.key} pack ${r.pack}`).toBe(true);
    for (const p of packs) expect(SIEM_CATALOG.some((r) => r.pack === p), p).toBe(true);
    const methods = new Set(SIEM_CATALOG.map((r) => (r.definition.type === 'threshold' ? `threshold:${r.definition.measure}` : r.definition.type)));
    expect([...methods].sort()).toEqual(['anomaly', 'impossible_travel', 'new_value', 'sequence', 'threat_intel', 'threshold:cardinality', 'threshold:count'].sort());
  });

  it('rejects invalid definitions with useful messages', () => {
    expect(() => parseDefinition({ type: 'threshold', query: 'source:(', measure: 'count', operator: '>', threshold: 1, windowMinutes: 5, groupBy: [] })).toThrow(/Invalid query/);
    expect(() =>
      parseRuleInput({ name: 'x', severity: 'low', definition: { type: 'threshold', query: '*', measure: 'cardinality', operator: '>', threshold: 1, windowMinutes: 5, groupBy: [] } }),
    ).toThrow(/needs a field/);
    expect(() => parseRuleInput({ ...inputOf(SIEM_CATALOG[0]!), technique: 'T9999' })).toThrow(/Unknown MITRE ATT&CK technique/);
    expect(() => parseRuleInput({ ...inputOf(SIEM_CATALOG[0]!), keepAliveMinutes: 120, maxDurationMinutes: 60 })).toThrow(/keep-alive/);
  });
});
