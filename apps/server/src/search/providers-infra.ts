// Search providers for infrastructure inventories: SNMP network devices, cloud resources (the cloud
// map's catalog) and fleet agents (collectors, OpAMP agents, runners, SDKs and shippers). Like
// providers-areas.ts, each reads its table with plain SQL and returns nothing while the table is absent.
import { sql } from 'drizzle-orm';
import { PROVIDER_LABELS, resourceTypeInfo } from '../shared/cloudmap';
import { FLEET_KIND_LABELS, type FleetKind } from '../shared/fleet';
import { badge, joinParts, load, strings, tagList, whereOf, type AreaUuidSource } from './area-kit';
import { query, tableExists, toDate } from './db';
import { countToken, tableProvider } from './providers';
import { ownersFromTags } from './teams';
import type { BadgeTone, SearchProvider } from './types';

type Tags = Record<string, string> | null;

const objectTags = (v: unknown): Tags => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : null);
const ownersOf = (tags: unknown, team?: string | null) => [...new Set([...ownersFromTags(objectTags(tags)), ...(team ? ownersFromTags({ team }) : [])])];

// ----------------------------------------------------------------------------------- network devices

interface DeviceRow {
  id: string;
  name: string;
  host: string;
  vendor: string | null;
  sys_name: string | null;
  sys_descr: string | null;
  sys_location: string | null;
  status: string;
  enabled: boolean;
  tags: unknown;
  changed: unknown;
}

const DEVICE_STATUS: Record<string, BadgeTone> = { up: 'ok', warning: 'warn', down: 'error', pending: 'neutral', paused: 'neutral' };

