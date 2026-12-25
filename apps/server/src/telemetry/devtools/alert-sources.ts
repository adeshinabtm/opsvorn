// Alert webhooks from other monitoring tools (Datadog, Sentry, New Relic), so teams can page through
// Opsvorn while they migrate. Each parser turns one webhook body into zero or more paging events; the
// routes in api/integrations.ts authenticate the integration key and apply them to its service.
import type { IntegrationAction } from '../../api/integrations';
import { sha256 } from '../../lib/crypto';

type Json = Record<string, unknown>;

export const ALERT_SOURCES = ['datadog', 'sentry', 'newrelic'] as const;
export type AlertSource = (typeof ALERT_SOURCES)[number];

/** One paging event parsed from a webhook. */
export interface AlertSourceEvent {
  action: IntegrationAction;
  dedupKey: string;
  summary: string;
  details: string;
  /** The tool's own severity word (critical, error, warning, P1..P5, ...), mapped by the route with mapSeverity. */
  severity: string;
  meta: Record<string, unknown>;
}

export interface AlertSourceParse {
  events: AlertSourceEvent[];
  /** Set when the payload is understood but carries nothing to page on (installation hooks, assignments, ...). */
  ignored?: string;
}

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** A trimmed string field. Datadog template variables that were not expanded ("$ALERT_ID") count as empty. */
function text(v: unknown, max = 10_000): string {
  if (v === undefined || v === null) return '';
  const s = (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)).trim();
  return /^\$[A-Z][A-Z0-9_]*$/.test(s) ? '' : s.slice(0, max);
}

function first(o: Json, ...names: string[]): string {
  for (const n of names) {
    const v = text(o[n]);
    if (v) return v;
  }
  return '';
}

/** An array of names, or a comma-separated string of them. */
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [])
    .map((x) => text(x, 500))
    .filter(Boolean)
    .slice(0, 100);

const firstLine = (s: string) => s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
const hash = (s: string) => sha256(s).slice(0, 32);
const key = (s: string) => s.slice(0, 255);
const joinLines = (...parts: Array<string | false>) => parts.filter(Boolean).join('\n');
const joinBlocks = (...parts: string[]) => parts.filter(Boolean).join('\n\n');

/** Tag strings ("env:prod") as labels. */
function tagLabels(tags: string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const t of tags) {
    const at = t.indexOf(':');
    if (at > 0) labels[t.slice(0, at)] = t.slice(at + 1);
  }
  return labels;
}

/** Parses a webhook body for one source. String bodies (odd content types) are parsed as JSON. */
export function parseAlertSource(source: AlertSource, body: unknown, headers: Record<string, unknown> = {}): AlertSourceParse {
  let payload = body;
  if (typeof body === 'string') {
    try {
      payload = JSON.parse(body);
    } catch {
      payload = {};
    }
  }
  if (source === 'datadog') return parseDatadogAlert(payload);
  if (source === 'sentry') return parseSentryAlert(payload, text(headers['sentry-hook-resource'], 50));
  return parseNewRelicAlert(payload);
}

// ------------------------------------------------------------------------------------------ Datadog

const DATADOG_STATUS = /^(re-?)?(triggered|recovered|warn|warning|no data|alert|ok|resolved|renotify|escalated)\b/i;

/** Splits "[P2] [Triggered on {host:web-1}] High CPU" into its priority, transition, scope and title. */
function splitDatadogTitle(raw: string) {
  let rest = raw;
  let priority = '';
  let transition = '';
  let scope = '';
  for (let m = /^\s*\[([^\]]*)\]\s*/.exec(rest); m; m = /^\s*\[([^\]]*)\]\s*/.exec(rest)) {
    const inner = m[1].trim();
    if (/^P[1-5]$/i.test(inner)) priority = inner.toUpperCase();
    else if (!transition && DATADOG_STATUS.test(inner)) {
      const on = /^(.*?)\s+on\s+(.*)$/i.exec(inner);
      transition = (on ? on[1] : inner).trim();
      scope = on ? on[2].trim().replace(/^\{/, '').replace(/\}$/, '').trim() : '';
    } else break;
    rest = rest.slice(m[0].length);
  }
  return { title: rest.trim(), priority, transition, scope };
}

/**
 * The Datadog Webhooks integration: the default payload ({title, body, event_type, date, id, org}) or the
 * documented custom payload with $ALERT_ID, $AGGREG_KEY, $ALERT_TRANSITION, $ALERT_PRIORITY, $LINK, ...
 * Recovered transitions resolve; everything else (Triggered, Re-Triggered, Warn, No Data) triggers.
 */
