// The built-in model: a deterministic, offline stand-in for an LLM so the assistant works without a
// key (demos, air-gapped installs, tests). It picks tools from keywords and the page context, follows
// the tools' suggested next steps when asked "why", and writes the answer from the tool results:
// their summaries, key findings and facts, which already carry the citation markers.
import type { AiContext } from '../shared/assistant';
import type { Role } from '../shared/types';
import type { ChatMessage, ModelToolCall, ToolSpec } from './providers';

export interface DemoHints {
  /** Known telemetry services, to spot them in questions. */
  services?: string[];
  context?: AiContext;
  now?: number;
  role?: Role;
}

interface Call {
  tool: string;
  args: Record<string, unknown>;
}

interface Plan {
  calls: Call[];
  /** The user wants a cause, not a lookup: follow the evidence for another round or two. */
  deep: boolean;
  /** The user asks what to do: lead with next steps. */
  advice: boolean;
  greeting: boolean;
  service: string | null;
  alertId: number | null;
  incidentRef: string | null;
  /** The answer needs a detail the user did not give. */
  ask: string | null;
}

interface Result {
  name: string;
  args: Record<string, unknown>;
  body: {
    summary?: string;
    insight?: string;
    facts?: string[];
    sources?: Array<{ ref: number; title: string }>;
    suggested_next?: Call[];
    data?: unknown;
    proposed_action?: { title: string; changes?: Array<{ field: string; before?: string | null; after: string }> };
    applied?: { message: string; url?: string };
    error?: string;
  };
}

const TITLES: Record<string, string> = {
  get_overview: 'Overview',
  list_alerts: 'Alerts',
  get_alert: 'Alert',
  list_incidents: 'Incidents',
  get_incident: 'Incident',
  find_similar_incidents: 'Similar incidents',
  get_service: 'Service health',
  list_services: 'Services',
  get_oncall: 'On call',
  list_monitors: 'Monitors',
  get_slos: 'SLOs',
  list_metrics: 'Metrics',
  query_metrics: 'Time series',
  search_logs: 'Logs',
  find_traces: 'Traces',
  get_trace: 'Trace',
  get_change_events: 'Changes',
  get_insights: 'Insights',
  run_insights_analysis: 'What is different',
  list_dashboards: 'Dashboards',
  explain_dashboard: 'Dashboard',
};

/** Findings ranked by how directly they explain a problem. */
const INSIGHT_RANK = ['get_change_events', 'get_service', 'list_services', 'search_logs', 'run_insights_analysis', 'get_trace', 'find_traces', 'get_insights', 'query_metrics', 'find_similar_incidents', 'get_overview'];

const MAX_CALLS = 4;

// ------------------------------------------------------------------------------------------ parsing the question

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function servicesIn(text: string, known: string[]): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const name of [...known].sort((a, b) => b.length - a.length)) {
    if (name.length < 3) continue;
    if (new RegExp(`(^|[^\\w-])${escapeRe(name.toLowerCase())}($|[^\\w-])`).test(lower) && !out.some((o) => o.includes(name))) out.push(name);
  }
  return out;
}

const UNIT: Record<string, string> = { m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm', h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', d: 'd', day: 'd', days: 'd', w: 'w', week: 'w', weeks: 'w' };

/** "last 4 hours" → "4h", "past day" → "1d", "today" → "24h". */
export function rangeIn(text: string): string | null {
  const m = /\b(?:last|past|previous|over the last|in the last)\s+(\d+)?\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?)\b/i.exec(text);
  if (m) return `${m[1] ?? '1'}${UNIT[m[2]!.toLowerCase()] ?? 'h'}`;
  const n = /\b(\d+)\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?)\s+ago\b/i.exec(text);
  if (n) return `${n[1]}${UNIT[n[2]!.toLowerCase()] ?? 'h'}`;
  if (/\btoday\b/i.test(text)) return '24h';
  if (/\byesterday\b/i.test(text)) return '48h';
  if (/\bthis week\b/i.test(text)) return '7d';
  return null;
}

