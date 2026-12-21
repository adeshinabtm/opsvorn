import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { statusTranslator, STATUS_LOCALES, STATUS_STRING_KEYS, STATUS_STRINGS } from '../src/shared/statuspages';
import { ipInList, isPrivateAddress, isValidCidr } from '../src/statuspages/cidr';
import { wants } from '../src/statuspages/events';
import { externalBase } from '../src/statuspages/external';
import { normalizeDomain, requestHost } from '../src/statuspages/pages';
import { badge, componentState, formatUptime, stateFromCompat, worst } from '../src/statuspages/state';
import { postJson } from '../src/statuspages/delivery';
import { checkTarget, maskTarget, parseSubscriberCsv, publicLookup, toCsv } from '../src/statuspages/subscribers';

describe('IP allowlists', () => {
  it('matches IPv4 and IPv6 addresses and ranges', () => {
    const list = ['10.0.0.0/8', '192.168.1.7', '2001:db8::/32'];
    expect(ipInList('10.20.30.40', list)).toBe(true);
    expect(ipInList('192.168.1.7', list)).toBe(true);
    expect(ipInList('192.168.1.8', list)).toBe(false);
    expect(ipInList('2001:db8:1::5', list)).toBe(true);
    expect(ipInList('2001:db9::5', list)).toBe(false);
    // IPv4 clients on a dual-stack socket arrive as IPv4-mapped IPv6 addresses.
    expect(ipInList('::ffff:10.1.2.3', list)).toBe(true);
    expect(ipInList(undefined, list)).toBe(false);
    expect(ipInList('10.1.2.3', [])).toBe(false);
  });

  it('validates CIDR notation', () => {
    for (const ok of ['10.0.0.0/8', '1.2.3.4', '0.0.0.0/0', '::1', 'fd00::/8', '2001:db8::/128']) expect(isValidCidr(ok), ok).toBe(true);
    for (const bad of ['10.0.0.0/33', '256.1.1.1', '10.0.0', 'fd00::/129', 'example.com', '10.0.0.0/-1', '']) expect(isValidCidr(bad), bad).toBe(false);
  });

  it('recognizes private, loopback and link-local addresses', () => {
    for (const ip of ['10.0.0.1', '172.16.5.4', '192.168.0.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe('subscriber targets', () => {
  it('normalizes and validates each channel', () => {
    expect(checkTarget('email', ' Ops@Example.COM ', 'public')).toEqual({ target: 'ops@example.com' });
    expect(checkTarget('email', 'not-an-email', 'public')).toHaveProperty('error');
    expect(checkTarget('sms', '+1 (415) 555-0123', 'public')).toEqual({ target: '+14155550123' });
    expect(checkTarget('sms', '0044 20 7946 0958', 'public')).toEqual({ target: '+442079460958' });
    expect(checkTarget('sms', '4155550123', 'public')).toHaveProperty('error');
    expect(checkTarget('webhook', 'https://hooks.example.com/x#frag', 'public')).toEqual({ target: 'https://hooks.example.com/x' });
    expect(checkTarget('webhook', 'http://hooks.example.com/x', 'public')).toHaveProperty('error');
    expect(checkTarget('webhook', 'http://hooks.internal/x', 'admin')).toEqual({ target: 'http://hooks.internal/x' });
    expect(checkTarget('webhook', 'ftp://example.com', 'admin')).toHaveProperty('error');
    expect(checkTarget('slack', 'https://example.com/hook', 'public')).toHaveProperty('error');
    expect(checkTarget('slack', 'https://hooks.slack.com/services/T/B/x', 'public')).toEqual({ target: 'https://hooks.slack.com/services/T/B/x' });
  });

  it('masks targets on the public manage page', () => {
    expect(maskTarget('email', 'jane.doe@example.com')).toBe('ja••••••@example.com');
    expect(maskTarget('sms', '+14155550123')).toBe('+14•••••••23');
    expect(maskTarget('webhook', 'https://hooks.example.com/secret/path')).toBe('https://hooks.example.com/•••');
  });
});

describe('subscriber CSV', () => {
  it('reads typed rows with a header, quoted fields and component lists', () => {
    const rows = parseSubscriberCsv('type,target,components\r\nemail,a@example.com,"API; Website"\nsms,+14155550123,\nwebhook,https://h.example.com/x,API|Billing\nfax,123,\n');
    expect(rows).toEqual([
      { line: 2, type: 'email', target: 'a@example.com', components: ['API', 'Website'] },
      { line: 3, type: 'sms', target: '+14155550123', components: [] },
      { line: 4, type: 'webhook', target: 'https://h.example.com/x', components: ['API', 'Billing'] },
      { line: 5, type: null, target: '123', components: [] },
    ]);
  });

  it('reads a plain list of addresses and guesses each type', () => {
    expect(parseSubscriberCsv('\uFEFFa@example.com\nhttps://hooks.slack.com/services/x\n+442079460958\n\n').map((r) => [r.line, r.type, r.target])).toEqual([
      [1, 'email', 'a@example.com'],
      [2, 'slack', 'https://hooks.slack.com/services/x'],
      [3, 'sms', '+442079460958'],
    ]);
    // A header naming only the email column.
    expect(parseSubscriberCsv('Email\nb@example.com').map((r) => r.target)).toEqual(['b@example.com']);
  });

  it('writes CSV that spreadsheets will not run as formulas', () => {
    const csv = toCsv(['target', 'note'], [
      ['=HYPERLINK("x")', 'a, b'],
      ['+14155550123', '-cmd'],
      ['@SUM(A1)', 'plain'],
    ]);
    expect(csv.split('\r\n')).toEqual(['target,note', `"'=HYPERLINK(""x"")","a, b"`, `+14155550123,'-cmd`, `'@SUM(A1),plain`, '']);
  });
});

describe('component states', () => {
  it('derives a component state from its monitors', () => {
    expect(componentState(['up', 'up'])).toBe('operational');
    expect(componentState(['up', 'down'])).toBe('partial_outage');
    expect(componentState(['down', 'down', 'paused'])).toBe('major_outage');
    expect(componentState(['up', 'degraded'])).toBe('degraded');
    expect(componentState(['maintenance'])).toBe('maintenance');
    expect(componentState(['paused', 'pending'])).toBe('unknown');
    expect(worst('degraded', 'major_outage')).toBe('major_outage');
    expect(worst('maintenance', 'operational')).toBe('maintenance');
  });

  it('reads Statuspage.io component statuses', () => {
    expect(stateFromCompat('degraded_performance')).toBe('degraded');
    expect(stateFromCompat('under_maintenance')).toBe('maintenance');
    expect(stateFromCompat('major_outage')).toBe('major_outage');
    expect(stateFromCompat('something else')).toBe('unknown');
  });

  it('draws escaped badges', () => {
    const svg = badge('<api>', formatUptime(99.999), '#2ea44f');
    expect(svg).toContain('&lt;api&gt;');
    expect(svg).toContain('100%');
    expect(formatUptime(99.5)).toBe('99.50%');
  });
});

describe('subscriber targeting', () => {
  const page = {
    components: [
      { id: 'api', name: 'API', description: '', monitorIds: [] },
      { id: 'web', name: 'Website', description: '', monitorIds: [] },
      { id: 'db', name: 'Primary DB', description: '', monitorIds: [], audience: 'internal' as const },
    ],
  };
  it('sends events to subscribers of the affected components', () => {
    expect(wants(page, { internal: false, componentIds: [] }, ['api'])).toBe(true);
    expect(wants(page, { internal: false, componentIds: ['web'] }, ['api'])).toBe(false);
    expect(wants(page, { internal: false, componentIds: ['web', 'api'] }, ['api'])).toBe(true);
    // Page-wide events reach everyone; unknown component ids are ignored.
    expect(wants(page, { internal: false, componentIds: ['web'] }, [])).toBe(true);
    expect(wants(page, { internal: false, componentIds: ['gone'] }, ['api'])).toBe(true);
  });

  it('keeps events about internal components from public subscribers', () => {
    expect(wants(page, { internal: false, componentIds: [] }, ['db'])).toBe(false);
    expect(wants(page, { internal: true, componentIds: [] }, ['db'])).toBe(true);
    expect(wants(page, { internal: false, componentIds: [] }, ['db', 'api'])).toBe(true);
  });
});

describe('addresses', () => {
  it('normalizes custom domains and request hosts', () => {
    expect(normalizeDomain('https://Status.Example.com:443/path?x')).toBe('status.example.com');
    expect(normalizeDomain('status.example.com.')).toBe('status.example.com');
    expect(normalizeDomain('localhost')).toBeNull();
    expect(normalizeDomain('bad_domain.com')).toBeNull();
    expect(normalizeDomain('1.2.3.4')).toBeNull();
    expect(requestHost('Status.Example.com:8080')).toBe('status.example.com');
    expect(requestHost('[::1]:3000')).toBe('[::1]');
  });

  it('accepts only https Statuspage-compatible pages as third-party components', () => {
    expect(externalBase('https://www.githubstatus.com/')).toBe('https://www.githubstatus.com');
    expect(externalBase('https://status.example.com/api/v2/summary.json')).toBe('https://status.example.com');
    expect(externalBase('javascript:alert(1)')).toBeNull();
    expect(externalBase('')).toBeNull();
  });
});

describe('translations', () => {
  it('translates, interpolates and applies page overrides', () => {
    const en = statusTranslator('en');
    expect(en('overall.operational')).toBe('All systems operational');
    expect(statusTranslator('fr')('overall.operational')).not.toBe('All systems operational');
    expect(statusTranslator('de', { 'overall.operational': 'Alles gut' })('overall.operational')).toBe('Alles gut');
    expect(statusTranslator('xx')('overall.operational')).toBe('All systems operational');
    expect(en('confirm.body', { page: 'Acme' })).toContain('Acme');
  });

  it('keeps the same placeholders in every language', () => {
    const vars = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const locale of Object.keys(STATUS_LOCALES) as Array<keyof typeof STATUS_STRINGS>) {
      for (const key of STATUS_STRING_KEYS) expect(vars(STATUS_STRINGS[locale][key]), `${locale} ${key}`).toEqual(vars(STATUS_STRINGS.en[key]));
    }
  });
});

describe('webhook address pinning', () => {
  const resolve = (host: string, all: boolean) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }>((done) =>
      publicLookup(host, { all }, (err, address, family) => done({ err, address, family })),
    );

  it('resolves public names and refuses private answers', async () => {
    expect(await resolve('1.1.1.1', false)).toMatchObject({ err: null, address: '1.1.1.1', family: 4 });
    expect(await resolve('1.1.1.1', true)).toMatchObject({ err: null, address: [{ address: '1.1.1.1', family: 4 }] });
    for (const host of ['127.0.0.1', '10.1.2.3', 'localhost']) {
      expect((await resolve(host, true)).err?.message, host).toBe('Webhook URLs must point to a public address');
    }
  });

  it('connects public subscribers only to the addresses it checked', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      req.resume();
      res.end('ok');
    });
    await new Promise<void>((done) => server.listen(0, done));
    const url = `http://localhost:${(server.address() as AddressInfo).port}/hook`;
    try {
      // A rebinding name resolves to a loopback address at connect time: the pinned request never reaches it.
      await expect(postJson(url, '{}', {}, false, true)).rejects.toThrow('public address');
      expect(hits).toBe(0);
      // Admins may target internal services.
      await expect(postJson(url, '{}', {}, false, false)).resolves.toBe(200);
      expect(hits).toBe(1);
    } finally {
      server.close();
    }
  });
});