export function parseDatadogAlert(body: unknown): AlertSourceParse {
  const b = obj(body);
  const fromTitle = splitDatadogTitle(first(b, 'title', 'event_title', 'alert_title'));
  const transition = first(b, 'transition', 'alert_transition') || fromTitle.transition;
  const priority = (first(b, 'priority', 'alert_priority') || fromTitle.priority).toUpperCase();
  const alertType = first(b, 'alert_type').toLowerCase();
  const scope = first(b, 'scope', 'alert_scope') || fromTitle.scope;
  const message = first(b, 'message', 'body', 'event_msg', 'text_only_msg', 'text')
    .split('\n')
    .filter((l) => l.trim() !== '%%%')
    .join('\n')
    .trim();
  const alertId = first(b, 'alert_id', 'monitor_id', 'alertId', 'monitorId');
  const aggregKey = first(b, 'aggreg_key', 'aggregation_key', 'aggregKey');
  const cycleKey = first(b, 'alert_cycle_key', 'alertCycleKey');
  const summary = (fromTitle.title || firstLine(message) || (alertId ? `Datadog monitor ${alertId}` : '')).slice(0, 500);
  if (!summary && !aggregKey) return { events: [] };

  const t = transition.toLowerCase();
  const action: IntegrationAction = /^recover/.test(t) || t === 'ok' || t === 'resolved' || (!t && alertType === 'success') ? 'resolve' : 'trigger';
  const severity = /warn/.test(t)
    ? 'warning'
    : priority || (alertType === 'warning' ? 'warning' : alertType === 'info' ? 'info' : /no data/.test(t) ? 'high' : 'critical');
  const tags = list(b.tags);
  const link = first(b, 'link', 'url', 'event_url');
  const host = first(b, 'hostname', 'host');
  const dedup = aggregKey || cycleKey || (alertId ? `${alertId}${scope ? `:${scope}` : ''}` : hash(`${summary}|${scope}`));
  return {
    events: [
      {
        action,
        dedupKey: key(`datadog:${dedup}`),
        summary: summary || `Datadog alert ${aggregKey}`,
        details: joinBlocks(
          message,
          joinLines(
            !!transition && `Transition: ${transition}`,
            !!priority && `Priority: ${priority}`,
            !!scope && `Scope: ${scope}`,
            !!host && `Host: ${host}`,
            tags.length > 0 && `Tags: ${tags.join(', ')}`,
            !!link && `Datadog: ${link}`,
          ),
        ),
        severity,
        meta: {
          labels: tagLabels(tags),
          link: link || null,
          datadog: { alertId: alertId || null, aggregKey: aggregKey || null, cycleKey: cycleKey || null, transition: transition || null, priority: priority || null, eventType: first(b, 'event_type') || null, eventId: first(b, 'id') || null, org: text(obj(b.org).name, 200) || null },
        },
      },
    ],
  };
}

// ------------------------------------------------------------------------------------------- Sentry

const SENTRY_LEVELS: Record<string, string> = { fatal: 'critical', error: 'high', warning: 'warning', info: 'info', debug: 'info', sample: 'info' };
const sentrySeverity = (level: string) => SENTRY_LEVELS[level.toLowerCase()] ?? level;

/** Sentry event tags: [["level","error"], ...] or [{key, value}, ...]. */
function sentryTags(v: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  if (!Array.isArray(v)) return tags;
  for (const t of v.slice(0, 100)) {
    const [k, val] = Array.isArray(t) ? [text(t[0], 200), text(t[1], 500)] : [text(obj(t).key, 200), text(obj(t).value, 500)];
    if (k) tags[k] = val;
  }
  return tags;
}

const ISSUE_ACTIONS: Record<string, IntegrationAction> = { created: 'trigger', unresolved: 'trigger', resolved: 'resolve', ignored: 'ack', archived: 'ack' };

/**
 * Sentry integration-platform webhooks, routed by the Sentry-Hook-Resource header (or the shape of the
 * body): event_alert (issue alert rules) and metric_alert page, issue webhooks sync state (resolved
 * resolves, archived acknowledges, created and unresolved trigger), and the legacy WebHooks plugin pages.
 */
