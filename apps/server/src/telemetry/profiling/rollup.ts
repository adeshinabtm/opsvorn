// Hourly rollups: once an hour is over, its raw profiles are merged per (service, type, env, version,
// host) into profile_rollups, so long time ranges read one row per hour and series instead of one per
// upload. Raw rows stay (flagged rolled_up) for tag/upload filters, partial hours and downloads until
// retention deletes them. Late uploads for a rolled-up hour are merged into the existing row.
import { sql } from 'drizzle-orm';
import { profileRollups } from '../../db/schema';
import { num, type MetricsDb } from '../metrics/db';
import { decodeInto, encodeMap } from './codec';

const HOUR = 3_600_000;
/** An hour is rolled up this long after it ended (uploads cover the minute before they are sent). */
export const ROLLUP_DELAY_MS = 5 * 60_000;
const BATCH = 500;
/** One run keeps taking batches for at most this long; the rest waits for the next run. */
const RUN_BUDGET_MS = 5_000;
const MAX_BATCHES = 100;

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

function bytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string' && v.startsWith('\\x')) return Buffer.from(v.slice(2), 'hex');
  return new Uint8Array(0);
}

interface Group {
  service: string;
  type: string;
  bucket: number;
  env: string;
  version: string;
  host: string;
  unit: string;
  profiles: number;
  total: number;
  durationMs: number;
  values: Map<number, number>;
}

export interface RollupResult {
  /** Raw profiles merged. */
  profiles: number;
  /** Rollup rows written. */
  buckets: number;
}

const groupKey = (g: Pick<Group, 'service' | 'type' | 'bucket' | 'env' | 'version' | 'host'>) =>
  `${g.service}\u0000${g.type}\u0000${g.bucket}\u0000${g.env}\u0000${g.version}\u0000${g.host}`;

/** Merges one batch of raw profiles from hours ending before `cut`; returns how many it took. */
async function rollupBatch(ctx: MetricsDb, cut: number, out: RollupResult): Promise<number> {
  return ctx.db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      select id, service, type, env, version, host, unit, total::float8 as total, duration_ms::float8 as d, data,
        (floor(extract(epoch from start)::float8 * 1000 / ${HOUR}::float8) * ${HOUR}::float8) as b
      from profiles where not rolled_up and start < ${at(cut)}
      order by start limit ${BATCH}`);
    const raw = ((res as { rows?: unknown[] }).rows ?? []) as Array<{
      id: unknown;
      service: string;
      type: string;
      env: string;
      version: string;
      host: string;
      unit: string;
      total: unknown;
      d: unknown;
      data: unknown;
      b: unknown;
    }>;
    if (!raw.length) return 0;
    const groups = new Map<string, Group>();
    for (const r of raw) {
      const g0 = { service: r.service, type: r.type, bucket: num(r.b), env: r.env, version: r.version, host: r.host };
      const key = groupKey(g0);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { ...g0, unit: r.unit, profiles: 0, total: 0, durationMs: 0, values: new Map() }));
      decodeInto(bytes(r.data), g.values);
      g.profiles++;
      g.total += num(r.total);
      g.durationMs += num(r.d);
    }
    const list = [...groups.values()];
    const existing = await tx.execute(sql`
      select service, type, (extract(epoch from bucket) * 1000)::float8 as b, env, version, host, profiles, total::float8 as total,
        duration_ms::float8 as d, data
      from profile_rollups
      where (service, type, bucket, env, version, host) in (${sql.join(
        list.map((g) => sql`(${g.service}, ${g.type}, ${at(g.bucket)}, ${g.env}, ${g.version}, ${g.host})`),
        sql`, `,
      )})`);
    for (const r of ((existing as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>) {
      const g = groups.get(
        groupKey({ service: String(r.service), type: String(r.type), bucket: num(r.b), env: String(r.env), version: String(r.version), host: String(r.host) }),
      );
      if (!g) continue;
      decodeInto(bytes(r.data), g.values);
      g.profiles += num(r.profiles);
      g.total += num(r.total);
      g.durationMs += num(r.d);
    }
    for (const g of list) {
      await tx
        .insert(profileRollups)
        .values({
          service: g.service,
          type: g.type,
          bucket: new Date(g.bucket),
          env: g.env,
          version: g.version,
          host: g.host,
          unit: g.unit,
          profiles: g.profiles,
          total: g.total,
          durationMs: g.durationMs,
          data: Buffer.from(encodeMap(g.values)),
        })
        .onConflictDoUpdate({
          target: [profileRollups.service, profileRollups.type, profileRollups.bucket, profileRollups.env, profileRollups.version, profileRollups.host],
          set: {
            profiles: sql`excluded.profiles`,
            total: sql`excluded.total`,
            durationMs: sql`excluded.duration_ms`,
            data: sql`excluded.data`,
          },
        });
    }
    const ids = raw.map((r) => num(r.id)).join(',');
    await tx.execute(sql`update profiles set rolled_up = true where id = any(string_to_array(${ids}, ',')::bigint[])`);
    out.profiles += raw.length;
    out.buckets += list.length;
    return raw.length;
  });
}

/** Rolls up the raw profiles of every hour that ended at least ROLLUP_DELAY_MS ago. */
export async function rollupProfiles(ctx: MetricsDb, now = Date.now()): Promise<RollupResult> {
  const cut = Math.floor((now - ROLLUP_DELAY_MS) / HOUR) * HOUR;
  const out: RollupResult = { profiles: 0, buckets: 0 };
  const started = Date.now();
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await rollupBatch(ctx, cut, out);
    if (n < BATCH || Date.now() - started > RUN_BUDGET_MS) break;
  }
  return out;
}
