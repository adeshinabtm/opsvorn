// Notebook templates: the built-in ones (postmortem, investigation, weekly service review and
// capacity review), notebooks started from an alert or an incident, and user notebooks saved as
// templates. Built-ins are generated, not stored, so they pick up the chosen service and incident.
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { alerts, monitors, notebooks, serviceDefinitions, services, slos, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import { ALL_VALUES, relativeRangeMs, type Marker, type TemplateVariable } from '../shared/dashboards';
import { isQueryMonitorType, type QueryMonitorConfig } from '../shared/monitorquery';
import {
  BUILTIN_TEMPLATE_META,
  BUILTIN_TEMPLATES,
  isFixedTime,
  windowAround,
  type BuiltinTemplate,
  type Cell,
  type CellMark,
  type CellSize,
  type CellType,
  type NotebookIncident,
  type NotebookInput,
  type NotebookTemplateInfo,
  type NotebookTime,
} from '../shared/notebooks';
import type { NamedQuery, QueryFormula } from '../shared/query';
import { parseNotebook, type ParsedNotebook } from './validate';

export const isBuiltinTemplate = (t: string): t is BuiltinTemplate => (BUILTIN_TEMPLATES as readonly string[]).includes(t);

// ---------------------------------------------------------------- building blocks

interface RawCell {
  type: CellType;
  title?: string;
  options?: Record<string, unknown>;
  time?: NotebookTime;
  size?: CellSize;
  marks?: CellMark[];
}

const md = (text: string): RawCell => ({ type: 'markdown', options: { text: text.trim() } });

const spans = (name: string, query: string, measure: NamedQuery['measure'], extra: Partial<NamedQuery> = {}): NamedQuery => ({
  name,
  source: 'spans',
  query,
  measure,
  entryOnly: true,
  ...extra,
});

const metric = (name: string, query: string, extra: Partial<NamedQuery> = {}): NamedQuery => ({ name, source: 'metrics', query, ...extra });

function timeseries(
  title: string,
  queries: NamedQuery[],
  extra: { formulas?: QueryFormula[]; unit?: string; display?: 'line' | 'area' | 'bars'; markers?: Marker[]; stacked?: boolean; yMin?: number; yMax?: number; size?: CellSize; marks?: CellMark[] } = {},
): RawCell {
  return {
    type: 'timeseries',
    title,
    size: extra.size,
    marks: extra.marks?.length ? extra.marks : undefined,
    options: {
      queries,
      formulas: extra.formulas ?? [],
      display: extra.display ?? 'line',
      stacked: extra.stacked ?? false,
      legend: 'auto',
      markers: extra.markers ?? [],
      ...(extra.unit ? { unit: extra.unit } : {}),
      ...(extra.yMin !== undefined ? { yMin: extra.yMin } : {}),
      ...(extra.yMax !== undefined ? { yMax: extra.yMax } : {}),
    },
  };
}

const svcTerm = 'service:$service';
const errorsOf = (q: string) => `${q} status:error`;

const PERCENTILES = [
  ['a', 'p50'],
  ['b', 'p95'],
  ['c', 'p99'],
] as const;

/** p50, p95 and p99 request latency, each named in the legend. */
function latencyChart(): RawCell {
  return timeseries('Latency', PERCENTILES.map(([name, agg]) => spans(name, svcTerm, { agg, field: '@duration' }, { hidden: true })), {
    unit: 'millisecond',
    formulas: PERCENTILES.map(([formula, alias]) => ({ formula, alias })),
  });
}

const serviceVariable = (telemetry: string | null): TemplateVariable => ({ name: 'service', tag: 'service', source: 'spans', default: telemetry || ALL_VALUES });

function fmtUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function fmtDuration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** Escapes text placed in a Markdown table cell or a heading. */
const mdText = (s: string) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();

/** The smallest relative range covering `ms` (for windows that end now). */
export function presetCovering(ms: number): string {
  for (const p of ['15m', '1h', '4h', '12h', '1d', '2d', '7d', '14d', '30d', '90d']) if ((relativeRangeMs(p) ?? 0) >= ms) return p;
  return '400d';
}

function finish(raw: { title: string; description?: string; tags: string[]; time: NotebookTime; variables: TemplateVariable[]; cells: RawCell[] }): ParsedNotebook {
  return parseNotebook({ ...raw, title: raw.title.slice(0, 200) }, { regenerateIds: true });
}

// ---------------------------------------------------------------- services

export interface TemplateService {
  id: string;
  name: string;
  /** The service's name in telemetry (span and log `service` tag). */
  telemetry: string;
  sloIds: string[];
}

const slugService = (name: string) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** A service with its telemetry name (from its service definition, else its name in lowercase) and SLOs. */
export async function templateService(ctx: Ctx, serviceId: string): Promise<TemplateService> {
  const [svc] = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, serviceId));
  if (!svc) throw badRequest('Unknown service');
  const [defs, sloRows] = await Promise.all([
    ctx.db.select({ service: serviceDefinitions.service }).from(serviceDefinitions).where(eq(serviceDefinitions.oncallServiceId, serviceId)).orderBy(asc(serviceDefinitions.service)),
    ctx.db.select({ id: slos.id }).from(slos).where(eq(slos.serviceId, serviceId)).orderBy(asc(slos.name)),
  ]);
  return { id: svc.id, name: svc.name, telemetry: defs[0]?.service ?? slugService(svc.name), sloIds: sloRows.map((s) => s.id) };
}

