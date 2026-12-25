// Telemetry providers: metric, log and span queries, log and span search, cloud cost and change
// events. They call the functions behind the explorers with the explorers' limits, so an app sees
// exactly what the member could see on the matching page.
import { telemetryQuerySchema } from '../api/query';
import { COST_GRANULARITIES, COST_METRICS, isCostDimension, type CostGranularity, type CostMetric } from '../shared/cost';
import { CHANGE_EVENT_KINDS, type ChangeEventKind } from '../shared/insights';
import { MEASURE_AGGS, QUERY_SOURCES, RANGE_REDUCERS, reduceSeries, type RangeReducer } from '../shared/query';
import { queryCost } from '../telemetry/cost/explorer';
import { listChangeEvents, writeChangeEvent } from '../telemetry/insights/events';
import { searchLogs } from '../telemetry/logs/query';
import { MAX_RANGE_MS, runTelemetryQuery } from '../telemetry/query';
import { searchSpans } from '../telemetry/traces/spans';
import { auditAs, clamp, F, flag, listOf, numberOr, ProviderError, text, timeRange, wrap, type ServerProvider } from './provider-core';

const DAY_MS = 86_400_000;
/** Log and span search ranges, as the explorers allow. */
const SEARCH_RANGE_MS = 30 * DAY_MS;
const MESSAGE_MAX = 2000;
const RANGE_HELP = 'Relative (15m, 1h, 24h, 7d) or the value of a Time range component.';

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);

