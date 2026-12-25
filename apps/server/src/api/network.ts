import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import {
  COLLECTOR_KINDS,
  ENDPOINT_KINDS,
  FLOW_GROUP_LABELS,
  IP_PROTOCOLS,
  TRAP_SEVERITIES,
  type DeviceStatus,
  type FlowFilters,
  type FlowGroupBy,
  type TrapSeverity,
} from '../shared/network';
import { flowAggregator } from '../telemetry/network/aggregate';
import { decodeBody, intakeLimits, isJsonType, mediaType, parseJsonBody, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { createDevice, deleteDevice, deviceDetail, listDevices, pollDevice, setInterfaceAlerting, testDevice, updateDevice } from '../telemetry/network/devices';
import { addDiscovered, getDiscovery, listDiscoveries, startDiscovery } from '../telemetry/network/discovery';
import { createEndpoint, deleteEndpoint, listEndpoints, MAX_ENDPOINTS_PER_SOURCE, replaceEndpoints, updateEndpoint } from '../telemetry/network/endpoints';
import { normalizeIp } from '../telemetry/network/ip';
import type { FlowRecord } from '../telemetry/network/netflow';
import { createPathTest, deletePathTest, isValidTarget, listPathTests, pathTestDetail, runPathTest, updatePathTest } from '../telemetry/network/paths';
import { DEVICE_PROFILES, profileInfo } from '../telemetry/network/profiles';
import {
  collectorStatus,
  dnsOverview,
  flowFacets,
  flowIpDetail,
  flowSeries,
  listExporters,
  listTraps,
  networkMap,
  networkSummary,
  renameExporter,
  topFlows,
  type FlowRange,
} from '../telemetry/network/queries';
import { syncNetworkCollectors } from '../telemetry/network/runtime';
import { loadNetworkSettings, networkEnv, networkSettingsView, updateNetworkSettings } from '../telemetry/network/settings';
import { audit, clampInt, parse, pid, zId, zSeverity, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_RANGE = 400 * DAY;
/** Records accepted per JSON intake request. */
const MAX_INTAKE_FLOWS = 50_000;

const zTime = z.union([z.number(), z.string().trim().min(1)]).transform((v, c) => {
  const n = typeof v === 'number' ? v : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) {
    c.addIssue({ code: 'custom', message: 'Expected epoch milliseconds or an ISO timestamp' });
    return z.NEVER;
  }
  return n;
});

const rangeQuery = z.object({ from: zTime.optional(), to: zTime.optional() });

/** `from`/`to` (epoch ms or ISO); the last hour by default. */
function rangeOf(raw: unknown, defMs = HOUR): FlowRange {
  const q = parse(rangeQuery, raw);
  const to = Math.round(q.to ?? Date.now());
  const from = Math.round(q.from ?? to - defMs);
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) throw badRequest('The time range is at most 400 days');
  return { from, to };
}

const PROTOCOL_BY_NAME = new Map(Object.entries(IP_PROTOCOLS).map(([n, name]) => [name, Number(n)]));

const zProtocol = z.union([z.number(), z.string().trim().min(1)]).transform((v, c) => {
  const n = typeof v === 'number' ? v : /^\d+$/.test(v) ? Number(v) : PROTOCOL_BY_NAME.get(v.toLowerCase());
  if (n === undefined || !Number.isInteger(n) || n < 0 || n > 255) {
    c.addIssue({ code: 'custom', message: 'Expected an IP protocol number or name (tcp, udp, icmp…)' });
    return z.NEVER;
  }
  return n;
});

const zIp = z
  .string()
  .trim()
  .max(64)
  .transform((v, c) => {
    const ip = normalizeIp(v);
    if (!ip) {
      c.addIssue({ code: 'custom', message: `"${v}" is not an IP address` });
      return z.NEVER;
    }
    return ip;
  });