// ---------------------------------------------------------------- built-in templates

export interface TemplateParams {
  title?: string;
  service?: TemplateService | null;
  /** Postmortems: the incident reviewed. */
  incident?: NotebookIncident | null;
  now?: number;
}

/** The telemetry window of an incident: impact (or detection, or declaration) to resolution, padded. */
export function incidentWindow(inc: NotebookIncident, now = Date.now()): { from: number; to: number; ended: boolean } {
  const start = Date.parse(inc.impactStartedAt ?? inc.detectedAt ?? inc.declaredAt);
  const endIso = inc.impactEndedAt ?? inc.resolvedAt;
  const end = endIso ? Date.parse(endIso) : now;
  const w = windowAround(start, 30 * 60_000, Math.max(0, end - start) + 30 * 60_000, now);
  return { ...w, ended: Boolean(endIso) };
}

const TIMELINE_KEEP = new Set(['declared', 'state', 'severity', 'status_update', 'alert_linked', 'alert', 'monitor', 'paged', 'note', 'link']);

function postmortem(p: TemplateParams): ParsedNotebook {
  const now = p.now ?? Date.now();
  const inc = p.incident ?? null;
  const svc = p.service ?? null;
  const marks: CellMark[] = [];
  let time: NotebookTime = { preset: '1d' };
  let facts = '';
  let summary = 'What happened, in two or three sentences a customer could follow.';
  let timeline = ['- **HH:MM** Impact starts', '- **HH:MM** First alert fires', '- **HH:MM** Incident declared', '- **HH:MM** Mitigated', '- **HH:MM** Resolved'].join('\n');
  let rootCause = 'The underlying cause, and why our safeguards did not catch it earlier.';
  if (inc) {
    const w = incidentWindow(inc, now);
    time = w.ended ? { from: w.from, to: w.to } : { preset: presetCovering(now - w.from) };
    const start = Date.parse(inc.impactStartedAt ?? inc.detectedAt ?? inc.declaredAt);
    const endIso = inc.impactEndedAt ?? inc.resolvedAt;
    if (inc.impactStartedAt) marks.push({ at: Date.parse(inc.impactStartedAt), label: 'Impact started' });
    marks.push({ at: Date.parse(inc.declaredAt), label: 'Declared' });
    if (inc.resolvedAt) marks.push({ at: Date.parse(inc.resolvedAt), label: 'Resolved' });
    facts = [
      '| | |',
      '|---|---|',
      `| **Incident** | ${mdText(inc.key)}: ${mdText(inc.title)} |`,
      `| **Severity** | ${mdText(inc.severity)} |`,
      `| **Services** | ${inc.services.map((s) => mdText(s.name)).join(', ') || 'None recorded'} |`,
      `| **Commander** | ${inc.commander ? mdText(inc.commander) : 'Unassigned'} |`,
      `| **Impact** | ${fmtUtc(start)} to ${endIso ? fmtUtc(Date.parse(endIso)) : 'ongoing'}${endIso ? ` (${fmtDuration(Date.parse(endIso) - start)})` : ''} |`,
      `| **Customer impact** | ${inc.customerImpact ? 'Yes' : 'No'} |`,
      '| **Review status** | Draft |',
    ].join('\n');
    if (inc.summary.trim()) summary = inc.summary.trim();
    if (inc.rootCause.trim()) rootCause = inc.rootCause.trim();
    const entries = inc.timeline.filter((t) => TIMELINE_KEEP.has(t.type) && t.body.trim()).slice(0, 30);
    if (entries.length) timeline = entries.map((t) => `- **${fmtUtc(Date.parse(t.at)).slice(11, 16)}** ${t.body.trim().split('\n')[0]!.slice(0, 300)}${t.author ? ` (${t.author})` : ''}`).join('\n');
  }
  const title = p.title?.trim() || (inc ? `Postmortem: ${inc.key} ${inc.title}` : 'Postmortem');
  const scope = svc ? `\`${svc.telemetry}\`` : 'the affected services';
  const cells: RawCell[] = [
    md(`
# ${mdText(title)}

> [!NOTE]
> Blameless review: we look at how our systems and processes allowed this, not at who did what.

${facts}

## Summary

${summary}
`),
    ...(inc ? [{ type: 'incident' as const, title: '', options: { incidentId: inc.id } }] : []),
    md(`
## Impact

Who was affected, how badly and for how long. Include numbers: failed requests, affected customers, revenue or SLO budget spent.
`),
    md(`
## Timeline

All times UTC.

${timeline}
`),
    md(`
## What the telemetry shows

Graphs for ${scope}${inc ? ' over the incident window' : ''}. They show live data until you freeze them: once the review is final, choose **Snapshot all data** in the ⋯ menu so they stay after the raw telemetry ages out.
`),
    timeseries('Error rate', [spans('a', svcTerm, { agg: 'error_rate' })], { unit: 'percent', marks, markers: [{ value: 5, label: '5%', color: 'red' }] }),
    timeseries('Latency (p95) by service', [spans('a', svcTerm, { agg: 'p95', field: '@duration' }, { groupBy: ['service'], limit: 8 })], { unit: 'millisecond', marks }),
    timeseries('Requests', [spans('a', svcTerm, { agg: 'count' })], { display: 'bars', marks, size: 's' }),
    { type: 'log_stream', title: 'Error logs', options: { query: errorsOf(svcTerm), columns: ['service', 'host'], limit: 50 } },
    { type: 'trace_list', title: 'Failing requests', options: { query: errorsOf(svcTerm), sort: 'time', limit: 25, entryOnly: true } },
    { type: 'event_stream', title: 'Changes around the incident', options: { query: svcTerm, kinds: [], limit: 25 } },
    md(`
## Root cause

${rootCause}

## Contributing factors

- 

## What went well

- 

## What went poorly

- 

## Where we got lucky

- 
`),
    md(`
## Action items

| Action | Owner | Priority | Ticket |
|---|---|---|---|
| Alert on the symptom customers saw | | P1 | |
| Add a runbook step for this failure | | P2 | |

- [ ] Review the action items with the owning teams
- [ ] Share this review with stakeholders
`),
  ];
  return finish({
    title,
    description: inc ? `Postmortem of ${inc.key}` : BUILTIN_TEMPLATE_META.postmortem.description,
    tags: ['postmortem', ...(inc ? [inc.key.toLowerCase()] : [])],
    time,
    variables: [serviceVariable(svc?.telemetry ?? null)],
    cells,
  });
}