const telemetryQuery: ServerProvider = {
  id: 'telemetry.query',
  label: 'Telemetry query',
  description: 'Metrics, log or span time series (the query language of dashboards and query monitors), each reduced to one value too.',
  category: 'Telemetry',
  kind: 'query',
  permission: 'telemetry.read',
  minRole: 'viewer',
  fields: [
    F.select('source', 'Source', [...QUERY_SOURCES], { default: 'metrics' }),
    F.text('query', 'Query', {
      placeholder: 'avg:system.cpu.user{env:prod} by {host}',
      help: 'Metrics: a metric expression. Logs and spans: a search ("" matches everything).',
    }),
    F.list('groupBy', 'Group by', { help: 'Logs and spans: up to 4 tags or attributes (service, @http.status_code…).' }),
    F.select('measure', 'Measure', ['', ...MEASURE_AGGS], { default: '', help: 'Logs and spans: what to compute per bucket (count by default).' }),
    F.text('measureField', 'Measure field', { placeholder: '@duration', help: 'Needed by every measure except count and error_rate.' }),
    F.bool('entryOnly', 'Service entry spans only', { default: false }),
    F.json('range', 'Time range', { default: '1h', help: RANGE_HELP }),
    F.select('reducer', 'Reduce to one value with', [...RANGE_REDUCERS], { default: 'avg', help: 'Each series gets a `value`; the first one is also the result `value`. `overall` measures logs and spans over the whole range at once.' }),
    F.number('limit', 'Max series', { default: 10 }),
    F.number('stepSeconds', 'Bucket size (seconds)', {
      placeholder: 'Automatic',
      help: 'Wider buckets smooth sparse series. Empty picks one for about 300 points; smaller values are raised to that.',
      advanced: true,
    }),
  ],
  async run(call) {
    const { inputs } = call;
    const source = text(inputs, 'source') || 'metrics';
    const agg = text(inputs, 'measure');
    const field = text(inputs, 'measureField');
    const groupBy = listOf(inputs, 'groupBy');
    const parsed = telemetryQuerySchema.safeParse({
      source,
      query: text(inputs, 'query'),
      ...(groupBy.length ? { groupBy } : {}),
      ...(agg ? { measure: { agg, ...(field ? { field } : {}) } } : {}),
      ...(flag(inputs, 'entryOnly') ? { entryOnly: true } : {}),
      limit: clamp(numberOr(inputs, 'limit', 10), 1, 500),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ProviderError(`Invalid query: ${issue?.path.join('.') || 'query'} ${issue?.message ?? ''}`.trim());
    }
    const range = timeRange(inputs, '1h', MAX_RANGE_MS);
    const stepSeconds = numberOr(inputs, 'stepSeconds', 0);
    const step = Number.isFinite(stepSeconds) && stepSeconds > 0 ? Math.min(stepSeconds, 86_400) * 1000 : undefined;
    const res = await wrap(() => runTelemetryQuery(call.ctx, parsed.data, { ...range, maxPoints: 300, step }));
    const reducer = (text(inputs, 'reducer') || 'avg') as RangeReducer;
    const series = res.series.map((s) => ({ label: s.label, group: s.group, unit: s.unit ?? null, points: s.points, value: reduceSeries(s, reducer) }));
    return { series, value: series[0]?.value ?? null, warnings: res.warnings, from: res.from, to: res.to, step: res.step };
  },
};

const logsSearch: ServerProvider = {
  id: 'logs.search',
  label: 'Log search',
  description: 'Log lines matching a search, newest first (the Log explorer query syntax).',
  category: 'Telemetry',
  kind: 'query',
  permission: 'logs.read',
  minRole: 'viewer',
  fields: [
    F.text('query', 'Query', { placeholder: 'service:checkout status:error', help: 'Empty matches every log.' }),
    F.json('range', 'Time range', { default: '1h', help: RANGE_HELP }),
    F.select('sort', 'Order', ['desc', 'asc'], { default: 'desc' }),
    F.number('limit', 'Lines', { default: 100, help: 'At most 1000.' }),
  ],
  async run(call) {
    const { inputs } = call;
    const range = timeRange(inputs, '1h', SEARCH_RANGE_MS);
    const res = await wrap(() =>
      searchLogs(call.ctx, {
        query: text(inputs, 'query'),
        ...range,
        limit: clamp(numberOr(inputs, 'limit', 100), 1, 1000),
        sort: text(inputs, 'sort') === 'asc' ? 'asc' : 'desc',
      }),
    );
    return res.logs.map((l) => ({
      ...l,
      message: l.message.length > MESSAGE_MAX ? `${l.message.slice(0, MESSAGE_MAX)}…` : l.message,
      url: l.traceId ? `${call.ctx.config.baseUrl}/apm/traces/${l.traceId}${l.spanId ? `?span=${l.spanId}` : ''}` : null,
    }));
  },
};

const spansSearch: ServerProvider = {
  id: 'spans.search',
  label: 'Span search',
  description: 'Spans matching a search, newest or slowest first (the Trace explorer query syntax).',
  category: 'Telemetry',
  kind: 'query',
  permission: 'telemetry.read',
  minRole: 'viewer',
  fields: [
    F.text('query', 'Query', { placeholder: 'service:checkout status:error', help: 'Empty matches every span.' }),
    F.json('range', 'Time range', { default: '1h', help: RANGE_HELP }),
    F.select('sort', 'Order', ['time', 'duration'], { default: 'time' }),
    F.bool('entryOnly', 'Service entry spans only', { default: false }),
    F.number('limit', 'Spans', { default: 50, help: 'At most 1000.' }),
  ],
  async run(call) {
    const { inputs } = call;
    const range = timeRange(inputs, '1h', SEARCH_RANGE_MS);
    const res = await wrap(() =>
      searchSpans(call.ctx, {
        query: text(inputs, 'query'),
        ...range,
        limit: clamp(numberOr(inputs, 'limit', 50), 1, 1000),
        sort: text(inputs, 'sort') === 'duration' ? 'duration' : 'time',
        entryOnly: flag(inputs, 'entryOnly'),
      }),
    );
    return res.spans.map((s) => ({ ...s, startedAt: iso(s.start), url: `${call.ctx.config.baseUrl}/apm/traces/${s.traceId}?span=${s.spanId}` }));
  },
};

const costQuery: ServerProvider = {
  id: 'cost.query',
  label: 'Cloud cost',
  description: 'Cloud spend per day or month, optionally grouped (provider, account, service, team, tag:<key>…) and filtered.',
  category: 'Telemetry',
  kind: 'query',
  permission: 'telemetry.read',
  minRole: 'viewer',
  fields: [
    F.text('from', 'From day', { placeholder: 'YYYY-MM-DD', help: 'Defaults to 30 days ago.' }),
    F.text('to', 'To day', { placeholder: 'YYYY-MM-DD', help: 'Defaults to today.' }),
    F.text('groupBy', 'Group by', { placeholder: 'service', help: 'provider, account, service, region, team, opsvorn_service, tag:<key>…' }),
    F.json('filter', 'Filter', { help: 'Dimension → accepted values, e.g. {"provider": ["aws"]}.' }),
    F.select('metric', 'Cost', [...COST_METRICS], { default: 'effective' }),
    F.select('granularity', 'Granularity', [...COST_GRANULARITIES], { default: 'day' }),
    F.number('limit', 'Top groups', { default: 10 }),
  ],
  async run(call) {
    const { inputs } = call;
    const now = Date.now();
    const to = text(inputs, 'to') || day(now);
    const from = text(inputs, 'from') || day(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS || now - 29 * DAY_MS);
    const groupBy = text(inputs, 'groupBy');
    if (groupBy && !isCostDimension(groupBy)) throw new ProviderError(`Unknown cost dimension "${groupBy}"`);
    const rawFilter = inputs.filter;
    let filter: Record<string, string[]> | undefined;
    if (rawFilter !== undefined && rawFilter !== null && rawFilter !== '') {
      if (typeof rawFilter !== 'object' || Array.isArray(rawFilter)) throw new ProviderError('Filter must be an object of dimension → values');
      filter = {};
      for (const [k, v] of Object.entries(rawFilter as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        filter[k] = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? ''));
      }
    }
    return wrap(() =>
      queryCost(call.ctx, {
        from,
        to,
        groupBy: groupBy || null,
        ...(filter ? { filter } : {}),
        metric: (text(inputs, 'metric') || 'effective') as CostMetric,
        granularity: (text(inputs, 'granularity') || 'day') as CostGranularity,
        limit: clamp(numberOr(inputs, 'limit', 10), 1, 50),
      }),
    );
  },
};

