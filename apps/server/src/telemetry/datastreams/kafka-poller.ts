// The dsm.kafka loop: polls the Kafka clusters configured in Data Streams setup for high watermarks and
// committed offsets and writes them as backlog points (source 'poller'). Consumer lag, lag in seconds
// and lag monitors then work without instrumenting the consumers or running a separate exporter.
import { asc, eq } from 'drizzle-orm';
import { dsmKafkaClusters } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { fetchKafkaLag, kafkaBacklogPoints, kafkaLag, parseBrokers } from './kafka';
import { writeBacklog } from './write';

export type KafkaCluster = typeof dsmKafkaClusters.$inferSelect;

export interface KafkaPollResult {
  ok: boolean;
  topics: number;
  partitions: number;
  groups: number;
  /** Backlog rows written. */
  points: number;
  /** Offsets behind per group and topic (summed over partitions), largest first. */
  lag: Array<{ group: string; topic: string; lag: number }>;
  errors: string[];
  durationMs: number;
}

const MAX_ERROR_CHARS = 2000;
/** Clusters polled at the same time by one loop run. */
const CONCURRENCY = 4;

/** Polls one cluster and records the outcome on it. Never throws: failures end up in `errors` and lastError. */
export async function pollKafkaCluster(ctx: Pick<Ctx, 'db'>, cluster: KafkaCluster, now = Date.now()): Promise<KafkaPollResult> {
  const started = Date.now();
  const result: KafkaPollResult = { ok: false, topics: 0, partitions: 0, groups: 0, points: 0, lag: [], errors: [], durationMs: 0 };
  try {
    const snapshot = await fetchKafkaLag({ brokers: parseBrokers(cluster.brokers), groups: cluster.groups, topics: cluster.topics });
    result.errors.push(...snapshot.errors);
    for (const group of cluster.groups) {
      if (!snapshot.committed.some((c) => c.group === group) && !snapshot.errors.some((e) => e.startsWith(`group ${group}:`) || e.startsWith(`group ${group},`))) {
        result.errors.push(`group ${group}: no committed offsets${cluster.topics.length ? ' on the listed topics' : ''}`);
      }
    }
    result.points = await writeBacklog(ctx.db, kafkaBacklogPoints(snapshot, cluster.env), 'poller');
    result.topics = new Set(snapshot.highWatermarks.map((h) => h.topic)).size;
    result.partitions = snapshot.highWatermarks.length;
    result.groups = new Set(snapshot.committed.map((c) => c.group)).size;
    const byTopic = new Map<string, { group: string; topic: string; lag: number }>();
    for (const l of kafkaLag(snapshot)) {
      const key = `${l.group}\u0000${l.topic}`;
      const cur = byTopic.get(key) ?? byTopic.set(key, { group: l.group, topic: l.topic, lag: 0 }).get(key)!;
      cur.lag += l.lag;
    }
    result.lag = [...byTopic.values()].sort((a, b) => b.lag - a.lag || a.group.localeCompare(b.group) || a.topic.localeCompare(b.topic));
  } catch (err) {
    result.errors.push(errorMessage(err));
  }
  result.ok = result.errors.length === 0;
  result.durationMs = Date.now() - started;
  const lastError = result.errors.length ? result.errors.join('; ').slice(0, MAX_ERROR_CHARS) : null;
  try {
    await ctx.db.update(dsmKafkaClusters).set({ lastPollAt: new Date(now), lastError }).where(eq(dsmKafkaClusters.id, cluster.id));
  } catch (err) {
    result.errors.push(`saving the poll status: ${errorMessage(err)}`);
    result.ok = false;
  }
  return result;
}

/** Polls the enabled clusters whose interval has passed; returns how many were polled. */
export async function pollKafkaClusters(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<number> {
  const clusters = await ctx.db.select().from(dsmKafkaClusters).where(eq(dsmKafkaClusters.enabled, true)).orderBy(asc(dsmKafkaClusters.createdAt));
  // A second of slack so a 30 s interval is not pushed to 40 s by the 10 s loop.
  const due = clusters.filter((c) => !c.lastPollAt || c.lastPollAt.getTime() + c.intervalSeconds * 1000 <= now + 1000);
  for (let i = 0; i < due.length; i += CONCURRENCY) {
    await Promise.all(due.slice(i, i + CONCURRENCY).map((c) => pollKafkaCluster(ctx, c, now)));
  }
  return due.length;
}