export function parseSentryAlert(body: unknown, resource = ''): AlertSourceParse {
  const b = obj(body);
  const data = obj(b.data);
  const action = text(b.action).toLowerCase();
  const kind = (
    resource || (data.metric_alert ? 'metric_alert' : data.event ? 'event_alert' : data.issue ? 'issue' : b.id && (b.message || b.culprit || b.url) ? 'legacy' : '')
  ).toLowerCase();

  if (kind === 'event_alert') {
    if (action && action !== 'triggered') return { events: [], ignored: `event_alert ${action}` };
    const ev = obj(data.event);
    const tags = sentryTags(ev.tags);
    const issueId = text(ev.issue_id ?? ev.group_id, 100);
    const level = text(ev.level) || tags.level || 'error';
    const environment = text(ev.environment, 200) || tags.environment || '';
    const rule = text(data.triggered_rule, 500) || text(obj(data.issue_alert).title, 500);
    const link = text(ev.web_url, 2000) || text(ev.issue_url, 2000) || text(ev.url, 2000);
    const summary = text(ev.title, 500) || text(ev.message, 500) || 'Sentry alert';
    return {
      events: [
        {
          action: 'trigger',
          dedupKey: key(issueId ? `sentry:issue:${issueId}` : `sentry:event:${text(ev.event_id, 100) || hash(summary)}`),
          summary,
          details: joinLines(
            !!text(ev.culprit) && `Culprit: ${text(ev.culprit, 1000)}`,
            `Level: ${level}`,
            !!environment && `Environment: ${environment}`,
            !!rule && `Alert rule: ${rule}`,
            !!link && `Sentry: ${link}`,
          ),
          severity: sentrySeverity(level),
          meta: { labels: tags, link: link || null, sentry: { resource: 'event_alert', issueId: issueId || null, eventId: text(ev.event_id, 100) || null, rule: rule || null, level } },
        },
      ],
    };
  }

  if (kind === 'metric_alert') {
    const alert = obj(data.metric_alert);
    const rule = obj(alert.alert_rule);
    const mapped: IntegrationAction | null = action === 'resolved' ? 'resolve' : action === 'critical' || action === 'warning' ? 'trigger' : null;
    if (!mapped) return { events: [], ignored: `metric_alert ${action || 'without an action'}` };
    const summary = text(alert.title, 500) || text(rule.name, 500) || text(data.description_title, 500) || 'Sentry metric alert';
    const id = text(alert.id, 100) || text(alert.identifier, 100) || text(rule.id, 100) || hash(summary);
    const link = text(data.web_url, 2000);
    return {
      events: [
        {
          action: mapped,
          dedupKey: key(`sentry:metric:${id}`),
          summary,
          details: joinLines(text(data.description_title, 500), text(data.description_text, 2000), !!link && `Sentry: ${link}`),
          severity: action === 'warning' ? 'warning' : 'critical',
          meta: { labels: {}, link: link || null, sentry: { resource: 'metric_alert', alertId: id, rule: text(rule.name, 500) || null, state: action } },
        },
      ],
    };
  }

  if (kind === 'issue') {
    const issue = obj(data.issue);
    const id = text(issue.id, 100);
    const mapped = ISSUE_ACTIONS[action];
    if (!id) return { events: [] };
    if (!mapped) return { events: [], ignored: `issue ${action || 'without an action'}` };
    const level = text(issue.level) || 'error';
    const project = obj(issue.project);
    const link = text(issue.web_url, 2000) || text(issue.permalink, 2000) || text(issue.url, 2000);
    const shortId = text(issue.shortId, 100);
    return {
      events: [
        {
          action: mapped,
          dedupKey: key(`sentry:issue:${id}`),
          summary: text(issue.title, 500) || `Sentry issue ${shortId || id}`,
          details: joinLines(
            !!shortId && `Issue: ${shortId}`,
            !!text(issue.culprit) && `Culprit: ${text(issue.culprit, 1000)}`,
            `Level: ${level}`,
            !!text(project.slug ?? project.name) && `Project: ${text(project.slug ?? project.name, 200)}`,
            !!link && `Sentry: ${link}`,
          ),
          severity: sentrySeverity(level),
          meta: { labels: {}, link: link || null, sentry: { resource: 'issue', issueId: id, shortId: shortId || null, action, level } },
        },
      ],
    };
  }

  if (kind === 'legacy') {
    const id = text(b.id, 100);
    const ev = obj(b.event);
    const level = text(b.level) || 'error';
    const link = text(b.url, 2000);
    const project = text(b.project_slug ?? b.project_name ?? b.project, 200);
    const summary = text(b.message, 500) || text(ev.title, 500) || text(b.culprit, 500) || 'Sentry alert';
    return {
      events: [
        {
          action: 'trigger',
          dedupKey: key(`sentry:issue:${id || hash(summary)}`),
          summary,
          details: joinLines(!!text(b.culprit) && `Culprit: ${text(b.culprit, 1000)}`, `Level: ${level}`, !!project && `Project: ${project}`, !!link && `Sentry: ${link}`),
          severity: sentrySeverity(level),
          meta: { labels: sentryTags(ev.tags), link: link || null, sentry: { resource: 'legacy', issueId: id || null, level } },
        },
      ],
    };
  }

  if (!kind) return { events: [] };
  return { events: [], ignored: `Sentry ${kind} webhooks do not page` };
}

