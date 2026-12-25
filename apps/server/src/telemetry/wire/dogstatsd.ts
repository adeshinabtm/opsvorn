// DogStatsD over HTTP (POST /dogstatsd/v2/proxy): tracers that cannot reach a UDP port send
// newline-separated DogStatsD lines in request bodies. They join the StatsD listener's aggregation
// and flush when it runs, else a private aggregator that the wire runtime flushes.
import type { Ctx } from '../../engine/context';
import { StatsdListener, statsdListener } from '../intake/statsd-listener';
import { statsdConfig } from '../intake/statsd-config';

const proxies = new WeakMap<Ctx, StatsdListener>();

/** The private aggregator for DogStatsD over HTTP (never binds a socket). */
export function dogstatsdProxyAggregator(ctx: Ctx, create = true): StatsdListener | null {
  let p = proxies.get(ctx) ?? null;
  if (!p && create) {
    p = new StatsdListener(ctx, statsdConfig({ ...process.env, OPSVORN_STATSD_PORT: '8125' })!);
    proxies.set(ctx, p);
  }
  return p;
}

/** Aggregates one /dogstatsd/v2/proxy body. */
export function receiveDogstatsd(ctx: Ctx, body: Buffer): void {
  if (!body.length) return;
  const udp = statsdListener(ctx);
  const target = udp && udp.port !== null ? udp : dogstatsdProxyAggregator(ctx)!;
  target.receive(body);
}