function needService(p: TemplateParams, template: BuiltinTemplate): TemplateService {
  if (!p.service) throw badRequest(`The ${BUILTIN_TEMPLATE_META[template].name.toLowerCase()} template needs a service`);
  return p.service;
}

const endpointTable = (title: string): RawCell => ({
  type: 'table',
  title,
  options: {
    queries: [
      spans('a', svcTerm, { agg: 'count' }, { groupBy: ['resource'], limit: 50 }),
      spans('b', errorsOf(svcTerm), { agg: 'count' }, { groupBy: ['resource'], limit: 50 }),
      spans('c', svcTerm, { agg: 'p95', field: '@duration' }, { groupBy: ['resource'], limit: 50 }),
    ],
    formulas: [{ formula: 'b / a * 100', alias: 'Error %' }],
    reducer: 'sum',
    reducers: { c: 'avg' },
    limit: 15,
    sort: { by: 'a', order: 'desc' },
    aliases: { a: 'Requests', b: 'Errors', c: 'p95 (ms)' },
  },
});

function investigation(p: TemplateParams): ParsedNotebook {
  const svc = needService(p, 'investigation');
  const now = p.now ?? Date.now();
  const title = p.title?.trim() || `Investigation: ${svc.name} (${fmtDate(now)})`;
  return finish({
    title,
    description: `Investigation of ${svc.name}`,
    tags: ['investigation'],
    time: { preset: '4h' },
    variables: [serviceVariable(svc.telemetry)],
    cells: [
      md(`
# ${mdText(title)}

Started ${fmtUtc(now)}. Write down what you check and what you rule out as you go: the next responder starts from here.

## Symptoms

- 

## Hypotheses

| # | Hypothesis | How to check | Status |
|---|---|---|---|
| 1 | A recent deploy or config change | Events below; compare errors before and after | Open |
| 2 | A slow or failing dependency | Slowest requests and their traces | Open |
| 3 | One endpoint is failing | Endpoints table | Open |
`),
      timeseries('Error rate', [spans('a', svcTerm, { agg: 'error_rate' })], { unit: 'percent', markers: [{ value: 5, label: '5%', color: 'red' }] }),
      latencyChart(),
      endpointTable('Endpoints'),
      md('## Errors'),
      { type: 'log_stream', title: 'Error logs', options: { query: errorsOf(svcTerm), columns: ['service', 'host'], limit: 50 } },
      { type: 'trace_list', title: 'Slowest requests', options: { query: svcTerm, sort: 'duration', limit: 20, entryOnly: true } },
      md('## What changed'),
      { type: 'event_stream', title: 'Deploys and changes', options: { query: svcTerm, kinds: [], limit: 25 } },
      md(`
## Conclusion

What it was, how it was fixed, and any follow-up.
`),
    ],
  });
}