const filterQuery = z.object({
  ip: zIp.optional(),
  srcIp: zIp.optional(),
  dstIp: zIp.optional(),
  port: z.coerce.number().int().min(0).max(65535).optional(),
  protocol: zProtocol.optional(),
  exporter: zIp.optional(),
  service: z.string().trim().min(1).max(200).optional(),
  direction: z.enum(['internal', 'inbound', 'outbound', 'external']).optional(),
  q: z.string().trim().max(200).optional(),
});

function filtersOf(raw: unknown): FlowFilters {
  const f = parse(filterQuery, raw);
  const out: FlowFilters = {};
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') (out as Record<string, unknown>)[k] = v;
  return out;
}

const GROUP_BYS = Object.keys(FLOW_GROUP_LABELS) as [FlowGroupBy, ...FlowGroupBy[]];

const topQuery = z.object({
  groupBy: z.enum(GROUP_BYS).default('conversation'),
  limit: z.string().optional(),
});

const seriesQuery = z.object({
  groupBy: z.enum(GROUP_BYS).default('src'),
  metric: z.enum(['bps', 'pps', 'bytes', 'packets', 'flows']).default('bps'),
  limit: z.string().optional(),
});

const mapQuery = z.object({ level: z.enum(['service', 'host', 'ip']).default('service'), limit: z.string().optional() });

const zTags = z.record(z.string().max(100), z.string().max(500)).refine((t) => Object.keys(t).length <= 50, 'At most 50 tags');

const zHost = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine((v) => isValidTarget(v), 'Expected a hostname or an IP address');

/** Private location it is reached from; null: from Opsvorn. */
const zLocation = z.string().max(100).nullish();

const deviceBody = z.object({
  name: z.string().trim().min(1).max(200),
  host: zHost,
  port: z.number().int().min(1).max(65535).optional(),
  locationId: zLocation,
  version: z.enum(['1', '2c']).optional(),
  community: z.string().max(256).optional(),
  profile: z.string().max(100).optional(),
  intervalSeconds: z.number().int().min(10).max(86_400).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).optional(),
  retries: z.number().int().min(0).max(5).optional(),
  enabled: z.boolean().optional(),
  tags: zTags.optional(),
  serviceId: zId.nullish(),
  severity: zSeverity.optional(),
  alertInterfaces: z.boolean().optional(),
});

const deviceTestBody = deviceBody.pick({ host: true, port: true, locationId: true, version: true, community: true, profile: true, timeoutMs: true, retries: true }).extend({
  deviceId: zId.optional(),
});

const deviceListQuery = z.object({ q: z.string().trim().max(200).optional(), status: z.string().max(100).optional() });
const DEVICE_STATUSES: DeviceStatus[] = ['pending', 'up', 'warning', 'down', 'paused'];

const interfaceParams = z.object({ id: zId, ifIndex: z.coerce.number().int().min(0).max(2 ** 31) });

const trapQuery = z.object({
  severity: z.string().max(100).optional(),
  deviceId: zId.optional(),
  sourceIp: zIp.optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.string().optional(),
});

const discoveryBody = z.object({
  cidr: z.string().trim().min(1).max(64),
  port: z.number().int().min(1).max(65535).optional(),
  community: z.string().max(256).optional(),
  locationId: zLocation,
});

const addDiscoveredBody = z.object({
  picks: z
    .array(z.object({ ip: z.string().trim().min(1).max(64), name: z.string().trim().max(200).optional() }))
    .min(1)
    .max(1024),
  intervalSeconds: z.number().int().min(10).max(86_400).optional(),
  serviceId: zId.nullish(),
  tags: zTags.optional(),
});

const pathBody = z.object({
  name: z.string().trim().min(1).max(200),
  target: zHost,
  locationId: zLocation,
  maxHops: z.number().int().min(1).max(64).optional(),
  intervalSeconds: z.number().int().min(60).max(86_400).optional(),
  enabled: z.boolean().optional(),
  tags: zTags.optional(),
  serviceId: zId.nullish(),
  severity: zSeverity.optional(),
});

