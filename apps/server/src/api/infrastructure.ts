import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { HOST_FILL_KEYS, HOST_SORTS, HOST_STATUSES, type HostStatus } from '../shared/infrastructure';
import { SearchSyntaxError } from '../shared/search';
import { deleteHost, hostDetail, hostMap, hostSummary, hostTags, listHosts, muteHost, unmuteHost } from '../telemetry/hosts/store';
import { audit, clampInt, parse, type Routes } from './helpers';

export { isHostMuted, mutedHosts } from '../telemetry/hosts/store';

const MAX_QUERY = 2000;
const MAX_GROUP_KEYS = 3;

const nameParams = z.object({ name: z.string().min(1).max(255) });

const muteSchema = z.object({
  /** Omitted or null: muted until unmuted. */
  minutes: z
    .number()
    .int()
    .min(1)
    .max(365 * 24 * 60)
    .nullish(),
  reason: z.string().trim().max(500).nullish(),
});

const listQuery = z.object({
  q: z.string().max(MAX_QUERY).optional(),
  status: z.string().max(100).optional(),
  sort: z.enum(HOST_SORTS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

const mapQuery = z.object({
  q: z.string().max(MAX_QUERY).optional(),
  status: z.string().max(100).optional(),
  fill: z.enum(HOST_FILL_KEYS as [string, ...string[]]).optional(),
  group: z.string().max(500).optional(),
});

/** "up,stale" → ['up', 'stale']; unknown values are a 400. */
function parseStatuses(raw: string | undefined): HostStatus[] | undefined {
  if (!raw?.trim()) return undefined;
  const out: HostStatus[] = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!s) continue;
    if (!(HOST_STATUSES as readonly string[]).includes(s)) throw badRequest(`Unknown status "${s}" (expected ${HOST_STATUSES.join(', ')})`);
    if (!out.includes(s as HostStatus)) out.push(s as HostStatus);
  }
  return out.length ? out : undefined;
}

function parseGroup(raw: string | undefined): string[] {
  const keys = [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),
    ),
  ];
  if (keys.length > MAX_GROUP_KEYS) throw badRequest(`Group by at most ${MAX_GROUP_KEYS} tag keys`);
  if (keys.some((k) => k.length > 100)) throw badRequest('Tag keys are at most 100 characters');
  return keys;
}

/** Turns host search syntax errors into 400s. */
async function searching<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SearchSyntaxError) throw badRequest(`Invalid search: ${err.message}`);
    throw err;
  }
}

/** Host inventory under /api/v1/infrastructure. Reads: viewer; mute/unmute: responder; delete: admin. */
export const infrastructureRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/infrastructure/hosts', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    return searching(() =>
      listHosts(ctx, {
        q: q.q,
        status: parseStatuses(q.status),
        sort: q.sort,
        order: q.order,
        limit: clampInt(q.limit, 100, 1, 5000),
        offset: clampInt(q.offset, 0, 0, 1_000_000),
      }),
    );
  });

  const detailOr404 = async (name: string) => {
    const found = await hostDetail(ctx, name);
    if (!found) throw notFound('Host');
    return found;
  };

  app.get('/infrastructure/hosts/:name', viewer, async (req) => detailOr404(parse(nameParams, req.params).name));

  app.get('/infrastructure/map', viewer, async (req) => {
    const q = parse(mapQuery, req.query);
    return searching(() =>
      hostMap(ctx, {
        q: q.q,
        status: parseStatuses(q.status),
        fill: q.fill as (typeof HOST_FILL_KEYS)[number] | undefined,
        group: parseGroup(q.group),
      }),
    );
  });

  app.get('/infrastructure/summary', viewer, async () => hostSummary(ctx));

  app.get('/infrastructure/tags', viewer, async () => hostTags(ctx));

  app.post('/infrastructure/hosts/:name/mute', responder, async (req) => {
    const { name } = parse(nameParams, req.params);
    const body = parse(muteSchema, req.body);
    if (!(await muteHost(ctx, name, body))) throw notFound('Host');
    await audit(ctx, req, 'mute', 'host', name, { minutes: body.minutes ?? null, reason: body.reason || null });
    return detailOr404(name);
  });

  app.post('/infrastructure/hosts/:name/unmute', responder, async (req) => {
    const { name } = parse(nameParams, req.params);
    if (!(await unmuteHost(ctx, name))) throw notFound('Host');
    await audit(ctx, req, 'unmute', 'host', name);
    return detailOr404(name);
  });

  app.delete('/infrastructure/hosts/:name', admin, async (req) => {
    const { name } = parse(nameParams, req.params);
    if (!(await deleteHost(ctx, name))) throw notFound('Host');
    await audit(ctx, req, 'delete', 'host', name);
    return { ok: true };
  });
};
