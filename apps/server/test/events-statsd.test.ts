// DogStatsD events (`_e{…}`): parsing, mapping to change events and storage through the StatsD listener.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangeEventList } from '../src/shared/insights';
import { parseStatsd, StatsdAggregator } from '../src/telemetry/intake/statsd';
import { statsdChangeEvent, StatsdListener } from '../src/telemetry/intake/statsd-listener';
import { bootApm, type Session } from './apm-fixtures';

/** An event datagram line with DogStatsD's UTF-8 byte lengths. */
const ev = (title: string, text: string, fields = '') => `_e{${Buffer.byteLength(title)},${Buffer.byteLength(text)}}:${title}|${text}${fields}`;

describe('DogStatsD event parser', () => {
  it('reads title and text by length and every optional field', () => {
    const p = parseStatsd(
      [
        ev('Deployed checkout 2.16.0', 'Rolled out by CI | canary first\\nAll green', '|d:1700000000|h:ci-1|k:deploy-checkout|p:low|s:Jenkins|t:success|#service:checkout,env:prod, version:2.16.0,canary|c:abc'),
        ev('Déploiement ✓', 'späť'),
        // Character instead of byte lengths, as some clients send.
        `_e{13,4}:Déploiement ✓|späť|t:bogus`,
        'checkout.orders:1|c',
      ].join('\n'),
    );
    expect(p.invalid).toBe(0);
    expect(p.events).toBe(3);
    expect(p.samples).toHaveLength(1);
    expect(p.eventItems[0]).toEqual({
      title: 'Deployed checkout 2.16.0',
      text: 'Rolled out by CI | canary first\nAll green',
      timestamp: 1_700_000_000_000,
      host: 'ci-1',
      aggregationKey: 'deploy-checkout',
      priority: 'low',
      sourceTypeName: 'Jenkins',
      alertType: 'success',
      tags: ['service:checkout', 'env:prod', 'version:2.16.0', 'canary'],
    });
    expect(p.eventItems[1]).toMatchObject({ title: 'Déploiement ✓', text: 'späť', timestamp: null, priority: 'normal', alertType: 'info', tags: [] });
    expect(p.eventItems[2]).toMatchObject({ title: 'Déploiement ✓', text: 'späť', alertType: 'info' });
  });

  it('rejects malformed events', () => {
    const p = parseStatsd(['_e{5,40}:short|text', '_e{x,1}:a|b', '_e{0,4}:|text', '_e{3,2}:abc|def'].join('\n'));
    expect(p.events).toBe(0);
    expect(p.invalid).toBe(4);
    expect(p.errors).toEqual([
      '"_e{5,40}:short|text": expected _e{<title length>,<text length>}:<title>|<text>',
      '"_e{x,1}:a|b": expected _e{<title length>,<text length>}:<title>|<text>',
      '"_e{0,4}:|text": empty event title',
      '"_e{3,2}:abc|def": expected _e{<title length>,<text length>}:<title>|<text>',
    ]);
  });

  it('maps events like the HTTP events API', () => {
    const now = 1_700_000_100_000;
    const [deploy, plain, future] = parseStatsd(
      [
        ev('Deployed checkout 2.16.0', 'CI', '|d:1700000000|h:ci-1|s:Jenkins|t:success|#service:checkout,env:prod,version:2.16.0'),
        ev('Cache flushed', ''),
        ev('Scaled web to 12 nodes', '', '|d:1800000000|#service:web'),
      ].join('\n'),
    ).eventItems;
    expect(statsdChangeEvent(deploy!, now)).toMatchObject({
      ts: 1_700_000_000_000,
      kind: 'deployment',
      title: 'Deployed checkout 2.16.0',
      service: 'checkout',
      env: 'prod',
      version: '2.16.0',
      source: 'jenkins',
      host: 'ci-1',
      alertType: 'success',
      meta: { source_type_name: 'Jenkins', intake: 'dogstatsd' },
    });
    expect(statsdChangeEvent(plain!, now)).toMatchObject({ ts: now, kind: 'custom', source: 'dogstatsd', service: null, meta: { intake: 'dogstatsd' } });
    // Future timestamps are clamped to the receive time.
    expect(statsdChangeEvent(future!, now)).toMatchObject({ ts: now, kind: 'infrastructure', service: 'web' });
  });

  it('stamps events with their receive time and caps them per window', () => {
    const agg = new StatsdAggregator({ flushMs: 10_000 }, 1_000);
    agg.add(parseStatsd(ev('Flag on', 'x')), 0, 5_000);
    agg.add(parseStatsd(Array.from({ length: 1000 }, (_, i) => ev(`e${i}`, '', '|d:1')).join('\n')), 0, 6_000);
    const f = agg.flush(11_000);
    expect(f.events).toHaveLength(1000);
    expect(f.events[0]).toMatchObject({ title: 'Flag on', timestamp: 5_000 });
    expect(f.events[1]).toMatchObject({ title: 'e0', timestamp: 1_000 });
    expect(f.droppedEvents).toBe(1);
    const next = agg.flush(21_000);
    expect(next.events).toEqual([]);
    expect(next.droppedEvents).toBe(0);
  });
});

describe('StatsD listener', () => {
  let s: Session;
  beforeAll(async () => {
    s = await bootApm();
  }, 60_000);
  afterAll(async () => s?.opsvorn.close());

  it('stores DogStatsD events as change events on flush', async () => {
    const listener = new StatsdListener(s.opsvorn.ctx, { host: '127.0.0.1', port: 0, flushMs: 10_000, relativeGauges: false, percentiles: [] });
    const at = Date.now() - 60_000;
    listener.receive(
      Buffer.from(
        [
          ev('Deployed payments 3.4.1', 'Rollout **finished**', `|d:${Math.floor(at / 1000)}|k:payments-deploy|#service:payments,env:prod,version:3.4.1`),
          ev('Feature flag new-checkout enabled', '', '|t:warning|#service:checkout'),
          'payments.charges:1|c',
        ].join('\n'),
      ),
    );
    await listener.flush();
    const list = await s.ok<ChangeEventList>('GET', `/events?from=${at - 60_000}&to=${Date.now() + 60_000}`);
    const deploy = list.events.find((e) => e.title === 'Deployed payments 3.4.1');
    expect(deploy).toMatchObject({
      kind: 'deployment',
      service: 'payments',
      env: 'prod',
      version: '3.4.1',
      source: 'dogstatsd',
      aggregationKey: 'payments-deploy',
      text: 'Rollout **finished**',
      tags: { service: 'payments', env: 'prod', version: '3.4.1' },
    });
    expect(deploy!.ts).toBe(Math.floor(at / 1000) * 1000);
    expect(list.events.find((e) => e.title === 'Feature flag new-checkout enabled')).toMatchObject({ kind: 'feature_flag', service: 'checkout', alertType: 'warning' });
    // A flush without new events writes nothing more.
    await listener.flush();
    expect((await s.ok<ChangeEventList>('GET', `/events?from=${at - 60_000}&to=${Date.now() + 60_000}`)).total).toBe(list.total);
  });
});