const endpointBody = z.object({
  cidr: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(ENDPOINT_KINDS as [string, ...string[]]).optional(),
  service: z.string().trim().max(200).nullish(),
  tags: zTags.optional(),
});

const endpointListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  source: z.string().trim().max(64).optional(),
  kind: z.string().trim().max(32).optional(),
  limit: z.string().optional(),
});

const sourceParams = z.object({ source: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/, 'Invalid source name') });

const exporterParams = z.object({ ip: zIp });
const exporterBody = z.object({ name: z.string().trim().max(200).nullable() });

const collectorPatch = z.object({ enabled: z.boolean().optional(), port: z.number().int().min(0).max(65535).optional() });

const settingsBody = z.object({
  listenHost: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((v) => !!normalizeIp(v), 'Expected an IP address to listen on')
    .optional(),
  collectors: z.object(Object.fromEntries(COLLECTOR_KINDS.map((k) => [k, collectorPatch.optional()]))).optional(),
  // The mask keeps the stored community at its position and an empty string drops it, so a client
  // replacing a full list sends up to 20 placeholders plus 20 new values (at most 20 are kept).
  trapCommunities: z.array(z.string().max(256)).max(40).optional(),
  trapEvents: z.enum(['critical', 'warning', 'ok', 'none']).optional(),
  reverseDns: z.boolean().optional(),
  topConversations: z.number().int().min(100).max(100_000).optional(),
  retention: z
    .object({
      flowsMinuteHours: z.number().int().min(2).max(24 * 14).optional(),
      flowsHourlyDays: z.number().int().min(1).max(400).optional(),
      trapsDays: z.number().int().min(1).max(400).optional(),
      pathRunsDays: z.number().int().min(1).max(400).optional(),
    })
    .optional(),
});

/** "critical,warning" → ['critical', 'warning']; unknown values are a 400. */
function listOf<T extends string>(raw: string | undefined, allowed: readonly T[], what: string): T[] | undefined {
  if (!raw?.trim()) return undefined;
  const out: T[] = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!s) continue;
    if (!(allowed as readonly string[]).includes(s)) throw badRequest(`Unknown ${what} "${s}" (expected ${allowed.join(', ')})`);
    if (!out.includes(s as T)) out.push(s as T);
  }
  return out.length ? out : undefined;
}

/**
 * Network monitoring under /api/v1/network. Reads: viewer; devices, paths, endpoints and exporter
 * names: responder; collector settings and discovery scans: admin.
 */
