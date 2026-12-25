// StatsD/DogStatsD listener configuration (environment variables).

export interface StatsdConfig {
  host: string;
  port: number;
  /** Aggregation window: metrics are flushed to storage this often. */
  flushMs: number;
  /** Etsy StatsD semantics: a gauge value with a leading +/- adjusts the current value. */
  relativeGauges: boolean;
  /** Quantiles reported as gauges for timers and histograms (0.5 → <name>.median, 0.95 → <name>.95percentile). */
  percentiles: number[];
}

const DEFAULT_PERCENTILES = [0.5, 0.95];

function parsePercentiles(raw: string | undefined): number[] {
  if (raw === undefined) return DEFAULT_PERCENTILES;
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const q = Number(part.trim());
    if (part.trim() && Number.isFinite(q) && q > 0 && q < 1) out.add(q);
  }
  return [...out].sort((a, b) => a - b).slice(0, 10);
}

/** The StatsD listener is enabled by OPSVORN_STATSD_PORT (e.g. 8125); null when disabled or invalid. */
export function statsdConfig(env: NodeJS.ProcessEnv = process.env): StatsdConfig | null {
  const raw = env.OPSVORN_STATSD_PORT?.trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const flush = Number(env.OPSVORN_STATSD_FLUSH_SECONDS);
  const relative = env.OPSVORN_STATSD_RELATIVE_GAUGES?.trim().toLowerCase();
  return {
    host: env.OPSVORN_STATSD_HOST?.trim() || '127.0.0.1',
    port,
    flushMs: Number.isFinite(flush) && flush >= 1 && flush <= 300 ? Math.round(flush * 1000) : 10_000,
    relativeGauges: !(relative === 'false' || relative === '0' || relative === 'no' || relative === 'off'),
    percentiles: parsePercentiles(env.OPSVORN_STATSD_PERCENTILES),
  };
}