function weeklyReview(p: TemplateParams): ParsedNotebook {
  const svc = needService(p, 'weekly_service_review');
  const now = p.now ?? Date.now();
  const title = p.title?.trim() || `Weekly review: ${svc.name} (week of ${fmtDate(now - 6 * 86_400_000)})`;
  return finish({
    title,
    description: `Weekly review of ${svc.name}`,
    tags: ['weekly-review'],
    time: { preset: '7d' },
    variables: [serviceVariable(svc.telemetry)],
    cells: [
      md(`
# ${mdText(svc.name)}: weekly review

The week ending ${fmtDate(now)}. Fill in the highlights before the meeting; graphs cover the last seven days.

## Highlights

- 

## Concerns

- 
`),
      md('## Traffic and errors'),
      timeseries('Requests', [spans('a', svcTerm, { agg: 'count' })], { display: 'bars' }),
      timeseries('Error rate', [spans('a', svcTerm, { agg: 'error_rate' })], { unit: 'percent' }),
      latencyChart(),
      endpointTable('Busiest endpoints'),
      md('## Reliability'),
      ...svc.sloIds.slice(0, 6).map((sloId): RawCell => ({ type: 'slo', title: '', options: { sloId } })),
      { type: 'monitor_summary', title: 'Monitors', options: { query: svc.name, display: 'both' } },
      { type: 'alert_list', title: 'Open alerts', options: { status: 'open', serviceId: svc.id, limit: 20 } },
      md('## Changes this week'),
      { type: 'event_stream', title: 'Deploys', options: { query: svcTerm, kinds: ['deployment'], limit: 50 } },
      md(`
## Action items

- [ ] 
`),
    ],
  });
}