export const networkRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ overview & settings

  app.get('/network/summary', viewer, async (req) => networkSummary(ctx, rangeOf(req.query)));

  app.get('/network/collectors', viewer, async () => collectorStatus(ctx));

  app.get('/network/settings', viewer, async () => networkSettingsView(await loadNetworkSettings(ctx), networkEnv()));

  app.put('/network/settings', admin, async (req) => {
    const body = parse(settingsBody, req.body);
    const next = await updateNetworkSettings(ctx, body);
    // This instance re-binds now; the others pick the change up within 30 seconds.
    await syncNetworkCollectors(ctx);
    await audit(ctx, req, 'update', 'network_settings', null, {
      collectors: Object.fromEntries(COLLECTOR_KINDS.map((k) => [k, next.collectors[k]])),
      trapCommunities: next.trapCommunities.length,
    });
    return { ...networkSettingsView(next, networkEnv()), collectors: await collectorStatus(ctx) };
  });

  // ------------------------------------------------------------ flows

  app.get('/network/flows/top', viewer, async (req) => {
    const q = parse(topQuery, req.query);
    return topFlows(ctx, { ...rangeOf(req.query), filters: filtersOf(req.query), groupBy: q.groupBy, limit: clampInt(q.limit, 25, 1, 500) });
  });

  app.get('/network/flows/series', viewer, async (req) => {
    const q = parse(seriesQuery, req.query);
    return flowSeries(ctx, { ...rangeOf(req.query), filters: filtersOf(req.query), groupBy: q.groupBy, metric: q.metric, limit: clampInt(q.limit, 8, 1, 20) });
  });

  app.get('/network/flows/facets', viewer, async (req) => flowFacets(ctx, rangeOf(req.query)));

  app.get('/network/flows/ip/:ip', viewer, async (req) => {
    const { ip } = parse(exporterParams, req.params);
    return flowIpDetail(ctx, ip, rangeOf(req.query));
  });

  app.get('/network/map', viewer, async (req) => {
    const q = parse(mapQuery, req.query);
    return networkMap(ctx, { ...rangeOf(req.query), filters: filtersOf(req.query), level: q.level, limit: clampInt(q.limit, 60, 5, 300) });
  });

  app.get('/network/dns', viewer, async (req) => dnsOverview(ctx, rangeOf(req.query), clampInt((req.query as { limit?: string }).limit, 25, 1, 200)));

  app.get('/network/exporters', viewer, async () => listExporters(ctx));

  app.patch('/network/exporters/:ip', responder, async (req) => {
    const { ip } = parse(exporterParams, req.params);
    const { name } = parse(exporterBody, req.body);
    const exporter = await renameExporter(ctx, ip, name || null);
    await audit(ctx, req, 'rename', 'network_exporter', ip, { name: name || null });
    return exporter;
  });

  // ------------------------------------------------------------ devices

  app.get('/network/profiles', viewer, async () => DEVICE_PROFILES.map(profileInfo));

  app.get('/network/devices', viewer, async (req) => {
    const q = parse(deviceListQuery, req.query);
    return listDevices(ctx, { q: q.q || undefined, status: listOf(q.status, DEVICE_STATUSES, 'status') });
  });

  const detailOr404 = async (id: string) => {
    const found = await deviceDetail(ctx, id);
    if (!found) throw notFound('Device');
    return found;
  };

  app.get('/network/devices/:id', viewer, async (req) => detailOr404(pid(req)));

  app.post('/network/devices', responder, async (req, reply) => {
    const body = parse(deviceBody, req.body);
    const device = await createDevice(ctx, body);
    await audit(ctx, req, 'create', 'network_device', device.id, { name: device.name, host: device.host });
    return reply.code(201).send(device);
  });

  app.post('/network/devices/test', responder, async (req) => testDevice(ctx, parse(deviceTestBody, req.body)));

  app.patch('/network/devices/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(deviceBody.partial(), req.body);
    const device = await updateDevice(ctx, id, body);
    const { community: _secret, ...changed } = body;
    await audit(ctx, req, 'update', 'network_device', id, { ...changed, ...(body.community !== undefined ? { community: '(changed)' } : {}) });
    return device;
  });

  app.delete('/network/devices/:id', responder, async (req) => {
    const id = pid(req);
    await deleteDevice(ctx, id);
    await audit(ctx, req, 'delete', 'network_device', id);
    return { ok: true };
  });

  app.post('/network/devices/:id/poll', responder, async (req) => {
    const id = pid(req);
    await detailOr404(id);
    const outcome = await pollDevice(ctx, id);
    return { outcome, device: await detailOr404(id) };
  });

  app.patch('/network/devices/:id/interfaces/:ifIndex', responder, async (req) => {
    const { id, ifIndex } = parse(interfaceParams, req.params);
    const { alerting } = parse(z.object({ alerting: z.boolean() }), req.body);
    const iface = await setInterfaceAlerting(ctx, id, ifIndex, alerting);
    await audit(ctx, req, alerting ? 'enable_alerts' : 'disable_alerts', 'network_interface', `${id}:${ifIndex}`);
    return iface;
  });

  // ------------------------------------------------------------ traps

  app.get('/network/traps', viewer, async (req) => {
    const q = parse(trapQuery, req.query);
    return listTraps(ctx, {
      ...rangeOf(req.query, DAY),
      severity: listOf<TrapSeverity>(q.severity, TRAP_SEVERITIES, 'severity'),
      deviceId: q.deviceId,
      sourceIp: q.sourceIp,
      q: q.q || undefined,
      limit: clampInt(q.limit, 200, 1, 1000),
    });
  });

  // ------------------------------------------------------------ discovery

  app.get('/network/discoveries', viewer, async () => listDiscoveries(ctx));

  app.get('/network/discoveries/:id', viewer, async (req) => {
    const found = await getDiscovery(ctx, pid(req));
    if (!found) throw notFound('Discovery');
    return found;
  });

  app.post('/network/discoveries', admin, async (req, reply) => {
    const body = parse(discoveryBody, req.body);
    const discovery = await startDiscovery(ctx, body, req.user?.name ?? null);
    await audit(ctx, req, 'scan', 'network_discovery', discovery.id, { cidr: discovery.cidr, port: discovery.port });
    return reply.code(202).send(discovery);
  });

  app.post('/network/discoveries/:id/add', responder, async (req) => {
    const id = pid(req);
    const body = parse(addDiscoveredBody, req.body);
    const devices = await addDiscovered(ctx, id, body.picks, { intervalSeconds: body.intervalSeconds, serviceId: body.serviceId ?? null, tags: body.tags });
    await audit(ctx, req, 'add_devices', 'network_discovery', id, { devices: devices.map((d) => d.name) });
    return { devices, discovery: await getDiscovery(ctx, id) };
  });

  // ------------------------------------------------------------ path tests

  app.get('/network/paths', viewer, async () => listPathTests(ctx));

  const pathOr404 = async (id: string, limit?: number) => {
    const found = await pathTestDetail(ctx, id, limit);
    if (!found) throw notFound('Path test');
    return found;
  };

  app.get('/network/paths/:id', viewer, async (req) => pathOr404(pid(req), clampInt((req.query as { limit?: string }).limit, 100, 1, 500)));

  app.post('/network/paths', responder, async (req, reply) => {
    const test = await createPathTest(ctx, parse(pathBody, req.body));
    await audit(ctx, req, 'create', 'network_path_test', test.id, { name: test.name, target: test.target });
    return reply.code(201).send(test);
  });

  app.patch('/network/paths/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(pathBody.partial(), req.body);
    const test = await updatePathTest(ctx, id, body);
    await audit(ctx, req, 'update', 'network_path_test', id, body);
    return test;
  });

  app.delete('/network/paths/:id', responder, async (req) => {
    const id = pid(req);
    await deletePathTest(ctx, id);
    await audit(ctx, req, 'delete', 'network_path_test', id);
    return { ok: true };
  });

  app.post('/network/paths/:id/run', responder, async (req) => {
    const id = pid(req);
    await pathOr404(id, 1);
    const run = await runPathTest(ctx, id);
    return { run, test: await pathOr404(id) };
  });

  // ------------------------------------------------------------ endpoint labels

  app.get('/network/endpoints', viewer, async (req) => {
    const q = parse(endpointListQuery, req.query);
    return listEndpoints(ctx, { q: q.q || undefined, source: q.source || undefined, kind: q.kind || undefined, limit: clampInt(q.limit, 5000, 1, MAX_ENDPOINTS_PER_SOURCE) });
  });

  app.post('/network/endpoints', responder, async (req, reply) => {
    const body = parse(endpointBody, req.body);
    const endpoint = await createEndpoint(ctx, { ...body, kind: body.kind as never, service: body.service || null });
    await audit(ctx, req, 'create', 'network_endpoint', endpoint.id, { cidr: endpoint.cidr, name: endpoint.name });
    return reply.code(201).send(endpoint);
  });

  app.patch('/network/endpoints/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(endpointBody.partial(), req.body);
    const endpoint = await updateEndpoint(ctx, id, { ...body, kind: body.kind as never, service: body.service === undefined ? undefined : body.service || null });
    await audit(ctx, req, 'update', 'network_endpoint', id, body);
    return endpoint;
  });

  app.delete('/network/endpoints/:id', responder, async (req) => {
    const id = pid(req);
    await deleteEndpoint(ctx, id);
    await audit(ctx, req, 'delete', 'network_endpoint', id);
    return { ok: true };
  });

  /** Replaces every label owned by a source (an IPAM export, a Kubernetes sync script…). */
  app.put('/network/endpoints/sources/:source', responder, async (req) => {
    const { source } = parse(sourceParams, req.params);
    const { endpoints } = parse(z.object({ endpoints: z.array(endpointBody).max(MAX_ENDPOINTS_PER_SOURCE) }), req.body);
    const result = await replaceEndpoints(
      ctx,
      source,
      endpoints.map((e) => ({ ...e, kind: e.kind as never, service: e.service || null })),
    );
    await audit(ctx, req, 'sync', 'network_endpoints', source, result);
    return result;
  });
};

