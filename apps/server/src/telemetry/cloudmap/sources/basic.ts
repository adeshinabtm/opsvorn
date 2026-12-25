// Small built-in sources: uploaded inventory fixtures (JSON in the ResourceGraph shape, for
// providers Opsvorn cannot poll yet, on-premises inventories and demos) and the databases monitored
// by Database Monitoring.
import { eq } from 'drizzle-orm';
import { cloudmapFixtures, dbmInstances } from '../../../db/schema';
import type { EdgeInput, ResourceInput } from '../../../shared/cloudmap';
import type { ResourceSource } from '../registry';
import { hostId } from './hosts';

export const fixturesSource: ResourceSource = {
  id: 'fixtures',
  label: 'Uploaded inventories',
  priority: 10,
  async collect(ctx) {
    const list = await ctx.db.select({ name: cloudmapFixtures.name, data: cloudmapFixtures.data }).from(cloudmapFixtures).where(eq(cloudmapFixtures.enabled, true)).orderBy(cloudmapFixtures.name);
    const resources: ResourceInput[] = [];
    const edges: EdgeInput[] = [];
    for (const f of list) {
      // Validated on upload, and every resource and edge is normalized again when merging.
      resources.push(...((f.data?.resources ?? []) as ResourceInput[]));
      edges.push(...((f.data?.edges ?? []) as EdgeInput[]));
    }
    return { resources, edges };
  },
};

/** db.system names used by traces (so that a monitored database merges with the one APM infers). */
const DB_SYSTEM: Record<string, string> = { postgres: 'postgresql', postgresql: 'postgresql', mysql: 'mysql', mariadb: 'mariadb', mssql: 'mssql', sqlserver: 'mssql', mongodb: 'mongodb', redis: 'redis' };

export const dbmSource: ResourceSource = {
  id: 'dbm',
  label: 'Database Monitoring',
  priority: 40,
  async collect(ctx) {
    const list = await ctx.db
      .select({
        id: dbmInstances.id,
        name: dbmInstances.name,
        engine: dbmInstances.engine,
        host: dbmInstances.host,
        port: dbmInstances.port,
        database: dbmInstances.database,
        env: dbmInstances.env,
        tags: dbmInstances.tags,
        version: dbmInstances.version,
      })
      .from(dbmInstances)
      .where(eq(dbmInstances.enabled, true));
    const resources: ResourceInput[] = [];
    const edges: EdgeInput[] = [];
    const systemOf = (engine: string) => DB_SYSTEM[engine.toLowerCase()] ?? engine.toLowerCase();
    // `postgresql:shop` is how traces name the database: give it to one instance only (a primary
    // and its replicas share the database name, and a shared alias would merge them).
    const peers = new Map<string, typeof list>();
    for (const d of list) {
      if (!d.database || /^\d+$/.test(d.database)) continue;
      const key = `${systemOf(d.engine)}:${d.database}`;
      peers.set(key, [...(peers.get(key) ?? []), d]);
    }
    const peerOwner = new Map<string, string>();
    for (const [key, members] of peers) {
      const primaries = members.filter((d) => (d.tags ?? {}).role === 'primary');
      const owner = members.length === 1 ? members[0] : primaries.length === 1 ? primaries[0] : undefined;
      if (owner) peerOwner.set(owner.id, key);
    }
    for (const d of list) {
      const system = systemOf(d.engine);
      const host = d.host.trim().toLowerCase();
      const aliases: string[] = [];
      if (host && !/^(localhost|127\.0\.0\.1|::1)$/.test(host)) aliases.push(host, `${host}:${d.port}`);
      const peer = peerOwner.get(d.id);
      if (peer) aliases.push(peer);
      const rds = /\.rds\.amazonaws\.com$/.test(host);
      const tags = { ...(d.tags ?? {}), ...(d.env ? { env: d.env } : {}) };
      resources.push({
        id: `dbm:${d.id}`,
        provider: rds ? 'aws' : 'onprem',
        type: 'dbm.instance',
        name: d.name,
        region: rds ? (host.split('.').at(-4) ?? null) : null,
        tags,
        attrs: { engine: system, host: d.host, port: d.port, database: d.database, ...(d.version ? { version: d.version } : {}) },
        aliases,
      });
      if (host) edges.push({ from: `dbm:${d.id}`, to: hostId(host), kind: 'runs_on' });
    }
    return { resources, edges };
  },
};
