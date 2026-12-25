// Demo data of the App builder (pnpm demo): four internal apps built from the starter templates and
// published against the demo story, an on-call override request from Alan waiting for an admin's
// approval, Ada's favorite, and two weeks of usage and run history behind the analytics.
// Everything goes through the real API and run pipeline, so the audit log has the app.create,
// app.publish and app.action.run entries; the build history is then moved a week and a half back.

import { desc, eq, inArray, sql } from 'drizzle-orm';
import { runAppQuery } from '../src/appbuilder/run';
import { templateDefinition } from '../src/appbuilder/templates';
import type { AuthUser } from '../src/auth';
import { alerts, appApprovals, appFavorites, appRuns, appUsage, apps, appVersions, auditLog, monitors, schedules, teams, users } from '../src/db/schema';
import type { AppComponent, AppDefinition, AppQuery } from '../src/shared/appbuilder';
import type { Role } from '../src/shared/types';
import type { DemoKit, DemoSeed } from './demo-kit';

type Json = Record<string, any>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Deterministic noise in [0, 1) so every demo shows the same history. */
function noise(...parts: Array<string | number>): number {
  let h = 2166136261;
  for (const ch of parts.join('|')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

function fromTemplate(id: string): AppDefinition {
  const t = templateDefinition(id);
  if (!t) throw new Error(`The template "${id}" is missing`);
  return t.definition;
}

const comp = (id: string, type: string, [x, y, w, h]: number[], props: Record<string, unknown>, extra: Partial<AppComponent> = {}): AppComponent => ({
  id,
  type,
  layout: { x: x!, y: y!, w: w!, h: h! },
  props,
  ...extra,
});

/**
 * The alert triage template narrowed to the checkout service, with its error rate (service entry
 * spans) next to what was deployed in the last day. It is offered on Checkout alerts.
 */
export function checkoutConsole(checkoutServiceId: string | null): AppDefinition {
  const def = fromTemplate('alert-triage');
  const shift = 7;
  const components: AppComponent[] = [];
  for (const c of def.components) {
    if (c.id === 'servicesStat') continue;
    if (c.id === 'heading') {
      components.push({ ...c, props: { ...c.props, content: '## Checkout triage\nOpen checkout alerts, the error rate and what shipped in the last day. Select alerts to act on several at once.' } });
    } else if (c.id === 'refreshButton') {
      components.push({ ...c, events: [{ event: 'click', actions: [{ type: 'refresh', queries: ['alerts', 'errorRate', 'deploys'] }] }] });
    } else if (!c.parent && c.layout.y >= 8) {
      components.push({ ...c, layout: { ...c.layout, y: c.layout.y + shift } });
    } else components.push(c);
  }
  components.push(
    comp('errorRateStat', 'stat', [9, 5, 3, 3], {
      label: 'Error rate (1 h)',
      value: '{{ errorRate.data.value }}',
      format: 'percent',
      decimals: 2,
      caption: 'Failed checkout requests',
      warnAbove: '{{ 1 }}',
      critAbove: '{{ 5 }}',
    }),
    comp('errorChart', 'timeseries', [0, 8, 8, 7], { title: 'Checkout error rate', series: '{{ errorRate.data.series }}', chartType: 'area', format: 'percent' }),
    comp('deploysCard', 'container', [8, 8, 4, 7], { title: 'Recent deploys', description: 'checkout, last 24 hours', bordered: true }),
    comp(
      'deploysTable',
      'table',
      [0, 0, 12, 5],
      {
        data: '{{ deploys.data }}',
        columns: [
          { key: 'version', label: 'Version' },
          { key: 'time', label: 'When', format: 'relative' },
          { key: 'author', label: 'By', template: "{{ row.author || row.source }}" },
        ],
        rowKey: 'id',
        pageSize: 4,
        searchable: false,
        selection: 'none',
        emptyText: 'Nothing deployed in the last day',
      },
      { parent: 'deploysCard' },
    ),
  );
  const queries: AppQuery[] = def.queries.map((q) =>
    q.id === 'alerts' ? { ...q, inputs: { ...q.inputs, service: 'Checkout' }, description: 'Checkout alerts matching the filters' } : q,
  );
  queries.push(
    {
      id: 'errorRate',
      provider: 'telemetry.query',
      inputs: { source: 'spans', query: 'service:checkout', measure: 'error_rate', entryOnly: true, range: '1h', reducer: 'avg', limit: 1, stepSeconds: 120 },
      trigger: 'interval',
      intervalSeconds: 60,
      description: 'Share of checkout requests that failed, from its service entry spans',
    },
    {
      id: 'deploys',
      provider: 'opsvorn.changes.list',
      inputs: { kinds: ['deployment'], service: 'checkout', range: '24h', limit: 20 },
      trigger: 'load',
      description: 'Checkout deploys in the last day',
    },
  );
  const launch = { alerts: true, ...(checkoutServiceId ? { serviceIds: [checkoutServiceId] } : {}) };
  return { ...def, components, queries, settings: { ...def.settings, launch } };
}

async function authUser(kit: DemoKit, id: string): Promise<AuthUser | null> {
  const [u] = await kit.ctx.db.select({ id: users.id, email: users.email, name: users.name, role: users.role, timezone: users.timezone }).from(users).where(eq(users.id, id));
  return u ? { ...u, role: u.role as Role, via: 'session' } : null;
}

type Person = 'ada' | 'grace' | 'alan' | 'katherine';
const PEOPLE: Person[] = ['ada', 'grace', 'alan', 'katherine'];

/** Where each person signs in from, as in the platform pillar's audit history. */
const ORIGIN: Record<Person, { ip: string; userAgent: string }> = {
  ada: { ip: '192.0.2.55', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  grace: { ip: '203.0.113.10', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  alan: { ip: '198.51.100.24', userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0' },
  katherine: { ip: '203.0.113.42', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0' },
};

interface AppSpec {
  name: string;
  templateId: string;
  definition?: AppDefinition;
  icon: string;
  folder: string;
  tags: string[];
  team: string;
  /** Who built it; the audit entries and versions are moved to them. */
  builder: Person;
  description: string;
  note: string;
  /** Built this long before the story starts (published 40 minutes later). */
  ago: number;
  /** Relative use per person: Ada, Grace, Alan, Katherine. */
  use: [number, number, number, number];
}

interface Built {
  id: string;
  spec: AppSpec;
  version: number;
}

const SPECS = (checkoutServiceId: string | null): AppSpec[] => [
  {
    name: 'Checkout triage console',
    templateId: 'alert-triage',
    definition: checkoutConsole(checkoutServiceId),
    icon: 'Siren',
    folder: 'On-call',
    tags: ['checkout', 'triage'],
    team: 'checkout',
    builder: 'alan',
    description: 'Checkout alerts, the error rate and recent deploys in one place: acknowledge, escalate or resolve without leaving the page.',
    note: 'Checkout alerts with the error rate and deploys',
    ago: 11 * DAY,
    use: [3, 2, 6, 1],
  },
  {
    name: 'Maintenance scheduler',
    templateId: 'maintenance-window',
    icon: 'CalendarClock',
    folder: 'Operations',
    tags: ['maintenance', 'monitors'],
    team: 'platform',
    builder: 'grace',
    description: 'Silence monitors before planned work: pick them, set a duration and start a maintenance window.',
    note: 'First version',
    ago: 10 * DAY,
    use: [1, 2, 0, 3],
  },
  {
    name: 'On-call override request',
    templateId: 'oncall-override',
    icon: 'UserRoundCheck',
    folder: 'On-call',
    tags: ['on-call', 'approvals'],
    team: 'platform',
    builder: 'grace',
    description: 'Ask to cover or join an on-call shift; an admin approves the request before the override is created.',
    note: 'Requests need an admin approval',
    ago: 9 * DAY,
    use: [1, 1, 2, 2],
  },
  {
    name: 'Cost by team viewer',
    templateId: 'cost-by-team',
    icon: 'Wallet',
    folder: 'Finance',
    tags: ['cost'],
    team: 'platform',
    builder: 'katherine',
    description: 'Cloud spend by team, service or provider, compared with the previous period.',
    note: 'First version',
    ago: 6 * DAY,
    use: [2, 1, 0, 1],
  },
];

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function maxAuditId(kit: DemoKit): Promise<number> {
  const [r] = await kit.ctx.db.select({ id: sql<number>`coalesce(max(${auditLog.id}), 0)` }).from(auditLog);
  return Number(r?.id ?? 0);
}

/** Moves each app's audit entries, versions and timestamps to when (and by whom) it was built. */
async function backdate(kit: DemoKit, built: Built[], ids: Record<Person, string>, since: number): Promise<void> {
  const { db } = kit.ctx;
  for (const b of built) {
    const who = ids[b.spec.builder];
    const createdAt = new Date(kit.start - b.spec.ago);
    const publishedAt = new Date(kit.start - b.spec.ago + 40 * MIN);
    await db.update(apps).set({ ownerId: who, createdBy: who, updatedBy: who, createdAt, updatedAt: publishedAt }).where(eq(apps.id, b.id));
    await db.update(appVersions).set({ createdBy: who, createdAt: publishedAt }).where(eq(appVersions.appId, b.id));
    await db.execute(sql`
      update audit_log set
        created_at = case when action = 'app.create' then ${createdAt.toISOString()}::timestamptz else ${publishedAt.toISOString()}::timestamptz end,
        user_id = ${who}, ip = ${ORIGIN[b.spec.builder].ip}, user_agent = ${ORIGIN[b.spec.builder].userAgent}, via = 'session'
      where id > ${since} and entity_id = ${b.id} and action in ('app.create', 'app.publish')`);
  }
}

// ------------------------------------------------------------------ history

interface Refs {
  ids: Record<Person, string>;
  names: Record<Person, string>;
  alertIds: number[];
  monitorIds: string[];
  schedules: Record<string, string>;
}

interface ActionPlan {
  query: string;
  provider: string;
  who: Person[];
  /** Runs per view. */
  rate: number;
  inputs: (r: Refs, n: number) => unknown;
  error: string;
}

const pick = <T>(list: T[], n: number, salt: string): T[] => list.filter((_, i) => noise(salt, i) < n / Math.max(list.length, 1)).slice(0, n);

/** Load and refresh queries an open app runs per view, roughly. */
const QUERIES_PER_VIEW: Record<string, number> = { 'alert-triage': 7, 'maintenance-window': 2, 'oncall-override': 4, 'cost-by-team': 2 };

const QUERY_ERRORS: Record<string, { query: string; provider: string; error: string }> = {
  'alert-triage': { query: 'errorRate', provider: 'telemetry.query', error: 'The spans query took longer than 10 s' },
  'maintenance-window': { query: 'monitors', provider: 'opsvorn.monitors.list', error: 'Too many requests, try again in a few seconds' },
  'oncall-override': { query: 'oncall', provider: 'opsvorn.oncall.now', error: 'Too many requests, try again in a few seconds' },
  'cost-by-team': { query: 'cost', provider: 'cost.query', error: 'The cost query took longer than 10 s' },
};

const ACTIONS: Record<string, ActionPlan[]> = {
  'alert-triage': [
    { query: 'ack', provider: 'opsvorn.alert.ack', who: ['alan', 'ada', 'grace'], rate: 0.5, inputs: (r, n) => ({ alertIds: pick(r.alertIds, 1 + (n % 3), `ack${n}`) }), error: 'Those alerts are already resolved' },
    { query: 'resolve', provider: 'opsvorn.alert.resolve', who: ['alan', 'ada'], rate: 0.25, inputs: (r, n) => ({ alertIds: pick(r.alertIds, 1 + (n % 2), `res${n}`), note: n % 2 ? 'Rolled back the deploy' : 'Recovered on its own' }), error: 'Those alerts are already resolved' },
    { query: 'escalate', provider: 'opsvorn.alert.escalate', who: ['alan'], rate: 0.06, inputs: (r, n) => ({ alertId: r.alertIds[n % Math.max(r.alertIds.length, 1)] ?? '' }), error: 'The alert has no escalation policy' },
  ],
  'maintenance-window': [
    { query: 'createWindow', provider: 'opsvorn.maintenance.create', who: ['katherine', 'grace'], rate: 0.3, inputs: (r, n) => ({ monitorIds: pick(r.monitorIds, 1 + (n % 3), `mw${n}`), minutes: [30, 60, 120][n % 3], title: ['Database failover drill', 'Kernel patching', 'CDN certificate rotation'][n % 3], description: '' }), error: 'Pick at least one monitor' },
    { query: 'checkNow', provider: 'opsvorn.monitor.check', who: ['katherine', 'grace', 'ada'], rate: 0.2, inputs: (r, n) => ({ monitorId: r.monitorIds[n % Math.max(r.monitorIds.length, 1)] ?? '', wait: true }), error: 'The check timed out after 30 s' },
  ],
  'oncall-override': [],
  'cost-by-team': [],
};

/** A working-hours time on the given day (UTC). */
const during = (dayStart: number, ...salt: Array<string | number>) => dayStart + 8 * HOUR + Math.floor(noise('t', ...salt) * 10 * HOUR);

type RunRow = typeof appRuns.$inferInsert;

/** Two weeks of views, query and action runs; returns the run rows for the actions and failures. */
async function history(kit: DemoKit, built: Built[], r: Refs): Promise<{ usage: number; runs: RunRow[] }> {
  const { db } = kit.ctx;
  const usage: Array<typeof appUsage.$inferInsert> = [];
  const runs: RunRow[] = [];
  const today = kit.start - (kit.start % DAY);
  for (const b of built) {
    const t = b.spec.templateId;
    const opened = kit.start - b.spec.ago + 40 * MIN;
    for (let d = 13; d >= 0; d--) {
      const dayStart = today - d * DAY;
      if (dayStart + DAY <= opened) continue;
      const weekday = new Date(dayStart).getUTCDay() % 6 !== 0;
      for (const [i, p] of PEOPLE.entries()) {
        const weight = b.spec.use[i] * (weekday ? 1 : 0.25) * (d === 0 ? 0.5 : 1);
        const views = Math.round(weight * (0.3 + 1.4 * noise(b.id, d, p, 'v')));
        if (views <= 0) continue;
        let queryRuns = Math.round(views * QUERIES_PER_VIEW[t]! * (0.8 + 0.6 * noise(b.id, d, p, 'q')));
        let queryErrors = 0;
        let actionRuns = 0;
        let actionErrors = 0;
        if (noise(b.id, d, p, 'qe') < 0.07) {
          const qe = QUERY_ERRORS[t]!;
          queryErrors++;
          queryRuns++;
          runs.push({ appId: b.id, version: b.version, queryName: qe.query, provider: qe.provider, kind: 'query', userId: r.ids[p], userName: r.names[p], status: 'error', inputs: null, error: qe.error, durationMs: 40 + Math.floor(noise(b.id, d, p, 'qd') * 9000), createdAt: new Date(during(dayStart, b.id, d, p, 'qe')) });
        }
        for (const a of ACTIONS[t] ?? []) {
          if (!a.who.includes(p)) continue;
          const n = Math.round(views * a.rate * (0.5 + noise(b.id, d, p, a.query)));
          for (let k = 0; k < n; k++) {
            const at = during(dayStart, b.id, d, p, a.query, k);
            if (at > kit.start) continue;
            const failed = noise(b.id, d, p, a.query, k, 'e') < 0.06;
            actionRuns++;
            if (failed) actionErrors++;
            runs.push({
              appId: b.id,
              version: b.version,
              queryName: a.query,
              provider: a.provider,
              kind: 'action',
              userId: r.ids[p],
              userName: r.names[p],
              status: failed ? 'error' : 'ok',
              inputs: a.inputs(r, d * 7 + k + i),
              error: failed ? a.error : null,
              durationMs: 60 + Math.floor(noise(b.id, d, p, a.query, k, 'd') * 900),
              resultBytes: failed ? 0 : 40 + Math.floor(noise(b.id, d, p, a.query, k, 'b') * 400),
              createdAt: new Date(at),
            });
          }
        }
        usage.push({ appId: b.id, day: dayOf(dayStart), userId: r.ids[p], views, queryRuns, queryErrors, actionRuns, actionErrors });
      }
    }
  }
  if (usage.length) await db.insert(appUsage).values(usage).onConflictDoNothing();
  return { usage: usage.length, runs };
}

/** Run rows in time order: Activity lists the newest id first, as it would after real use. */
async function writeRuns(kit: DemoKit, runs: RunRow[]): Promise<number> {
  const sorted = [...runs].sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  for (let i = 0; i < sorted.length; i += 200) await kit.ctx.db.insert(appRuns).values(sorted.slice(i, i + 200));
  return sorted.length;
}

/** Two override requests decided last week, for the approval history; returns their run rows. */
async function pastApprovals(kit: DemoKit, b: Built, r: Refs): Promise<{ count: number; runs: RunRow[] }> {
  const scheduleId = r.schedules['Payments primary'];
  if (!scheduleId) return { count: 0, runs: [] };
  const past: Array<{ who: Person; by: Person; status: 'approved' | 'rejected'; ago: number; hours: number; note: string; comment: string }> = [
    { who: 'katherine', by: 'ada', status: 'approved', ago: 5 * DAY + 3 * HOUR, hours: 8, note: 'Shadowing the payments database migration night', comment: 'Thanks, have fun' },
    { who: 'alan', by: 'grace', status: 'rejected', ago: 8 * DAY + 5 * HOUR, hours: 12, note: 'I want to learn the payments runbooks', comment: 'The search reindex runs that night; let us find another week' },
  ];
  const runs: RunRow[] = [];
  for (const x of past) {
    const requested = kit.start - x.ago;
    const decided = requested + 25 * MIN;
    const startAt = new Date(requested - (requested % HOUR) + 30 * HOUR);
    const endAt = new Date(startAt.getTime() + x.hours * HOUR);
    const inputs = { scheduleId, type: 'add', userId: r.ids[x.who], replacesUserId: '', startAt: startAt.toISOString(), minutes: x.hours * 60, note: x.note };
    const [a] = await kit.ctx.db
      .insert(appApprovals)
      .values({
        appId: b.id,
        version: b.version,
        queryName: 'requestOverride',
        provider: 'opsvorn.oncall.override',
        requestedBy: r.ids[x.who],
        requestedByName: r.names[x.who],
        inputs,
        // Decided requests are never unsealed again.
        sealedInputs: '',
        minRole: 'admin',
        message: `${r.names[x.who]} asks to join on Payments primary for ${x.hours} h: ${x.note}`,
        status: x.status,
        decidedBy: r.ids[x.by],
        decidedByName: r.names[x.by],
        comment: x.comment,
        decidedAt: new Date(decided),
        expiresAt: new Date(requested + 240 * MIN),
        result: x.status === 'approved' ? { schedule: 'Payments primary', type: 'add', userId: r.ids[x.who], replacesUserId: null, startAt: startAt.toISOString(), endAt: endAt.toISOString() } : null,
        createdAt: new Date(requested),
      })
      .returning({ id: appApprovals.id });
    const base = { appId: b.id, version: b.version, queryName: 'requestOverride', provider: 'opsvorn.oncall.override', kind: 'action', inputs, approvalId: a!.id };
    runs.push({ ...base, userId: r.ids[x.who], userName: r.names[x.who], status: 'pending_approval', durationMs: 18, createdAt: new Date(requested) });
    if (x.status === 'approved') runs.push({ ...base, userId: r.ids[x.by], userName: r.names[x.by], status: 'ok', durationMs: 42, resultBytes: 210, createdAt: new Date(decided) });
  }
  return { count: past.length, runs };
}

/** Alan asks to take Grace's shift on Platform primary tomorrow; it waits for an admin. */
async function pendingRequest(kit: DemoKit, b: Built, r: Refs): Promise<boolean> {
  const scheduleId = r.schedules['Platform primary'];
  const alan = await authUser(kit, r.ids.alan);
  if (!scheduleId || !alan) return false;
  const today = kit.start - (kit.start % DAY);
  const res = await runAppQuery(
    kit.ctx,
    alan,
    b.id,
    'requestOverride',
    {
      scope: {
        scheduleSelect: { value: scheduleId, selectedOption: { id: scheduleId, name: 'Platform primary' } },
        overrideType: { value: 'replace' },
        coveredUser: { value: r.ids.grace, selectedOption: { id: r.ids.grace, name: r.names.grace } },
        startAt: { value: new Date(today + DAY + 9 * HOUR).toISOString() },
        hours: { value: 24 },
        reason: { value: 'Grace is speaking at the reliability summit tomorrow' },
      },
    },
    ORIGIN.alan,
  );
  if (res.status !== 'pending_approval') kit.log(`app builder: the override request came back ${res.status}${res.error ? `: ${res.error}` : ''}`);
  return res.status === 'pending_approval';
}

async function refsOf(kit: DemoKit): Promise<Refs> {
  const { db } = kit.ctx;
  const ids = Object.fromEntries(PEOPLE.map((p) => [p, kit.story.people[p].id])) as Record<Person, string>;
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, Object.values(ids)));
  const names = Object.fromEntries(PEOPLE.map((p) => [p, rows.find((u) => u.id === ids[p])?.name ?? kit.story.people[p].name ?? p])) as Record<Person, string>;
  const alertRows = await db.select({ id: alerts.id }).from(alerts).where(eq(alerts.serviceId, kit.story.services.checkout)).orderBy(desc(alerts.createdAt)).limit(12);
  const monitorRows = await db.select({ id: monitors.id }).from(monitors).orderBy(monitors.name).limit(12);
  const scheduleRows = await db.select({ id: schedules.id, name: schedules.name }).from(schedules);
  return {
    ids,
    names,
    alertIds: alertRows.map((a) => a.id),
    monitorIds: monitorRows.map((m) => m.id),
    schedules: Object.fromEntries(scheduleRows.map((s) => [s.name, s.id])),
  };
}

// ------------------------------------------------------------------ the seed

export const seed: DemoSeed = async (kit) => {
  const started = Date.now();
  const { db } = kit.ctx;
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`app builder: could not ${what}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  const refs = await step('look up the demo people', () => refsOf(kit));
  if (!refs) return undefined;
  const teamRows = (await step('look up the teams', () => db.select({ id: teams.id, handle: teams.handle }).from(teams))) ?? [];
  const teamId = (handle: string) => teamRows.find((t) => t.handle === handle)?.id ?? null;

  const since = (await step('read the audit log', () => maxAuditId(kit))) ?? Number.MAX_SAFE_INTEGER;
  const built: Built[] = [];
  for (const spec of SPECS(kit.story.services.checkout ?? null)) {
    const app = await step(`build "${spec.name}"`, async () => {
      const owner = teamId(spec.team);
      const created = await kit.api<Json>('POST', '/apps', {
        name: spec.name,
        description: spec.description,
        icon: spec.icon,
        folder: spec.folder,
        tags: spec.tags,
        templateId: spec.templateId,
        ...(spec.definition ? { definition: spec.definition } : {}),
        ...(owner ? { ownerTeamId: owner, access: { use: { role: 'viewer', userIds: [], teamIds: [] }, edit: { role: 'admin', userIds: [], teamIds: [owner] } } } : {}),
      });
      const published = await kit.api<Json>('POST', `/apps/${created.id}/publish`, { note: spec.note });
      return { id: String(created.id), spec, version: Number(published.version ?? 1) };
    });
    if (app) built.push(app);
  }
  if (!built.length) return undefined;
  await step('date the apps', () => backdate(kit, built, refs.ids, since));

  const byTemplate = (id: string) => built.find((b) => b.spec.templateId === id);
  const consoleApp = byTemplate('alert-triage');
  const overrideApp = byTemplate('oncall-override');
  for (const b of [consoleApp, overrideApp]) if (b) await step('add a favorite', () => kit.api('PUT', `/apps/${b.id}/favorite`));
  if (consoleApp) {
    await step('add favorites', () =>
      db
        .insert(appFavorites)
        .values({ appId: consoleApp.id, userId: refs.ids.alan, createdAt: new Date(kit.start - 10 * DAY) })
        .onConflictDoNothing(),
    );
  }

  const used = (await step('write the usage history', () => history(kit, built, refs))) ?? { usage: 0, runs: [] };
  const past = overrideApp ? ((await step('write past approvals', () => pastApprovals(kit, overrideApp, refs))) ?? { count: 0, runs: [] }) : { count: 0, runs: [] };
  const runCount = (await step('write the run history', () => writeRuns(kit, [...used.runs, ...past.runs]))) ?? 0;
  const pending = overrideApp ? ((await step("file Alan's override request", () => pendingRequest(kit, overrideApp, refs))) ?? false) : false;

  kit.log(`app builder: ${built.length} apps, ${runCount} runs, ${past.count} past approvals in ${Date.now() - started} ms`);
  const lines = [`App builder: ${built.map((b) => b.spec.name).join(', ')} (/app-builder)`];
  if (consoleApp) lines.push(`  ${consoleApp.spec.name} opens from Checkout alerts: Launch app on an alert, or /app-builder/apps/${consoleApp.id}`);
  if (pending) lines.push(`  ${refs.names.alan} asked to cover ${refs.names.grace} on Platform primary; approve it as an admin in /app-builder/approvals`);
  return { lines };
};