const deviceProvider = tableProvider<DeviceRow>({
  type: 'network_device',
  label: 'Network devices',
  icon: 'router',
  weight: 0.8,
  changeToken: countToken('network_devices'),
  description: 'Routers, switches, firewalls and other devices polled over SNMP',
  load(ctx, o) {
    const changed = sql`greatest(updated_at, coalesce(last_change_at, updated_at))`;
    return load<DeviceRow>(
      ctx,
      'network_devices',
      () => sql`select id::text as id, name, host, vendor, sys_name, sys_descr, sys_location, status, enabled, tags, ${changed} as changed from network_devices
        ${whereOf(o, changed, [sql`name`, sql`host`, sql`coalesce(vendor, '')`, sql`coalesce(sys_name, '')`, sql`coalesce(sys_location, '')`, sql`tags::text`])}
        order by ${changed} desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((d) => {
      const status = d.enabled ? d.status : 'paused';
      return {
        id: d.id,
        title: d.name,
        subtitle: joinParts('Network device', d.vendor, d.host, d.sys_location),
        url: `/network/devices/${d.id}`,
        keywords: [d.host, d.sys_name ?? '', d.vendor ?? '', d.sys_location ?? '', ...tagList(d.tags), 'network', 'device', 'snmp'],
        updatedAt: toDate(d.changed),
        badges: [badge(status, DEVICE_STATUS[status] ?? 'neutral')],
        owners: ownersOf(d.tags),
        boost: status === 'down' ? 0.05 : status === 'warning' ? 0.03 : 0,
      };
    });
  },
});

// ----------------------------------------------------------------------------------- cloud resources

interface ResourceRow {
  id: string;
  provider: string;
  type: string;
  name: string;
  account: string | null;
  region: string | null;
  cluster: string | null;
  namespace: string | null;
  service: string | null;
  owner: string | null;
  tags: unknown;
  aliases: unknown;
  changed_at: unknown;
}

const resourceProvider = tableProvider<ResourceRow>({
  type: 'cloud_resource',
  label: 'Cloud resources',
  icon: 'box',
  weight: 0.6,
  // Deleting a resource only stamps deleted_at, so the live count and the latest deletion both count.
  async changeToken(ctx) {
    if (!(await tableExists(ctx, 'cloud_resources'))) return 'absent';
    const [row] = await query<{ t: string }>(
      ctx,
      sql`select count(*) filter (where deleted_at is null)::text || ':' || coalesce(max(deleted_at)::text, '') as t from cloud_resources`,
    );
    return row?.t ?? '0:';
  },
  description: 'Instances, buckets, databases, load balancers and other resources on the cloud map',
  load(ctx, o) {
    return load<ResourceRow>(
      ctx,
      'cloud_resources',
      () => sql`select id, provider, type, name, account, region, cluster, namespace, service, owner, tags, aliases, changed_at from cloud_resources
        ${whereOf(
          o,
          sql`changed_at`,
          [sql`name`, sql`id`, sql`type`, sql`coalesce(account, '')`, sql`coalesce(region, '')`, sql`coalesce(service, '')`, sql`aliases::text`, sql`tags::text`],
          [sql`deleted_at is null`],
        )}
        order by changed_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((r) => ({
      id: r.id,
      title: r.name,
      subtitle: joinParts(resourceTypeInfo(r.type).label, PROVIDER_LABELS[r.provider] ?? r.provider, r.account, r.region, r.cluster && (r.namespace ? `${r.cluster}/${r.namespace}` : r.cluster)),
      url: `/cloud-map/catalog?resource=${encodeURIComponent(r.id)}`,
      keywords: [r.id, r.type, r.provider, r.service ?? '', ...strings(r.aliases), ...tagList(r.tags), 'resource'],
      updatedAt: toDate(r.changed_at),
      owners: ownersOf(r.tags, r.owner),
    }));
  },
});

// -------------------------------------------------------------------------------------- fleet agents

interface AgentRow {
  id: string;
  key: string;
  kind: string;
  name: string;
  version: string | null;
  host: string | null;
  os: string | null;
  env: string | null;
  service: string | null;
  tags: unknown;
  health_state: string;
  changed: unknown;
}

const HEALTH_TONE: Record<string, BadgeTone> = { healthy: 'ok', degraded: 'warn', silent: 'warn', unhealthy: 'error', disconnected: 'error' };

const agentProvider = tableProvider<AgentRow>({
  type: 'fleet_agent',
  label: 'Fleet agents',
  icon: 'radio-tower',
  weight: 0.65,
  changeToken: countToken('fleet_agents'),
  description: 'OpenTelemetry collectors, OpAMP agents, synthetic runners, SDKs and log shippers',
  load(ctx, o) {
    const changed = sql`greatest(updated_at, coalesce(health_changed_at, updated_at))`;
    return load<AgentRow>(
      ctx,
      'fleet_agents',
      () => sql`select id::text as id, key, kind, name, version, host, os, env, service, tags, health_state, ${changed} as changed from fleet_agents
        ${whereOf(o, changed, [sql`name`, sql`key`, sql`kind`, sql`coalesce(host, '')`, sql`coalesce(service, '')`, sql`coalesce(env, '')`, sql`tags::text`])}
        order by ${changed} desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((a) => {
      const tone = HEALTH_TONE[a.health_state];
      return {
        id: a.id,
        title: a.name,
        subtitle: joinParts(FLEET_KIND_LABELS[a.kind as FleetKind] ?? a.kind, a.version && `v${a.version.replace(/^v/, '')}`, a.host, a.env),
        url: `/fleet/inventory?agent=${a.id}`,
        keywords: [a.key, a.kind, a.host ?? '', a.os ?? '', a.service ?? '', a.env ?? '', ...tagList(a.tags), 'agent', 'fleet'],
        updatedAt: toDate(a.changed),
        badges: tone ? [badge(a.health_state, tone)] : [],
        owners: ownersOf(a.tags),
        boost: tone === 'error' ? 0.03 : 0,
      };
    });
  },
});

// -------------------------------------------------------------------------------------- registration

export const INFRA_UUID_SOURCES: AreaUuidSource[] = [
  {
    type: 'network_device',
    table: 'network_devices',
    label: 'Network device',
    icon: 'router',
    select: (id) => sql`select 'network_device' as type, id::text as id, name as title, null as extra from network_devices where id = ${id}::uuid`,
    url: (r) => `/network/devices/${r.id}`,
  },
  {
    type: 'fleet_agent',
    table: 'fleet_agents',
    label: 'Fleet agent',
    icon: 'radio-tower',
    select: (id) => sql`select 'fleet_agent' as type, id::text as id, name as title, null as extra from fleet_agents where id = ${id}::uuid`,
    url: (r) => `/fleet/inventory?agent=${r.id}`,
  },
];

export const INFRA_PROVIDERS: SearchProvider[] = [deviceProvider, resourceProvider, agentProvider];
