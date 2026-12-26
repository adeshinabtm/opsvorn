// Splunk: alerts from savedsearches.conf, dashboards as Simple XML or Dashboard Studio JSON, and either
// of them as Splunk's REST API returns it with output_mode=json. macros.conf and eventtypes.conf fill in
// what the searches refer to. What a search can't say in Opsvorn is skipped with the reason and the search.
import { defaultAggregation } from '../../shared/monitorquery';
import { addMonitors, type Check, check, conditionChecks, OPPOSITE, type Severity } from './alerts';
import { clamp, ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, list, str } from './common';
import { refusal } from './prometheus';
import { Untranslatable } from './promparse';
import { durationText, numText } from './promql';
import type { Compare } from './columns';
import { continueSpl, fieldNeeds, splList, type SplResult, translateSpl } from './spl';
import { addSplunkDashboard, type SplunkView } from './splunk-dashboards';
import { type Macros, splRange } from './splparse';
import { queryName, type ShownQuery } from './widgets';

export type Settings = Record<string, string>;

/** What the searches of the imported files may refer to. */
export interface SplunkContext {
  macros: Macros;
  eventTypes: Map<string, string>;
  searches: Map<string, Settings>;
}

interface Alert {
  name: string;
  settings: Settings;
  from: string;
}

interface Conf {
  file: string;
  defaults: Settings;
  stanzas: Map<string, Settings>;
}

interface Found extends SplunkContext {
  alerts: Alert[];
  reports: string[];
  views: Map<string, SplunkView>;
  confs: Map<string, Conf>;
}

const DAY = 86_400;
const yes = (v: string | undefined) => /^(1|true|yes|on|t|y)$/i.test((v ?? '').trim());
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- files