const quoted = (text: string) => /["“']([^"”']{2,})["”']/.exec(text)?.[1] ?? null;
const after = (text: string, re: RegExp) => re.exec(text)?.[1]?.trim().replace(/^["“']|["”'.]+$/g, '') || null;

function thresholdIn(text: string): { value: number; unit: string } | null {
  const m = /\b(?:above|over|exceeds?|more than|greater than|higher than|>=?|crosses|hits)\s*(\d+(?:\.\d+)?)\s*(%|ms|s\b|sec(?:onds?)?|percent)?/i.exec(text);
  if (!m) return null;
  let value = Number(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 's' || unit.startsWith('sec')) value *= 1000;
  return { value, unit: unit === 'percent' ? '%' : unit.startsWith('s') ? 'ms' : unit };
}

function hostIn(text: string): string | null {
  const url = /https?:\/\/([^\s/:?#)]+)/i.exec(text)?.[1];
  if (url) return url;
  return /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,})\b/i.exec(text.replace(/\S+@\S+/g, ''))?.[1] ?? null;
}

function draftPlan(question: string, hints: DemoHints): Plan {
  const q = question.trim();
  const has = (re: RegExp) => re.test(q);
  const ctx = hints.context ?? {};
  const named = servicesIn(q, hints.services ?? []);
  const explicitAlert = /\balerts?\s*#?\s*(\d{1,9})\b/i.exec(q)?.[1] ?? /(?:^|\s)#(\d{1,9})\b/.exec(q)?.[1];
  const explicitIncident = /\bINC-?\s*(\d{1,9})\b/i.exec(q)?.[1];
  const explicitTrace = /\b([0-9a-f]{32}|[0-9a-f]{16})\b/i.exec(q)?.[1];
  const mentionsOther = Boolean(explicitAlert || explicitIncident || explicitTrace || named.length);
  // "this", "it", or nothing specific: the question is about what is on screen.
  const aboutPage = !mentionsOther || has(/\b(this|it|here|current)\b/i);
  const alertId = explicitAlert ? Number(explicitAlert) : aboutPage && ctx.alertId ? ctx.alertId : null;
  const incidentRef = explicitIncident ? `INC-${explicitIncident}` : aboutPage && ctx.incidentRef ? ctx.incidentRef : null;
  const traceId = explicitTrace ?? (aboutPage && ctx.traceId ? ctx.traceId : null);
  const service = named[0] ?? (aboutPage ? (ctx.service ?? null) : null);
  const range = rangeIn(q);
  const r = range ? { range } : {};
  const errorsWanted = has(/\b(errors?|fail(ing|ed|ures?)?|broken|5\d\d|exceptions?|crash)/i);
  const advice = has(
    /\bwhat (should|do|can|would) (i|we|you)\b.{0,20}\b(do|try|check|look at)\b|\bnext steps?\b|\bwhat (now|next)\b|\bdo next\b|\bhow (do|can|should) (i|we) (fix|mitigate|resolve|stop|handle|recover)\b|\bhow to (fix|mitigate|resolve|stop|recover)\b|\brecommend\w*|\bsuggestions?\b|\badvi[cs]e\b|\bmitigat\w*|\bremediat\w*/i,
  );
  const deep = advice || has(/\b(why|root cause|causes?d?|investigat\w*|diagnos\w*|debug\w*|troubleshoot\w*|what('?s| is) wrong|what happened|explain|figure out|going on with)\b/i);
  const out: Plan = { calls: [], deep, advice, greeting: false, service, alertId, incidentRef, ask: null };
  const add = (tool: string, args: Record<string, unknown> = {}) => {
    if (!out.calls.some((c) => c.tool === tool)) out.calls.push({ tool, args });
  };

  if (/^\s*(hi|hello|hey|thanks|thank you|help|what can you do|who are you)\b[\s!?.]*$/i.test(q)) {
    out.greeting = true;
    return out;
  }

  // ---- actions (proposed for confirmation)
  if (has(/\b(ack|acknowledge)\b/i)) {
    if (alertId) {
      const note = after(q, /\b(?:saying|with (?:a |the )?note|note)[:\s]+(.+)$/i);
      add('ack_alert', { id: alertId, ...(note ? { note } : {}) });
    } else add('list_alerts', { status: 'triggered' });
    return out;
  }
  if (has(/\b(add|post|leave|write|put)\b.{0,40}\bnotes?\b/i) && incidentRef) {
    const body = quoted(q) ?? after(q, /\b(?:saying|that says|with|:)\s+(.+)$/i);
    if (body) add('add_incident_note', { ref: incidentRef, body });
    else out.ask = `What should the note on ${incidentRef} say?`;
    return out;
  }
  if (has(/\bnote ?books?\b|\bsave (this|that|it|the (answer|analysis|findings|summary))\b/i)) {
    const title = quoted(q) ?? after(q, /\b(?:called|named|titled|as)\s+["“]?([^"”]+?)["”]?\s*$/i);
    add('create_notebook', { title: title && !/^a\s+note ?book$/i.test(title) ? title.slice(0, 200) : `Notes${service ? `: ${service}` : ''} (${new Date(hints.now ?? Date.now()).toISOString().slice(0, 10)})` });
    return out;
  }
  if (has(/\b(create|add|set ?up|make|configure|start|watch)\b.{0,50}\b(monitors?|checks?|alerts?|alerting|watch)\b|\bmonitor (the |our |my )?(cert|certificate|ssl|tls|url|endpoint|site|website|api)\b|\b(alert|page|notify|tell) (me|us)\b.{0,20}\b(if|when)\b/i)) {
    const url = /https?:\/\/[^\s)'"<>]+/i.exec(q)?.[0]?.replace(/[.,;]+$/, '');
    const th = thresholdIn(q);
    const sev = /\b(critical|high|warning)\b/i.exec(q)?.[1]?.toLowerCase();
    const base = { ...(sev ? { severity: sev } : {}) };
    if (has(/\b(cert|certificate|ssl|tls|expir\w*)\b/i)) {
      const host = hostIn(q);
      if (!host) out.ask = 'Which host name should I watch the certificate of?';
      else add('create_monitor', { type: 'tls', host, ...(/(\d+)\s*days?/i.exec(q) ? { minDaysRemaining: Number(/(\d+)\s*days?/i.exec(q)![1]) } : {}), ...base });
    } else if (url) {
      const keyword = after(q, /\b(?:contains?|containing|keyword|shows?|with the text)\s+["“]?([^"”]+?)["”]?(?:\s|$)/i);
      add('create_monitor', { type: 'http', url, ...(keyword ? { keyword } : {}), ...base });
    } else if (service && has(/\b(error rate|errors?|latency|p95|slow\w*|fail\w*)\b/i)) {
      const latency = has(/\b(latency|p95|slow\w*)\b/i);
      add('create_monitor', { type: 'apm', service, signal: latency ? 'latency_p95' : 'error_rate', ...(th ? { threshold: th.value } : {}), ...base });
    } else if (has(/\blogs?\b/i)) {
      const query = quoted(q) ?? (service ? `service:${service} status:error` : 'status:error');
      add('create_monitor', { type: 'log', query, ...(th ? { threshold: th.value } : {}), ...base });
    } else if (/\b(?:avg|sum|min|max|p\d\d):[\w.]+(?:\{[^}]*\})?/i.test(q)) {
      const query = /\b(?:avg|sum|min|max|p\d\d):[\w.]+(?:\{[^}]*\})?(?:\s+by\s+\{[^}]*\})?/i.exec(q)![0];
      if (!th) out.ask = `Above which value of ${query} should the monitor alert?`;
      else add('create_monitor', { type: 'metric', query, threshold: th.value, ...base });
    } else out.ask = 'What should the monitor watch? For example a URL ("https://shop.example.com/health"), a certificate ("the TLS certificate of shop.example.com"), a service error rate ("checkout error rate above 5%") or logs.';
    return out;
  }

  // ---- lookups
  if (!service && has(/\b(which|what|top|most|worst|highest|busiest|slowest)\b.{0,30}\bservices?\b|\bservices?\b.{0,40}\b(most|highest|worst|slowest|busiest)\b/i)) {
    const sort = has(/\bslow\w*|\blatency\b|\bp9[59]\b/i)
      ? 'latency'
      : has(/\b(error|failure) rates?\b/i)
        ? 'error_rate'
        : has(/\berrors?\b|\bfail\w*|\bbroken\b/i)
          ? 'errors'
          : has(/\bbusiest\b|\btraffic\b|\bthroughput\b|\brequests\b|\bload\b/i)
            ? 'requests'
            : 'errors';
    add('list_services', { sort, ...r });
  }
  if (has(/\bon[- ]?call\b|\bwho('?s| is) (paged|on duty|responding|carrying|handling)\b|\bescalat\w*/i)) add('get_oncall', service ? { service } : {});
  if (has(/\bsimilar\b|happened before|seen (this|it) before|\bpast incidents?\b|\blast time\b|\bprevious(ly)? incidents?\b/i))
    add('find_similar_incidents', incidentRef ? { ref: incidentRef } : { text: q.slice(0, 1000) });
  if (incidentRef && (explicitIncident || has(/\bincident\b/i) || ctx.incidentRef)) add('get_incident', { ref: incidentRef });
  else if (has(/\bincidents?\b|\bsev-?\d\b/i)) add('list_incidents', { status: has(/\b(resolved|closed|past|previous|last week|history)\b/i) ? 'resolved' : has(/\b(all|recent)\b/i) ? 'all' : 'open' });
  if (alertId && (explicitAlert || has(/\balert\b/i) || ctx.alertId)) add('get_alert', { id: alertId });
  else if (has(/\balerts?\b|\bpag(es|ed|ing)\b|\bfiring\b|\btriggered\b/i))
    add('list_alerts', {
      status: has(/\bresolved\b/i) ? 'resolved' : has(/\btriggered|unacknowledged|firing\b/i) ? 'triggered' : 'open',
      ...(/\b(critical|high|warning)\b/i.exec(q) ? { severity: /\b(critical|high|warning)\b/i.exec(q)![1]!.toLowerCase() } : {}),
    });
  if (has(/\bmonitors?\b|\buptime\b|\bsynthetics?\b|\bbrowser (checks?|tests?)\b|\bcert(ificate)?s?\b|\bssl\b|\btls\b|\bheartbeats?\b|\bchecks?\b|\bis \S+ (up|down)\b/i)) {
    const type = has(/\bcert(ificate)?s?\b|\bssl\b|\btls\b/i) ? 'tls' : has(/\bsynthetics?|browser\b/i) ? 'browser' : has(/\bheartbeats?\b/i) ? 'heartbeat' : undefined;
    add('list_monitors', { status: has(/\b(down|fail\w*|broken|problems?|red|unhealthy|degraded|wrong)\b/i) ? 'problems' : 'all', ...(type ? { type } : {}) });
  }
  if (has(/\bslos?\b|\berror budgets?\b|\bslis?\b|\bburn(ing)?\b|\bobjectives?\b/i)) add('get_slos', {});
  if (has(/\bdeploy\w*|\breleas\w*|\brollouts?\b|\brolled out\b|\bship(ped)?\b|\bwhat changed\b|\bchanges?\b|\bconfig\w*\b|\bfeature flags?\b|\bversions?\b/i))
    add('get_change_events', { ...(service ? { service } : {}), ...r });
  if (traceId) add('get_trace', { traceId });
  if (has(/\blogs?\b|\blog lines?\b|\bexceptions?\b|\bstack ?traces?\b|\berror messages?\b/i)) {
    const terms = [service ? `service:${service}` : '', errorsWanted || deep ? 'status:error' : ''].filter(Boolean);
    add('search_logs', { query: terms.join(' '), ...r });
  }
  if (!traceId && has(/\btraces?\b|\bspans?\b|\bslow(est|er)?\b|\blatency\b|\brequests?\b|\bendpoints?\b|\bp9[59]\b/i))
    add('find_traces', { ...(service ? { service } : {}), ...(errorsWanted ? { errors: true } : {}), sort: has(/\bslow(est|er)?\b|\blatency\b|\bp9[59]\b/i) ? 'duration' : 'time', ...r });
  const expr = /\b(?:avg|sum|min|max|p\d\d|count):[\w.]+(?:\{[^}]*\})?(?:\s+by\s+\{[^}]*\})?/i.exec(q)?.[0];
  if (expr) add('query_metrics', { query: expr, ...r });
  else if (has(/\bmetrics?\b|\bcpu\b|\bmemory\b|\bdisk\b|\bnetwork\b|\bthroughput\b|\bheap\b|\bgc\b/i)) {
    const word = /\b(cpu|memory|mem|disk|network|net|heap|gc|throughput|http|db|queue)\b/i.exec(q)?.[1]?.toLowerCase();
    add('list_metrics', word ? { q: word === 'memory' ? 'mem' : word } : {});
  }
  if (has(/\bdashboards?\b/i)) {
    if (ctx.dashboardId && aboutPage) add('explain_dashboard', { id: ctx.dashboardId, ...r });
    else add('list_dashboards', quoted(q) ? { q: quoted(q) } : {});
  }
  if (has(/\banomal\w*|\binsights?\b|\bunusual\b|\boutliers?\b|\bspikes?\b|\bwatchdog\b/i)) add('get_insights', { ...(service ? { service } : {}), ...r });
  if (has(/\bdifferent\b|\bin common\b|\bcorrelat\w*|\bwhich (version|host|region|customer|endpoint|pod)s?\b|\bdimensions?\b/i))
    add('run_insights_analysis', { query: `${service ? `service:${service} ` : ''}status:error`, ...r });
  if (service && (deep || has(/\bhealth\w*\b|\bhow('?s| is| are)\b|\bdoing\b|\bstatus\b|\berror rates?\b|\berrors?\b|\blatency\b|\bdown\b|\bbroken\b|\bfail\w*|\bwrong\b|\bproblems?\b|\bowns?\b|\bowner\b|\brunbook\b/i)))
    add('get_service', { name: service, ...r });
  if (!out.calls.length && has(/\boverview\b|\bwhat('?s| is) (going on|happening|broken|on fire|wrong)\b|\banything (wrong|broken|on fire)\b|\bstatus\b|\bsummar\w*\b|\bhealth\w*\b|\btoday\b|\bstate of\b|\bbusy\b/i) && !ctx.alertId && !ctx.incidentRef)
    add('get_overview');

  // ---- "why" questions gather the usual suspects up front.
  if (deep && service) {
    add('get_service', { name: service, ...r });
    add('get_change_events', { service, ...(range ? r : { range: '6h' }) });
    add('search_logs', { query: `service:${service} status:error`, ...r });
  }
  if (deep && incidentRef && !explicitAlert) add('find_similar_incidents', { ref: incidentRef });

  // ---- nothing matched: use what is on screen.
  if (!out.calls.length) {
    if (ctx.alertId) add('get_alert', { id: ctx.alertId });
    else if (ctx.incidentRef) add('get_incident', { ref: ctx.incidentRef });
    else if (ctx.traceId) add('get_trace', { traceId: ctx.traceId });
    else if (ctx.dashboardId) add('explain_dashboard', { id: ctx.dashboardId, ...r });
    else if (ctx.service) add('get_service', { name: ctx.service, ...r });
    else if (ctx.query && ctx.path?.startsWith('/logs')) add('search_logs', { query: ctx.query, ...r });
    else if (ctx.query && ctx.path?.startsWith('/apm')) add('find_traces', { query: ctx.query, ...r });
    else if (ctx.query && ctx.path?.startsWith('/metrics')) add('query_metrics', { query: ctx.query, ...r });
    else add('get_overview');
    if ((ctx.alertId || ctx.incidentRef) && !out.deep && has(/\b(summar\w*|what|tell|status|explain|going on|happen\w*)\b/i)) out.deep = true;
  }
  return out;
}

const WRITE_TOOLS = new Set(['ack_alert', 'add_incident_note', 'create_monitor', 'create_notebook']);

/** Keeps the calls to tools the caller may use; a change they may not make is explained instead. */
function plan(question: string, hints: DemoHints, available: Set<string>): Plan {
  const out = draftPlan(question, hints);
  if (!available.size) return { ...out, calls: out.calls.slice(0, MAX_CALLS) };
  const denied = out.calls.find((c) => !available.has(c.tool) && WRITE_TOOLS.has(c.tool));
  out.calls = out.calls.filter((c) => available.has(c.tool)).slice(0, MAX_CALLS);
  if (denied && !out.calls.length && !out.ask)
    out.ask = `I can't prepare that change for you: ${denied.tool.replace(/_/g, ' ')} needs the responder role and yours is ${hints.role ?? 'viewer'}. Ask a responder or an admin, or I can look things up for you instead.`;
  return out;
}

// ------------------------------------------------------------------------------------------ conversation state

function results(turn: ChatMessage[]): Result[] {
  const asked = new Map<string, Call>();
  for (const m of turn) if (m.role === 'assistant') for (const c of m.toolCalls ?? []) asked.set(c.id, { tool: c.name, args: c.args });
  const out: Result[] = [];
  for (const m of turn) {
    if (m.role !== 'tool') continue;
    const call = asked.get(m.toolCallId ?? '');
    let body: Result['body'];
    try {
      body = JSON.parse(m.content) as Result['body'];
    } catch {
      body = { summary: m.content.slice(0, 300) };
    }
    out.push({ name: call?.tool ?? m.toolName ?? 'tool', args: call?.args ?? {}, body });
  }
  return out;
}

const callKey = (c: Call) => `${c.tool}:${JSON.stringify(c.args, Object.keys(c.args).sort())}`;

function followUps(res: Result[], p: Plan, available: Set<string>): Call[] {
  const done = new Set(res.map((r) => callKey({ tool: r.name, args: r.args })));
  const doneTools = new Set(res.map((r) => r.name));
  const out: Call[] = [];
  const push = (c: Call) => {
    if (out.length >= MAX_CALLS || !available.has(c.tool) || done.has(callKey(c)) || out.some((o) => callKey(o) === callKey(c))) return;
    // One look per kind of evidence is enough for the built-in model.
    if (doneTools.has(c.tool) && c.tool !== 'get_trace') return;
    out.push(c);
  };
  const svc =
    p.service ??
    res.flatMap((r) => r.body.suggested_next ?? []).map((n) => (n.tool === 'get_service' ? n.args.name : n.args.service)).find((s): s is string => typeof s === 'string') ??
    null;
  for (const r of res) for (const n of r.body.suggested_next ?? []) push(n);
  if (svc) {
    push({ tool: 'get_change_events', args: { service: svc, range: '6h' } });
    push({ tool: 'search_logs', args: { query: `service:${svc} status:error` } });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ writing the answer

const sentence = (s: string) => {
  const t = s.trim();
  if (!t) return t;
  const cap = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?)\]]$/.test(cap) && !/\[\d+\]$/.test(cap) ? cap : `${cap}.`;
};
const firstRef = (r: Result) => (r.body.sources?.[0] ? ` [${r.body.sources[0].ref}]` : '');

function greeting(available: Set<string>): string {
  const writes = ['ack_alert', 'create_monitor', 'create_notebook', 'add_incident_note'].filter((t) => available.has(t));
  return [
    "Hi! I'm Opsvorn's assistant. I can look across your alerts, incidents, on-call schedules, monitors, metrics, logs, traces, changes and SLOs, and every claim I make links to the exact view behind it.",
    '',
    'Try asking:',
    '- "What is going on right now?"',
    '- "Why is checkout failing?"',
    '- "Who is on call for payments?"',
    '- "Show slow traces for search in the last hour"',
    '- "What changed in the last 6 hours?"',
    ...(writes.length ? ['', `I can also prepare changes for you to confirm: ${writes.map((w) => w.replace(/_/g, ' ')).join(', ')}.`] : []),
  ].join('\n');
}

interface IncidentData {
  key: string;
  commander: string | null;
  resolvedAt: string | null;
  alerts: Array<{ id: number; summary: string; status: string }>;
}

const refTo = (r: Result, title: RegExp) => {
  const s = r.body.sources?.find((x) => title.test(x.title));
  return s ? ` [${s.ref}]` : firstRef(r);
};

function nextSteps(res: Result[], p: Plan, hints: DemoHints, available: Set<string>): string[] {
  const steps: string[] = [];
  const ok = res.filter((r) => !r.body.error);
  const incResult = ok.find((r) => r.name === 'get_incident');
  const inc = incResult?.body.data as IncidentData | undefined;
  const open = inc && !inc.resolvedAt;

  // Stop the paging first, then make sure someone runs the response.
  const alert = p.alertId ?? (hints.context?.alertId || null);
  if (alert && available.has('ack_alert') && !ok.some((r) => r.name === 'get_alert' && /\b(acknowledged|resolved)\b/.test(r.body.summary ?? '')))
    steps.push(`Acknowledge alert #${alert} to stop the escalation (ask me to "acknowledge alert #${alert}").`);
  const paging = open && !alert ? inc.alerts.find((a) => a.status === 'triggered') : undefined;
  if (paging && available.has('ack_alert'))
    steps.push(`Acknowledge alert #${paging.id}${refTo(incResult!, new RegExp(`^Alert #${paging.id}:`))}, it is still paging (ask me to "acknowledge alert #${paging.id}").`);
  if (open && !inc.commander) steps.push(`Assign an incident commander for ${inc.key}${firstRef(incResult!)} so one person coordinates the response.`);

  const change = ok.find((r) => r.name === 'get_change_events' && r.body.insight);
  if (change) steps.push(`Line the deployment up with the start of the errors${firstRef(change)}; if they match, roll it back or disable the change.`);
  const dep = ok.find((r) => r.name === 'get_service' && /dependency/i.test(r.body.insight ?? ''));
  if (dep) {
    const name = /\bdependency ([\w.:/-]+)/i.exec(dep.body.insight ?? '')?.[1];
    steps.push(`Check ${name ? `${name}'s` : "the failing dependency's"} own status${refTo(dep, /service map/i)}; tighter timeouts, retries or a failover keep it from taking requests down.`);
  }
  const similar = ok.find((r) => r.name === 'find_similar_incidents' && r.body.insight);
  if (similar) {
    const key = /\((INC-\d+)\)/.exec(similar.body.insight ?? '')?.[1];
    steps.push(`See whether what fixed ${key ?? 'the similar incident'}${firstRef(similar)} applies here.`);
  }
  const logs = ok.find((r) => r.name === 'search_logs' && (r.body.facts?.length ?? 0) > 0);
  if (logs) steps.push(`Read the full error messages behind the top log pattern${firstRef(logs)}.`);
  const trace = ok.find((r) => (r.name === 'find_traces' || r.name === 'get_trace') && (r.body.sources?.length ?? 0) > 0);
  if (trace) steps.push(`Open a failing trace${firstRef(trace)} to see which span fails first.`);
  if (!steps.length && p.service) steps.push(`Ask me "what changed in ${p.service}?" or "show ${p.service} error logs" to dig further.`);
  const note =
    open && p.advice && available.has('add_incident_note')
      ? `Write what you find on the ${inc.key} timeline so everyone works from the same facts (ask me to "add a note to ${inc.key} saying …").`
      : null;
  const limit = p.advice ? 5 : 4;
  return note ? [...steps.slice(0, limit - 1), note] : steps.slice(0, limit);
}

function compose(p: Plan, res: Result[], hints: DemoHints, available: Set<string>): string {
  if (p.greeting) return greeting(available);
  if (p.ask && !res.length) return p.ask;
  if (!res.length) {
    if (!available.size) return "I can't look anything up right now (no tools are available to you here), so I can't answer that reliably.";
    return 'I could not find anything to look at for that question. Try naming a service, an alert (#12) or an incident (INC-7).';
  }

  const lines: string[] = [];
  const ok = res.filter((r) => !r.body.error);
  const failed = res.filter((r) => r.body.error);

  // Write tools: describe the change waiting for confirmation (or done, over MCP).
  const proposed = ok.filter((r) => r.body.proposed_action);
  const applied = ok.filter((r) => r.body.applied);
  for (const r of proposed) {
    const a = r.body.proposed_action!;
    lines.push(`I've prepared **${a.title}**. Nothing has changed yet: review it below and press **Apply** to confirm, or **Dismiss**.`);
    if (a.changes?.length) lines.push('', ...a.changes.slice(0, 8).map((c) => `- **${c.field}:** ${c.before ? `${c.before} → ` : ''}${c.after}`));
    if (r.body.facts?.length) lines.push('', ...r.body.facts.slice(0, 3).map((f) => `- ${f}`));
  }
  for (const r of applied) lines.push(`Done: ${r.body.applied!.message}.`);
  const reads = ok.filter((r) => !r.body.proposed_action && !r.body.applied);
  if ((proposed.length || applied.length) && !reads.length) {
    for (const f of failed) lines.push('', `I couldn't ${TITLES[f.name] ? `get ${TITLES[f.name]!.toLowerCase()}` : `run ${f.name}`}: ${f.body.error}`);
    return lines.join('\n');
  }

  if (!reads.length) {
    const denied = failed.find((f) => /permission|requires the/i.test(f.body.error ?? ''));
    if (denied) return `I can't do that for you: ${denied.body.error}. Ask someone with that role, or I can look things up instead.`;
    return failed.map((f) => `I couldn't ${TITLES[f.name] ? `get the ${TITLES[f.name]!.toLowerCase()}` : `run ${f.name}`}: ${f.body.error}`).join('\n');
  }

  const insights = [...reads]
    .filter((r) => r.body.insight)
    .sort((a, b) => (INSIGHT_RANK.indexOf(a.name) + 1 || 99) - (INSIGHT_RANK.indexOf(b.name) + 1 || 99))
    .map((r) => r.body.insight!);
  // The same finding from two traces differs only in its citation marker.
  const seen = new Set<string>();
  const uniqueInsights = insights.filter((i) => {
    const key = i.replace(/\s*\[\d+\]/g, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const subject = p.service ? ` for **${p.service}**` : p.alertId ? ` for alert #${p.alertId}` : p.incidentRef ? ` on ${p.incidentRef}` : '';
  const steps = p.deep ? nextSteps(reads, p, hints, available) : [];

  if (p.deep && p.advice && steps.length) {
    lines.push(`Here's what I'd do next${subject}:`, '', ...steps.map((s, i) => `${i + 1}. ${s}`));
    if (uniqueInsights.length) lines.push('', '**Why**', '', ...uniqueInsights.slice(0, 3).map((i) => `- ${sentence(i)}`));
    lines.push('', '**Evidence**', '');
    for (const r of reads.slice(0, 6)) {
      lines.push(`- **${TITLES[r.name] ?? r.name}:** ${sentence(r.body.summary ?? '')}`);
      for (const f of (r.body.facts ?? []).slice(0, 2)) lines.push(`  - ${f}`);
    }
  } else if (p.deep) {
    if (uniqueInsights.length) {
      lines.push(`Here's what I found${subject}. The strongest signal: ${sentence(uniqueInsights[0]!)}`);
      if (uniqueInsights.length > 1) lines.push('', '**Likely explanation**', '', ...uniqueInsights.slice(0, 4).map((i) => `- ${sentence(i)}`));
    } else {
      lines.push(`Here's what I found${subject}. ${sentence(reads[0]!.body.summary ?? '')} Nothing stands out as a clear cause yet, so the evidence is below.`);
    }
    lines.push('', '**Evidence**', '');
    for (const r of reads.slice(0, 6)) {
      lines.push(`- **${TITLES[r.name] ?? r.name}:** ${sentence(r.body.summary ?? '')}`);
      for (const f of (r.body.facts ?? []).slice(0, r.name === 'get_alert' || r.name === 'get_incident' ? 3 : 2)) lines.push(`  - ${f}`);
    }
    if (steps.length) lines.push('', '**Next steps**', '', ...steps.map((s) => `- ${s}`));
  } else if (reads.length === 1) {
    const r = reads[0]!;
    lines.push(sentence(r.body.summary ?? ''));
    if (uniqueInsights[0]) lines.push('', `**Key finding:** ${sentence(uniqueInsights[0])}`);
    const facts = r.body.facts ?? [];
    if (facts.length) lines.push('', ...facts.slice(0, 10).map((f) => `- ${f}`));
    if (facts.length > 10) lines.push(`- …and ${facts.length - 10} more${firstRef(r)}`);
  } else {
    if (uniqueInsights[0]) lines.push(`**Key finding:** ${sentence(uniqueInsights[0])}`, '');
    for (const r of reads) {
      lines.push(`**${TITLES[r.name] ?? r.name}:** ${sentence(r.body.summary ?? '')}`);
      const facts = (r.body.facts ?? []).slice(0, reads.length > 2 ? 3 : 5);
      if (facts.length) lines.push(...facts.map((f) => `- ${f}`));
      lines.push('');
    }
    while (lines[lines.length - 1] === '') lines.pop();
  }
  for (const f of failed) lines.push('', `_I couldn't ${TITLES[f.name] ? `get the ${TITLES[f.name]!.toLowerCase()}` : `run ${f.name}`}: ${f.body.error}_`);
  if (p.ask) lines.push('', p.ask);
  return lines.join('\n');
}

// ------------------------------------------------------------------------------------------ entry point

export function demoComplete(messages: ChatMessage[], tools: ToolSpec[], hints: DemoHints, json: boolean): { text: string; toolCalls: ModelToolCall[] } {
  if (json) return { text: '{}', toolCalls: [] };
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      lastUser = i;
      break;
    }
  }
  const question = lastUser >= 0 ? messages[lastUser]!.content : '';
  const turn = messages.slice(lastUser + 1);
  const res = results(turn);
  const rounds = turn.filter((m) => m.role === 'assistant' && m.toolCalls?.length).length;
  const available = new Set(tools.map((t) => t.name));
  const p = plan(question, hints, available);
  let seq = 0;
  const toCalls = (calls: Call[]): ModelToolCall[] => calls.map((c) => ({ id: `demo_${rounds}_${seq++}`, name: c.tool, args: c.args }));

  if (available.size && rounds === 0 && p.calls.length && !p.greeting) return { text: '', toolCalls: toCalls(p.calls) };
  if (available.size && rounds >= 1 && rounds < 3 && p.deep) {
    const more = followUps(res, p, available);
    if (more.length) return { text: '', toolCalls: toCalls(more) };
  }
  return { text: compose(p, res, hints, available), toolCalls: [] };
}