function kindsOf(values: string[]): ChangeEventKind[] {
  const out: ChangeEventKind[] = [];
  for (const v of values) {
    const k = v.toLowerCase().replace(/[\s-]+/g, '_');
    if (!(CHANGE_EVENT_KINDS as readonly string[]).includes(k)) throw new ProviderError(`Unknown change kind "${v}" (use ${CHANGE_EVENT_KINDS.join(', ')})`);
    out.push(k as ChangeEventKind);
  }
  return out;
}

const changesList: ServerProvider = {
  id: 'opsvorn.changes.list',
  label: 'Change events',
  description: 'Deploys, config and feature flag changes and other events, newest first.',
  category: 'Telemetry',
  kind: 'query',
  permission: 'telemetry.read',
  minRole: 'viewer',
  fields: [
    F.text('q', 'Search', { help: 'Text, or key:value terms (service:checkout kind:deployment).' }),
    F.list('kinds', 'Kinds', { help: CHANGE_EVENT_KINDS.join(', ') }),
    F.text('service', 'Service name'),
    F.json('range', 'Time range', { default: '24h', help: RANGE_HELP }),
    F.number('limit', 'Limit', { default: 50, help: 'At most 500.' }),
  ],
  async run(call) {
    const { inputs } = call;
    const range = timeRange(inputs, '24h', 90 * DAY_MS);
    const res = await wrap(() =>
      listChangeEvents(call.ctx, {
        ...range,
        q: text(inputs, 'q') || null,
        kinds: kindsOf(listOf(inputs, 'kinds')),
        service: text(inputs, 'service') || null,
        limit: clamp(numberOr(inputs, 'limit', 50), 1, 500),
      }),
    );
    return res.events.map((e) => ({ ...e, time: iso(e.ts) }));
  },
};

const changesRecord: ServerProvider = {
  id: 'opsvorn.changes.record',
  label: 'Record change event',
  description: 'Writes a change event (deploy, rollback, flag or config change) that shows on dashboards and next to alerts.',
  category: 'Telemetry',
  kind: 'action',
  // As POST /events from a signed-in member.
  permission: 'telemetry.write',
  minRole: 'responder',
  fields: [
    F.select('kind', 'Kind', ['deployment', 'config', 'feature_flag', 'infrastructure', 'custom'], { default: 'custom' }),
    F.text('title', 'Title', { required: true }),
    F.text('text', 'Details', { help: 'Markdown.' }),
    F.text('service', 'Service name'),
    F.text('env', 'Environment'),
    F.text('version', 'Version'),
    F.kv('tags', 'Tags'),
    F.text('url', 'Link'),
    F.select('alertType', 'Type', ['info', 'success', 'warning', 'error'], { default: 'info' }),
  ],
  async run(call) {
    const { inputs } = call;
    const title = text(inputs, 'title');
    if (!title) throw new ProviderError('Title is required');
    const url = text(inputs, 'url');
    if (url && !/^https?:\/\//i.test(url)) throw new ProviderError('Link must be an http or https URL');
    const event = await wrap(() =>
      writeChangeEvent(call.ctx, {
        ts: Date.now(),
        kind: (text(inputs, 'kind') || 'custom') as ChangeEventKind,
        title,
        text: text(inputs, 'text'),
        service: text(inputs, 'service') || null,
        env: text(inputs, 'env') || null,
        version: text(inputs, 'version') || null,
        tags: (inputs.tags as Record<string, string> | undefined) ?? {},
        source: 'app',
        url: url || null,
        author: call.user.name,
        alertType: (text(inputs, 'alertType') || 'info') as 'info' | 'success' | 'warning' | 'error',
        meta: { app: { id: call.app.id, name: call.app.name, query: call.query.id }, ...(call.approvalId ? { approvalId: call.approvalId } : {}) },
      }),
    );
    if (!event) throw new ProviderError('The change event was not stored');
    await auditAs(call, 'create', 'change_event', event.id, { title: title.slice(0, 200), kind: event.kind });
    return { ...event, time: iso(event.ts) };
  },
};

export const TELEMETRY_PROVIDERS: ServerProvider[] = [telemetryQuery, logsSearch, spansSearch, costQuery, changesList, changesRecord];