function capacityReview(p: TemplateParams): ParsedNotebook {
  const now = p.now ?? Date.now();
  const month = new Date(now).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const title = p.title?.trim() || `Capacity review: ${month}`;
  const host = '{host:$host}';
  return finish({
    title,
    description: BUILTIN_TEMPLATE_META.capacity_review.description,
    tags: ['capacity'],
    time: { preset: '30d' },
    variables: [{ name: 'host', tag: 'host', source: 'metrics', metric: 'system.cpu.user', default: ALL_VALUES }],
    cells: [
      md(`
# ${mdText(title)}

Headroom by host over the last 30 days. Flag anything that would run out within a quarter at the current growth rate.

| Resource | Watch at | Act at |
|---|---|---|
| CPU | 70% | 85% |
| Memory | 75% | 90% |
| Disk | 70% | 85% |
`),
      timeseries('CPU by host', [metric('a', `avg:system.cpu.user${host} by {host}`)], {
        unit: 'percent',
        markers: [
          { value: 70, label: 'Watch', color: 'amber' },
          { value: 85, label: 'Act', color: 'red' },
        ],
      }),
      timeseries('Memory used by host', [metric('a', `avg:system.mem.used${host} by {host}`, { hidden: true }), metric('b', `avg:system.mem.total${host} by {host}`, { hidden: true })], {
        formulas: [{ formula: 'a / b * 100', alias: 'Memory %' }],
        unit: 'percent',
        markers: [
          { value: 75, label: 'Watch', color: 'amber' },
          { value: 90, label: 'Act', color: 'red' },
        ],
      }),
      timeseries('Disk in use by host', [metric('a', `max:system.disk.in_use${host} by {host}`, { hidden: true })], {
        formulas: [{ formula: 'a * 100', alias: 'Disk %' }],
        unit: 'percent',
        markers: [
          { value: 70, label: 'Watch', color: 'amber' },
          { value: 85, label: 'Act', color: 'red' },
        ],
      }),
      timeseries('Load per core', [metric('a', `avg:system.load.norm.5${host} by {host}`)], { size: 's', markers: [{ value: 1, label: 'Saturated', color: 'red' }] }),
      {
        type: 'table',
        title: 'Headroom by host',
        options: {
          queries: [
            metric('a', `avg:system.cpu.user${host} by {host}`),
            metric('b', `avg:system.mem.used${host} by {host}`, { hidden: true }),
            metric('c', `avg:system.mem.total${host} by {host}`, { hidden: true }),
            metric('d', `max:system.disk.in_use${host} by {host}`, { hidden: true }),
          ],
          formulas: [
            { formula: 'b / c * 100', alias: 'Memory %' },
            { formula: 'd * 100', alias: 'Disk %' },
          ],
          reducer: 'max',
          reducers: { a: 'avg' },
          limit: 50,
          sort: { by: 'a', order: 'desc' },
          aliases: { a: 'CPU % (avg)' },
          unit: 'percent',
        },
      },
      md(`
## Forecast and decisions

| Host | Resource | Runs out | Decision |
|---|---|---|---|
| | | | |
`),
    ],
  });
}

const BUILDERS: Record<BuiltinTemplate, (p: TemplateParams) => ParsedNotebook> = {
  postmortem,
  investigation,
  weekly_service_review: weeklyReview,
  capacity_review: capacityReview,
};

export function builtinNotebook(template: BuiltinTemplate, p: TemplateParams = {}): ParsedNotebook {
  return BUILDERS[template](p);
}

// ---------------------------------------------------------------- from an alert

/** Monitor types whose check duration means something (heartbeats, error tracking and composites have none worth graphing). */
const TIMED_CHECKS: ReadonlySet<string> = new Set(['http', 'tcp', 'dns', 'ping', 'tls', 'api', 'browser']);

export interface AlertNotebook {
  notebook: ParsedNotebook;
  alert: { id: number; summary: string; serviceId: string };
}