const intakeRecord = z.object({
  src: z.string().trim().min(1).max(64),
  dst: z.string().trim().min(1).max(64),
  srcPort: z.number().int().min(0).max(65535).default(0),
  dstPort: z.number().int().min(0).max(65535).default(0),
  protocol: zProtocol.default(6),
  bytes: z.number().min(0).max(1e15),
  packets: z.number().min(0).max(1e13).default(0),
  flows: z.number().int().min(0).max(1e9).default(1),
  tcpFlags: z.number().int().min(0).max(255).default(0),
});

const intakeBody = z.object({
  /** Address of the host or router that observed the flows (the request's source address by default). */
  exporter: z.string().trim().max(64).optional(),
  flows: z.array(z.unknown()).max(MAX_INTAKE_FLOWS),
});

/**
 * JSON flow intake at POST /v1/network/flows for hosts and scripts that observe connections
 * themselves (conntrack, eBPF, cloud flow logs). Authenticated with an ingest key.
 */
export const networkRootRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  registerRawBodies(app, limits);

  app.post('/v1/network/flows', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
    await authenticateIntake(ctx, req);
    const mt = mediaType(req);
    if (mt && !isJsonType(mt) && mt !== 'text/plain') throw unsupportedType(mt, 'application/json');
    const { buffer } = await decodeBody(req, limits);
    const body = parse(intakeBody, parseJsonBody(buffer));
    const exporter = normalizeIp(body.exporter || req.ip);
    if (!exporter) throw badRequest('"exporter" must be an IP address');
    const records: FlowRecord[] = [];
    const errors: string[] = [];
    body.flows.forEach((raw, i) => {
      const r = intakeRecord.safeParse(raw);
      const src = r.success ? normalizeIp(r.data.src) : null;
      const dst = r.success ? normalizeIp(r.data.dst) : null;
      if (!r.success || !src || !dst) {
        if (errors.length < 10) errors.push(`flows[${i}]: ${r.success ? 'src and dst must be IP addresses' : r.error.issues[0]?.message ?? 'invalid'}`);
        return;
      }
      const f = r.data;
      records.push({ srcIp: src, dstIp: dst, srcPort: f.srcPort, dstPort: f.dstPort, protocol: f.protocol, bytes: f.bytes, packets: f.packets, flows: f.flows, tcpFlags: f.tcpFlags, inIf: null, outIf: null });
    });
    const accepted = records.length ? flowAggregator(ctx).add({ exporter, format: 'agent', records, receivedAt: Date.now(), datagrams: 0 }) : 0;
    return reply.code(202).send({ accepted, rejected: body.flows.length - accepted, errors });
  });
};