/** `[name]` headings and `key = value` lines; a backslash at the end of a line continues the value. */
function parseConf(text: string): { defaults: Settings; stanzas: Array<{ name: string; settings: Settings }> } {
  const stanzas: Array<{ name: string; settings: Settings }> = [];
  const defaults: Settings = {};
  let current = defaults;
  for (const raw of text.replace(/\r\n?/g, '\n').split(/(?<!\\)\n/)) {
    const line = raw.replace(/\\\n/g, '\n').trim();
    if (!line || line.startsWith('#')) continue;
    const heading = /^\[(.*)\]$/.exec(line);
    if (heading) {
      const name = heading[1]!.trim();
      if (name === 'default') current = defaults;
      else stanzas.push({ name, settings: (current = {}) });
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) current[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  // Specification files describe stanzas called `<name>`.
  return { defaults, stanzas: stanzas.filter((s) => !/^<.*>$/.test(s.name)) };
}

const flat = (content: Record<string, unknown>): Settings =>
  Object.fromEntries(Object.entries(content).map(([k, v]) => [k, typeof v === 'boolean' ? (v ? '1' : '0') : Array.isArray(v) ? v.map(str).join(',') : isObject(v) ? JSON.stringify(v) : str(v)]));

/** `alert.track` alone doesn't make an alert: without a condition the search is a report. */
function hasCondition(c: Settings): boolean {
  if (c.alert_condition?.trim()) return true;
  const type = (c.counttype || c.alert_type || '').trim().toLowerCase();
  return type !== 'always' && Boolean((c.relation || c.alert_comparator || '').trim());
}

function addStanza(out: Found, name: string, settings: Settings, kind: 'macro' | 'event type' | 'search', from: string): void {
  if (kind === 'macro' || (settings.definition && !settings.search)) {
    if (settings.definition) out.macros.set(name.replace(/\s+/g, ''), { args: splList(settings.args ?? ''), definition: settings.definition, calculated: yes(settings.iseval) });
    return;
  }
  if (!settings.search) return;
  if (kind === 'event type') return void out.eventTypes.set(name, settings.search);
  out.searches.set(name, settings);
  if (hasCondition(settings)) out.alerts.push({ name, settings, from });
  else out.reports.push(name);
}

const kindOf = (text: string) => (/saved_?search/i.test(text) ? 'search' : /macros?\b/i.test(text) ? 'macro' : /event_?types?\b/i.test(text) ? 'event type' : 'search');

const baseName = (path: string) => path.replace(/^.*\//, '');

/** An app ships its settings in `default` and keeps changes in `local`, which win. */
const LAYER = /(^|\/)(default|local)(?=\/)/;
const isLocal = (file: string) => LAYER.exec(file)?.[2] === 'local';
const keyOf = (file: string, index: number) => (LAYER.test(file) ? file.replace(LAYER, '$1*') : `${index} ${file}`);

function collectEntry(out: Found, entry: Record<string, unknown>, file: string): void {
  const name = str(entry.name);
  const content = isObject(entry.content) ? entry.content : {};
  const data = str(content['eai:data']);
  if (data) {
    if (content.isDashboard !== false && content.isDashboard !== 0) out.views.set(`${out.views.size} ${name}`, { name, title: str(content.label), data, from: `${name} in ${file}` });
    return;
  }
  // The address of an entry ends with the kind and the name: …/configs/conf-macros/web_logs.
  addStanza(out, name, flat(content), kindOf(str(entry.id).split('/').at(-2) ?? ''), `${name} in ${file}`);
}

function collectJson(b: ImportBuilder, doc: unknown, file: string, key: string, out: Found): void {
  if (Array.isArray(doc)) return doc.forEach((d, i) => collectJson(b, d, file, `${key} ${i}`, out));
  if (!isObject(doc)) return;
  if (Array.isArray(doc.entry)) {
    const total = isObject(doc.paging) ? Number(doc.paging.total) : 0;
    if (total > doc.entry.length) b.skip(`Splunk returned ${doc.entry.length} of ${total} entries: ask for all of them with count=0`, file);
    return list(doc.entry).forEach((e) => collectEntry(out, e, file));
  }
  if (isObject(doc.visualizations) || (isObject(doc.dataSources) && isObject(doc.layout))) {
    out.views.set(key, { name: baseName(file).replace(/\.\w+$/, ''), title: str(doc.title), data: doc, from: file });
  }
}

function collect(b: ImportBuilder, text: string, file: string, key: string, out: Found): void {
  const body = text.replace(/^\uFEFF/, '').trim();
  if (body.startsWith('<')) {
    const root = /<([a-z:]+)[\s>]/i.exec(body.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, ''))?.[1]?.toLowerCase();
    if (root === 'dashboard' || root === 'form') out.views.set(key, { name: baseName(file).replace(/\.\w+$/, ''), data: body, from: file });
    else if (root === 'feed' || root === 'response') b.skip('This is an XML answer of Splunk’s REST API: ask for JSON with output_mode=json', file);
    else if (root === 'view') b.skip('Views in Splunk’s advanced XML can’t be imported: convert the view to a dashboard in Splunk first', file);
    return;
  }
  if (body.startsWith('{') || /^\[\s*[[{\]]/.test(body)) return collectJson(b, JSON.parse(body), file, key, out);
  const { defaults, stanzas } = parseConf(body);
  if (!stanzas.length || !(/saved_?search|macro|event_?type/i.test(baseName(file)) || stanzas.some((s) => s.settings.search || s.settings.definition))) return;
  const conf = out.confs.get(key) ?? { file, defaults: {}, stanzas: new Map<string, Settings>() };
  Object.assign(conf.defaults, defaults);
  for (const s of stanzas) conf.stanzas.set(s.name, { ...conf.stanzas.get(s.name), ...s.settings });
  out.confs.set(key, conf);
}

// ---------------------------------------------------------------- when and how often

/** Seconds between the runs of a cron schedule, near enough. */
function period(cron: string): number | null {
  const [minute, hour, day, , weekday] = cron.trim().split(/\s+/);
  if (!minute || !hour || !day || !weekday) return null;
  const times = (field: string, all: number) => {
    const step = /^(?:\*|\d+(?:-\d+)?)\/(\d+)$/.exec(field);
    return field === '*' ? all : step ? Math.max(1, Math.floor(all / Math.max(1, Number(step[1])))) : field.split(',').length;
  };
  if (day !== '*') return null;
  if (minute === '*' || minute.includes('/')) return 3600 / times(minute, 60);
  return hour === '*' || /[-/]/.test(hour) ? (3600 * (hour.includes('/') ? 24 / times(hour, 24) : 1)) / times(minute, 60) : DAY / times(hour, 24);
}

/** A schedule that pauses at night or at weekends, which a monitor doesn't. */
function pauses(cron: string): boolean {
  const [, hour, day, month, weekday] = cron.trim().split(/\s+/);
  if (!weekday) return false;
  return /[,-]/.test(hour!) || (weekday !== '*' && weekday !== '?') || (day !== '*' && day !== '?') || (month !== '*' && month !== '?');
}

function windowOf(c: Settings, r: SplResult, todos: Set<string>): number {
  if (r.conditions.length && r.overTime && r.span) return r.span;
  const range = r.window ?? (c['dispatch.earliest_time'] ? splRange(c['dispatch.earliest_time'], c['dispatch.latest_time'] || 'now') : null);
  if (!range || range < 0) {
    const every = clamp(period(c.cron_schedule ?? '') ?? 300, 300, DAY);
    todos.add(`The alert has no fixed time range: check that ${durationText(every)} of data is right`);
    return every;
  }
  if (range > 2 * DAY) todos.add(`Splunk looked at ${durationText(range)} of data; a monitor looks at 2 days at most: check the threshold`);
  return range;
}

// ---------------------------------------------------------------- conditions

const RELATIONS: Record<string, Compare | 'drops' | 'rises'> = {
  'greater than': '>',
  'less than': '<',
  'equal to': '=',
  'not equal to': '!=',
  'drops by': 'drops',
  'rises by': 'rises',
  'drops by perc': 'drops',
  'rises by perc': 'rises',
};

function convertCondition(alert: Alert, ctx: SplunkContext, todos: Set<string>): { checks: Check[]; result: SplResult } {
  const c = alert.settings;
  const custom = c.alert_condition?.trim();
  const type = (c.counttype || c.alert_type || '').trim().toLowerCase();
  const relation = custom ? 'greater than' : (c.relation || c.alert_comparator || '').trim().toLowerCase();
  const op = RELATIONS[relation];
  const amount = custom ? '0' : (c.quantity ?? c.alert_threshold ?? '').trim() || '0';
  const value = Number(amount.replace(/%$/, ''));
  if (!op || !Number.isFinite(value)) throw new Untranslatable(`its condition "${[type, relation, amount].filter(Boolean).join(' ')}" isn't one that Splunk documents`);
  const result = translateSpl(custom ? continueSpl(c.search!, custom) : c.search!, { macros: ctx.macros, eventTypes: ctx.eventTypes, maxGroups: 3 });
  const window = windowOf(c, result, todos);

  const count = (queries: ShownQuery[]): Check[] => {
    if (op !== 'drops' && op !== 'rises') return [check({ queries }, op, value, window)];
    const changeType = /%$/.test(amount) || relation.endsWith('perc') ? 'percent' : 'absolute';
    const compareToSeconds = clamp(Math.round(period(c.cron_schedule ?? '') ?? window), 60, 30 * DAY);
    const base = check({ queries }, op === 'drops' ? '<=' : '>=', op === 'drops' ? -value : value, window);
    return [{ ...base, detection: { mode: 'change', compareToSeconds, changeType } }];
  };

  if (result.events) {
    const field = type === 'number of hosts' ? 'host' : type === 'number of sources' ? '@splunk.source' : undefined;
    if (field === '@splunk.source') result.uses.splunk.add('source');
    const by = op === '>' && value === 0 && yes(c['alert.suppress']) ? splList(c['alert.suppress.fields'] ?? '').slice(0, 3) : [];
    const groups = by.length ? translateSpl(`${c.search!} | stats count by ${by.join(' ')}`, { macros: ctx.macros, eventTypes: ctx.eventTypes, maxGroups: 3 }).columns[0]?.queries[0]?.groupBy : undefined;
    if (c['alert.digest_mode'] !== undefined && !yes(c['alert.digest_mode'])) todos.add('Splunk alerted once for every line it found; the monitor opens one alert, which lasts as long as lines keep coming');
    return { result, checks: count([{ source: 'logs', query: result.events.query, groupBy: groups, measure: field ? { agg: 'cardinality', field } : { agg: 'count' } }]) };
  }
  if (result.conditions.length) {
    if (op === '=' ? value === 0 : op === '<' && value === 1) {
      if (result.by.length || result.conditions.length > 1) throw new Untranslatable('it alerts when no row of a table meets several conditions');
      return { result, checks: conditionChecks(result.conditions[0]!.map((x) => [{ ...x, op: OPPOSITE[x.op] }]), window, todos) };
    }
    if (op !== '>' && op !== '!=') throw new Untranslatable(`it compares the number of rows that meet its conditions (${relation} ${amount})`);
    if (value > 0) todos.add(`Splunk alerted when more than ${amount} rows met the condition; the monitor alerts for each one that does`);
    return { result, checks: conditionChecks(result.conditions, window, todos) };
  }
  const first = result.columns[0]?.queries[0];
  if (!result.by.length || result.overTime || !first || first.source === 'metrics') {
    throw new Untranslatable('its search always returns a row, so Splunk alerted on every run: create a monitor with a threshold for the value');
  }
  if ((op === '>' || op === '!=') && value === 0) return { result, checks: count([{ ...first, measure: { agg: 'count' } }]) };
  if (first.groupBy?.length !== 1) throw new Untranslatable(`it counts the combinations of ${result.by.join(' and ')}`);
  return { result, checks: count([{ source: first.source, query: first.query, measure: { agg: 'cardinality', field: first.groupBy[0]! } }]) };
}

// ---------------------------------------------------------------- the rest of an alert

const SEVERITIES: Record<string, Severity> = { '1': 'info', '2': 'info', '3': 'warning', '4': 'high', '5': 'critical', '6': 'critical' };
const DEFAULT_MESSAGE = /^\s*The (alert condition|scheduled report)[^\n]*\$name\$[^\n]*$/i;

function messageOf(c: Settings, result: SplResult, checks: Check[], todos: Set<string>): string | undefined {
  const own = [c['action.email.message.alert'], c['action.slack.param.message'], c['action.msteams.param.message']].find((m) => m?.trim() && !DEFAULT_MESSAGE.test(m));
  const groups = new Map(result.by.map((name, i) => [name, checks[0]?.queries[0]?.groupBy?.[i] ?? name]));
  const values = new Set(result.columns.map((x) => x.name));
  const dropped: string[] = [];
  const text = [c.description, own]
    .filter((t) => t?.trim())
    .join('\n\n')
    .replace(/\$([\w.:{}@-]+)(?:\|[a-z]+)?\$/gi, (_all, token: string) => {
      const field = /^result\.(.+)$/.exec(token)?.[1];
      if (field) {
        if (groups.has(field)) return `{{group.${groups.get(field)}}}`;
        if (values.has(field) || field === 'count') return '{{value}}';
      } else if (token === 'name') return '{{monitor.name}}';
      else if (token === 'job.resultCount') return '{{value}}';
      else if (token === 'description') return '';
      else if (token === 'search') return c.search!;
      else if (/^(results?[._]?(link|url)|view_link|job\.link|alert\.url)$/i.test(token)) return '{{monitor.url}}';
      else if (/^trigger_(time|date|timeHMS)$/i.test(token)) return '{{last_triggered_at}}';
      dropped.push(`$${token}$`);
      return '';
    })
    .trim();
  if (dropped.length) todos.add(`The message used ${[...new Set(dropped)].join(', ')}, which a monitor doesn't have: check its wording`);
  return text || undefined;
}

/** Who was told: names that `channelMap` can point to channels. */
function receivers(c: Settings): Array<{ action: string; names: string[] }> {
  const named = splList(c.actions ?? '');
  const actions = new Set([...named, ...Object.keys(c).flatMap((k) => (/^action\.(\w+)$/.test(k) && yes(c[k]) ? [k.slice(7)] : []))]);
  const to: Record<string, string | undefined> = {
    email: [c['action.email.to'], c['action.email.cc'], c['action.email.bcc']].filter(Boolean).join(','),
    slack: c['action.slack.param.channel'],
    webhook: c['action.webhook.param.url'],
  };
  return [...actions].map((action) => ({ action, names: (to[action] ?? '').split(/[,;]/).map((x) => x.trim()).filter((x) => x && !x.includes('$')) }));
}

const NOT_A_MESSAGE = /^(summary_index|summary_metric_index|lookup|populate_lookup|logevent|rss|script|notable|risk)$/;

function channelsOf(c: Settings, map: Record<string, string>, todos: Set<string>): string[] {
  const out = new Set<string>();
  const unknown: string[] = [];
  const others: string[] = [];
  for (const { action, names } of receivers(c)) {
    if (NOT_A_MESSAGE.test(action)) {
      others.push(action);
      continue;
    }
    for (const name of names.length ? names : [action]) {
      const channel = map[name] ?? map[name.replace(/^#/, '')] ?? map[action];
      if (channel) out.add(channel);
      else unknown.push(name === action ? name : `${name} (${action})`);
    }
  }
  if (!out.size && map.default) return [map.default];
  if (unknown.length) todos.add(`Splunk told ${unknown.join(', ')}: map these to notification channels, or add channels to the monitor`);
  if (others.length) todos.add(`Splunk also ran ${others.join(', ')} when it alerted: a workflow can take that over`);
  return [...out];
}

const seconds = (text: string | undefined) => {
  const m = /^(\d+)([smhd]?)$/.exec((text ?? '').trim());
  return m ? Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: DAY }[m[2] || 's'] ?? 1) : null;
};

function convertAlert(b: ImportBuilder, alert: Alert, ctx: SplunkContext, map: Record<string, string>): void {
  const c = alert.settings;
  const todos = new Set<string>();
  try {
    const { checks, result } = convertCondition(alert, ctx, todos);
    for (const t of result.todos) todos.add(t);
    fieldNeeds(result.uses, todos);
    if (pauses(c.cron_schedule ?? '')) todos.add(`Splunk ran this alert only at certain times (${c.cron_schedule!.trim()}); the monitor always runs: add a maintenance window if that matters`);
    const quiet = yes(c['alert.suppress']) ? seconds(c['alert.suppress.period']) : null;
    const scheduled = c.enableSched ?? c.is_scheduled;
    addMonitors(
      b,
      {
        name: alert.name,
        severity: SEVERITIES[(c['alert.severity'] ?? '').trim()] ?? 'warning',
        channels: channelsOf(c, map, todos),
        message: messageOf(c, result, checks, todos),
        enabled: !yes(c.disabled) && (scheduled === undefined || yes(scheduled)),
        renotifyMinutes: quiet && quiet >= 60 ? quiet / 60 : undefined,
        from: alert.from,
      },
      checks,
      todos,
    );
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    b.skip(refusal(err, c.search!), alert.name, 'Monitor');
  }
}

// ---------------------------------------------------------------- everything together

/** Splunk alerts and dashboards, from an app's .conf and XML files, Dashboard Studio or the REST API. */
export function importSplunk(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('splunk', 'splunk-import');
  const found: Found = { alerts: [], reports: [], views: new Map(), macros: new Map(), eventTypes: new Map(), searches: new Map(), confs: new Map() };
  const empty: string[] = [];
  const layers = files.map((f, i) => ({ text: f.text, file: f.name ?? 'the file', key: keyOf(f.name ?? '', i) })).sort((x, y) => Number(isLocal(x.file)) - Number(isLocal(y.file)));
  const size = () => found.searches.size + found.views.size + found.macros.size + found.eventTypes.size + b.skipped.length;
  for (const { text, file, key } of layers) {
    const before = size();
    try {
      collect(b, text, file, key, found);
    } catch (err) {
      b.skip(`The file can't be read: ${(err as Error).message}`, file);
    }
    if (size() === before && !found.confs.has(key) && !found.views.has(key)) empty.push(file);
  }
  for (const { file, defaults, stanzas } of found.confs.values()) {
    for (const [name, settings] of stanzas) addStanza(found, name, { ...defaults, ...settings }, kindOf(baseName(file)), `${name} in ${file}`);
  }
  if (empty.length === 1) b.skip('No alerts, dashboards, macros or event types were found in this file', empty[0]);
  else if (empty.length) b.skip(`${empty.length} files hold no alerts, dashboards, macros or event types: ${empty.slice(0, 5).map(baseName).join(', ')}${empty.length > 5 ? ` and ${empty.length - 5} more` : ''}`);
  for (const a of found.alerts) convertAlert(b, a, found, opts.channelMap ?? {});
  for (const v of found.views.values()) addSplunkDashboard(b, v, found);
  if (found.reports.length) {
    const names = found.reports.slice(0, 10).join(', ');
    const more = found.reports.length > 10 ? ` and ${found.reports.length - 10} more` : '';
    b.skip(`${plural(found.reports.length, 'saved search has', 'saved searches have')} no alert condition, so there is nothing to monitor: ${names}${more}. Save the searches you still need as views in the log explorer`);
  }
  return b.result();
}