/** An investigation notebook around an alert: the monitor's graph with its thresholds, errors, traces and changes. */
export async function alertNotebook(ctx: Ctx, alertId: number, now = Date.now()): Promise<AlertNotebook> {
  const [a] = await ctx.db
    .select({
      id: alerts.id,
      summary: alerts.summary,
      severity: alerts.severity,
      serviceId: alerts.serviceId,
      serviceName: services.name,
      monitorId: alerts.monitorId,
      meta: alerts.meta,
      createdAt: alerts.createdAt,
      acknowledgedAt: alerts.acknowledgedAt,
      resolvedAt: alerts.resolvedAt,
    })
    .from(alerts)
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .where(eq(alerts.id, alertId));
  if (!a) throw notFound('Alert');
  const svc = await templateService(ctx, a.serviceId).catch(() => null);
  const metaService = typeof a.meta.telemetryService === 'string' ? a.meta.telemetryService : null;
  // Monitors grouped by service (error tracking, APM) alert per service: investigate that one.
  const group = a.meta.group && typeof a.meta.group === 'object' ? (a.meta.group as Record<string, unknown>) : {};
  const groupService = typeof group.service === 'string' && group.service ? group.service : null;
  const telemetry = metaService ?? groupService ?? svc?.telemetry ?? null;
  const [mon] = a.monitorId
    ? await ctx.db.select({ id: monitors.id, name: monitors.name, type: monitors.type, config: monitors.config }).from(monitors).where(eq(monitors.id, a.monitorId))
    : [];

  const triggered = a.createdAt.getTime();
  const end = a.resolvedAt ? Math.max(a.resolvedAt.getTime() + 15 * 60_000, triggered + 30 * 60_000) : triggered + 30 * 60_000;
  const w = windowAround(triggered, 60 * 60_000, end - triggered, now);
  const marks: CellMark[] = [{ at: triggered, label: 'Alert triggered' }];
  if (a.acknowledgedAt) marks.push({ at: a.acknowledgedAt.getTime(), label: 'Acknowledged' });
  if (a.resolvedAt) marks.push({ at: a.resolvedAt.getTime(), label: 'Resolved' });

  const monitorCells: RawCell[] = [];
  if (mon && isQueryMonitorType(mon.type)) {
    const cfg = mon.config as unknown as Partial<QueryMonitorConfig>;
    const queries = (cfg.queries ?? []).map((q) => ({ ...q, ...(cfg.formula ? { hidden: true } : {}) }));
    const markers: Marker[] = [];
    if (typeof cfg.thresholds?.critical === 'number') markers.push({ value: cfg.thresholds.critical, label: 'Critical', color: 'red' });
    if (typeof cfg.thresholds?.warning === 'number') markers.push({ value: cfg.thresholds.warning, label: 'Warning', color: 'amber' });
    if (queries.length) {
      monitorCells.push(timeseries(mon.name, queries, { formulas: cfg.formula ? [{ formula: cfg.formula, alias: mon.name.slice(0, 60) }] : [], markers, marks, size: 'l' }));
    }
  } else if (mon) {
    const id = `monitor_id:"${mon.id}"`;
    if (TIMED_CHECKS.has(mon.type)) {
      monitorCells.push(timeseries(`${mon.name}: check duration`, [metric('a', `avg:synthetics.check.duration{${id}} by {location}`)], { unit: 'millisecond', marks }));
    }
    monitorCells.push(
      timeseries(`${mon.name}: checks passing`, [metric('a', `avg:synthetics.check.up{${id}} by {location}`, { hidden: true })], {
        formulas: [{ formula: 'a * 100', alias: 'Passing %' }],
        unit: 'percent',
        yMin: 0,
        yMax: 100,
        marks,
        size: 's',
      }),
    );
  }
  if (mon) monitorCells.push({ type: 'monitor_summary', title: 'Monitor', options: { query: mon.name, display: 'list' } });

  const title = `Alert #${a.id}: ${a.summary}`;
  const notebook = finish({
    title,
    description: `Investigation of alert #${a.id}`,
    tags: ['investigation', 'alert'],
    time: { from: w.from, to: w.to },
    variables: [serviceVariable(telemetry)],
    cells: [
      md(`
# ${mdText(a.summary)}

Investigation of [alert #${a.id}](/alerts/${a.id}) on ${a.serviceName ? `**${mdText(a.serviceName)}**` : 'a deleted service'}, triggered ${fmtUtc(triggered)}. Graphs cover an hour before the alert; the marker shows when it fired.

## Findings

- 

## Next steps

- [ ] 
`),
      { type: 'alert', title: '', options: { alertId: a.id } },
      ...monitorCells,
      ...(telemetry
        ? [
            timeseries('Error rate', [spans('a', svcTerm, { agg: 'error_rate' })], { unit: 'percent', marks }),
            timeseries('Latency (p95)', [spans('a', svcTerm, { agg: 'p95', field: '@duration' })], { unit: 'millisecond', marks, size: 's' }),
            { type: 'log_stream' as const, title: 'Error logs', options: { query: errorsOf(svcTerm), columns: ['service', 'host'], limit: 50 } },
            { type: 'trace_list' as const, title: 'Failing requests', options: { query: errorsOf(svcTerm), sort: 'time', limit: 25, entryOnly: true } },
            { type: 'event_stream' as const, title: 'Changes before the alert', options: { query: svcTerm, kinds: [], limit: 25 } },
          ]
        : []),
    ],
  });
  return { notebook, alert: { id: a.id, summary: a.summary, serviceId: a.serviceId } };
}