// ---------------------------------------------------------------------------------------- New Relic

const NEW_RELIC_PRIORITY: Record<string, string> = { critical: 'critical', high: 'high', medium: 'warning', low: 'info', warning: 'warning', info: 'info' };

/**
 * New Relic workflow webhooks using the default payload template (id, issueUrl, title, priority, state,
 * impactedEntities, alertPolicyNames, alertConditionNames, ...): ACTIVATED and CREATED trigger,
 * ACKNOWLEDGED acknowledges, CLOSED resolves. Legacy alert channel payloads (current_state) work too.
 */
export function parseNewRelicAlert(body: unknown): AlertSourceParse {
  const b = obj(body);
  if (b.current_state !== undefined || b.incident_id !== undefined) {
    const id = text(b.incident_id, 100);
    const state = text(b.current_state).toLowerCase();
    const targets = Array.isArray(b.targets) ? b.targets.map(obj) : [];
    const target = targets.length ? text(targets[0].name, 200) : '';
    const condition = text(b.condition_name, 300);
    const summary = (condition && target ? `${condition} on ${target}` : condition || firstLine(text(b.details, 2000)) || (id ? `New Relic incident ${id}` : '')).slice(0, 500);
    if (!summary) return { events: [] };
    const link = text(b.incident_url, 2000);
    const severity = text(b.severity).toLowerCase();
    return {
      events: [
        {
          action: state === 'closed' ? 'resolve' : state === 'acknowledged' ? 'ack' : 'trigger',
          dedupKey: key(`newrelic:incident:${id || hash(summary)}`),
          summary,
          details: joinLines(
            text(b.details, 2000),
            !!text(b.policy_name) && `Policy: ${text(b.policy_name, 300)}`,
            targets.length > 0 && `Targets: ${targets.map((x) => text(x.name, 200)).filter(Boolean).join(', ')}`,
            !!text(b.runbook_url) && `Runbook: ${text(b.runbook_url, 2000)}`,
            !!link && `New Relic: ${link}`,
          ),
          severity: NEW_RELIC_PRIORITY[severity] ?? (severity || 'critical'),
          meta: { labels: {}, link: link || null, newrelic: { incidentId: id || null, state: state || null, policy: text(b.policy_name, 300) || null, condition: condition || null } },
        },
      ],
    };
  }

  const id = first(b, 'id', 'issueId', 'issue_id');
  const title = Array.isArray(b.title) ? text(b.title[0], 500) : text(b.title, 500);
  if (!id && !title) return { events: [] };
  const state = first(b, 'state', 'status').toUpperCase();
  const priority = first(b, 'priority').toLowerCase();
  const entities = list(b.impactedEntities ?? b.entities);
  const policies = list(b.alertPolicyNames ?? b.policyNames);
  const conditions = list(b.alertConditionNames ?? b.conditionNames);
  const link = first(b, 'issueUrl', 'issuePageUrl', 'url');
  const incidents = first(b, 'totalIncidents');
  return {
    events: [
      {
        action: state === 'CLOSED' ? 'resolve' : state === 'ACKNOWLEDGED' ? 'ack' : 'trigger',
        dedupKey: key(`newrelic:${id || hash(title)}`),
        summary: title || `New Relic issue ${id}`,
        details: joinLines(
          !!state && `State: ${state}${priority ? ` · priority ${priority.toUpperCase()}` : ''}`,
          entities.length > 0 && `Impacted entities: ${entities.join(', ')}`,
          policies.length > 0 && `Policies: ${policies.join(', ')}`,
          conditions.length > 0 && `Conditions: ${conditions.join(', ')}`,
          !!incidents && `Incidents: ${incidents}`,
          !!first(b, 'workflowName') && `Workflow: ${first(b, 'workflowName')}`,
          !!link && `New Relic: ${link}`,
        ),
        severity: NEW_RELIC_PRIORITY[priority] ?? (priority || 'critical'),
        meta: { labels: {}, link: link || null, newrelic: { issueId: id || null, state: state || null, priority: priority || null, entities, policies, conditions, sources: list(b.sources) } },
      },
    ],
  };
}