// ---------------------------------------------------------------- saved templates

/** A notebook made reusable: snapshots and marks are dropped, and fixed time ranges become the smallest relative preset covering them. */
export function asTemplate(content: NotebookInput, description: string): ParsedNotebook {
  const relative = (t: NotebookTime): NotebookTime => (isFixedTime(t) ? { preset: presetCovering(t.to - t.from) } : t);
  const cells = content.cells.map((c) => {
    const { snapshot: _s, marks: _m, ...rest } = c;
    return (rest.time ? { ...rest, time: relative(rest.time) } : rest) as Cell;
  });
  return { ...content, description, time: relative(content.time), cells };
}

/** A copy of a template for a new notebook (fresh cell ids). */
export function instantiate(content: NotebookInput, title?: string): ParsedNotebook {
  return parseNotebook({ ...content, title: title?.trim() || content.title, tags: content.tags, description: '' }, { regenerateIds: true });
}

/** Stands in for a real service when counting a builtin template's cells. */
const PLACEHOLDER_SERVICE_ID = '00000000-0000-4000-8000-000000000000';

export async function listTemplates(ctx: Ctx): Promise<NotebookTemplateInfo[]> {
  const saved = await ctx.db
    .select({
      id: notebooks.id,
      title: notebooks.title,
      description: notebooks.description,
      cellCount: sql<number>`jsonb_array_length(${notebooks.cells})::int`,
      ownerId: notebooks.ownerId,
      ownerName: users.name,
      updatedAt: notebooks.updatedAt,
    })
    .from(notebooks)
    .leftJoin(users, eq(users.id, notebooks.ownerId))
    .where(and(eq(notebooks.isTemplate, true)))
    .orderBy(asc(notebooks.title), desc(notebooks.updatedAt))
    .limit(200);
  const builtins: NotebookTemplateInfo[] = BUILTIN_TEMPLATES.map((id) => ({
    id,
    name: BUILTIN_TEMPLATE_META[id].name,
    description: BUILTIN_TEMPLATE_META[id].description,
    builtin: true,
    needsService: BUILTIN_TEMPLATE_META[id].needsService,
    cellCount: builtinNotebook(id, { service: { id: PLACEHOLDER_SERVICE_ID, name: 'service', telemetry: 'service', sloIds: [] } }).cells.length,
    owner: null,
    updatedAt: null,
  }));
  return [
    ...builtins,
    ...saved.map((s) => ({
      id: s.id,
      name: s.title,
      description: s.description,
      builtin: false,
      needsService: false,
      cellCount: Number(s.cellCount),
      owner: s.ownerId ? { id: s.ownerId, name: s.ownerName ?? 'Unknown user' } : null,
      updatedAt: s.updatedAt.toISOString(),
    })),
  ];
}
