import { parseIncidentNumber, STATUS_LABEL, transitionState, transitionStatus, type IncidentState, type IncidentStatus, type Lifecycle } from '@shared/incidents';

/** What visitors change in the demo: laid over the recorded answers, gone after a reload. */

type Json = Record<string, unknown>;
type Look = (question: string) => Promise<unknown>;
interface AlertRow extends Json {
  id: number;
  status: string;
  severity: string;
  serviceId: string;
  monitorId: string | null;
  summary: string;
  createdAt: string;
}
interface IncidentRow extends Json {
  id: string;
  key: string;
  state: string;
  severity: string;
  declaredAt: string;
}
interface Change<Row> {
  /** The row as recorded. */
  from: Row;
  /** The fields that are different now. */
  now: Json;
}

const seen = { alerts: new Map<number, AlertRow>(), incidents: new Map<string, IncidentRow>() };
const alerts = new Map<number, Change<AlertRow> & { logs: Json[] }>();
const incidents = new Map<string, Change<IncidentRow> & { updates: Json[]; timeline: Json[] }>();
const tasks = new Map<string, Json>();
let checklistHidden = true;
let made = 0;

const isAlert = (o: Json): o is AlertRow => typeof o.id === 'number' && 'dedupKey' in o && 'escalationStep' in o;
const isIncident = (o: Json): o is IncidentRow => typeof o.key === 'string' && /^INC-\d+$/.test(o.key) && 'state' in o;

/** Remembers the rows a page shows, then writes the visitor's changes over them. */
function overlay(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(overlay);
  if (!value || typeof value !== 'object') return;
  const row = value as Json;
  if (isAlert(row)) {
    if (!seen.alerts.has(row.id)) seen.alerts.set(row.id, { ...row });
    Object.assign(row, alerts.get(row.id)?.now);
  } else if (isIncident(row)) {
    if (!seen.incidents.has(row.key)) seen.incidents.set(row.key, { ...row });
    const change = incidents.get(row.key);
    if (change) {
      Object.assign(row, change.now);
      if (Array.isArray(row.updates)) row.updates = [...change.updates, ...(row.updates as Json[])];
    }
  } else if (typeof row.id === 'string') Object.assign(row, tasks.get(row.id));
  Object.values(row).forEach(overlay);
}

/** Moves a row between lists filtered by what changed, and keeps their totals right. */
function refilter<Row extends Json>(list: Row[], changes: Iterable<Change<Row>>, fits: (row: Row) => boolean, same: (a: Row, b: Row) => boolean): { list: Row[]; added: number } {
  let added = 0;
  let next = list.filter(fits);
  for (const { from, now } of changes) {
    const row = { ...from, ...now };
    added += Number(fits(row)) - Number(fits(from));
    if (fits(row) && !fits(from) && !next.some((other) => same(other, row))) next = [row, ...next];
  }
  return { list: next, added };
}

function move(counts: Json | undefined, from: string, to: string) {
  if (!counts || from === to) return;
  if (typeof counts[from] === 'number') counts[from]--;
  if (typeof counts[to] === 'number') counts[to]++;
}

export function changed(url: string, data: unknown): unknown {
  if (!/^\/api\/v1\/(alerts|overview|services|incidents|monitors|search|public\/status-pages)\b/.test(url)) return data;
  overlay(data);
  if (checklistHidden && url.startsWith('/api/v1/search/onboarding')) return { ...(data as Json), dismissed: true, visible: false };
  if (!alerts.size && !incidents.size) return data;
  const { pathname, searchParams: asked } = new URL(url, 'http://demo');
  const path = pathname.slice('/api/v1'.length);
  const body = data as Json;

  if (path === '/alerts') {
    const status = asked.get('status') ?? 'open';
    const term = asked.get('q')?.trim().toLowerCase();
    const fits = (a: AlertRow) =>
      (status === 'all' || (status === 'open' ? a.status !== 'resolved' : a.status === status)) &&
      ['serviceId', 'monitorId', 'severity'].every((name) => !asked.get(name) || a[name] === asked.get(name)) &&
      (!term || a.summary.toLowerCase().includes(term));
    const order = ['triggered', 'acknowledged', 'resolved'];
    const { list, added } = refilter(body.items as AlertRow[], alerts.values(), fits, (a, b) => a.id === b.id);
    list.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { items: list, total: (body.total as number) + added };
  }
  if (path === '/incidents') {
    const states = asked.get('state')?.split(',');
    const fits = (i: IncidentRow) => !states || states.includes(i.state);
    return refilter(data as IncidentRow[], incidents.values(), fits, (a, b) => a.key === b.key).list;
  }

  const alert = alerts.get(Number(/^\/alerts\/(\d+)$/.exec(path)?.[1]));
  if (alert) {
    body.logs = [...(body.logs as Json[]), ...alert.logs];
    if (body.status !== 'triggered') body.escalation = null;
  }
  const incident = incidents.get(`INC-${parseIncidentNumber(/^\/incidents\/([^/]+)\/timeline$/.exec(path)?.[1] ?? '')}`);
  if (incident && Array.isArray(data)) return [...(data as Json[]), ...incident.timeline];

  for (const { from, now } of alerts.values()) {
    const to = String(now.status ?? from.status);
    if (path === '/overview') {
      const counts = body.alerts as Json & { bySeverity: Json };
      move(counts, from.status, to);
      if (to === 'resolved' && from.status !== 'resolved') {
        move(counts, 'open', '');
        move(counts.bySeverity, from.severity, '');
        body.openAlerts = (body.openAlerts as AlertRow[]).filter((a) => a.id !== from.id);
      }
    }
    if (path === '/alerts/stats') move(body.open as Json, from.status, to);
    if (path.startsWith('/services'))
      for (const service of Array.isArray(data) ? (data as Json[]) : [body]) if (service.id === from.serviceId) move(service.openAlerts as Json, from.status, to);
  }
  for (const { from, now, updates } of incidents.values()) {
    const to = String(now.state ?? from.state);
    if (path === '/incidents/counts') {
      move(body.byState as Json, from.state, to);
      move(body.bySeverity as Json, from.severity, String(now.severity ?? from.severity));
    }
    if (path === '/overview' && to === 'resolved' && from.state !== 'resolved') move(body.incidents as Json, 'open', '');
    if (path.startsWith('/public/status-pages/')) {
      const shown = (body.activeIncidents as Json[] | undefined)?.find((i) => i.id === from.id);
      if (!shown) continue;
      shown.status = now.status ?? from.status;
      shown.updatedAt = now.updatedAt;
      shown.updates = [...updates, ...(shown.updates as Json[])];
      if (shown.status === 'resolved') {
        shown.resolvedAt = now.resolvedAt;
        body.activeIncidents = (body.activeIncidents as Json[]).filter((i) => i !== shown);
        body.recentIncidents = [shown, ...((body.recentIncidents as Json[] | undefined) ?? [])];
      }
    }
  }
  return data;
}

interface Person {
  id: string;
  name: string;
  email: string;
}

function actOnAlert(id: number, action: string, me: Person, message?: string): Json | null {
  const from = seen.alerts.get(id);
  if (!from) return null;
  const change = alerts.get(id) ?? { from, now: {}, logs: [] };
  const status = String(change.now.status ?? from.status);
  const at = new Date().toISOString();
  const log = (event: string, text: string) =>
    change.logs.push({ id: 1e9 + ++made, alertId: id, event, message: text, userId: me.id, meta: null, createdAt: at, userName: me.name });
  if (action === 'note') log('note', message ?? '');
  else if (action === 'ack') {
    if (status !== 'triggered') return null;
    Object.assign(change.now, { status: 'acknowledged', acknowledgedAt: at, acknowledgedBy: me.id, acknowledgedByName: me.name, nextEscalationAt: null, updatedAt: at });
    log('acknowledged', `Acknowledged by ${me.name} in the app`);
  } else {
    if (status === 'resolved') return null;
    Object.assign(change.now, { status: 'resolved', resolvedAt: at, resolvedBy: me.id, resolvedByName: me.name, nextEscalationAt: null, updatedAt: at });
    log('resolved', `Resolved by ${me.name} in the app`);
  }
  alerts.set(id, change);
  return { ...from, ...change.now };
}

/** What the incident screens can edit here; people, links and pages need a real installation. */
const EDITABLE = ['title', 'publicTitle', 'summary', 'rootCause', 'impactScope', 'severity', 'state', 'tags'];

/** Carries out the few actions visitors can try. Null when this isn't one of them. */
export async function change(method: string, path: string, sent: string | null, look: Look): Promise<{ data: unknown; event?: Json } | null> {
  // Pages note these by themselves while someone looks around.
  if (/\/(search\/recent|presence|prompts\/[^/]+\/use|view)$/.test(path)) return { data: {} };
  const body = (sent ? JSON.parse(sent) : {}) as Json;
  if (path === '/api/v1/search/onboarding/dismiss') {
    checklistHidden = method === 'POST';
    return { data: await look('/api/v1/search/onboarding') };
  }
  const { user: me } = (await look('/api/v1/auth/status')) as { user: Person };
  const author = { id: me.id, name: me.name, email: me.email };
  const at = new Date().toISOString();

  const alert = /^\/api\/v1\/alerts\/(?:(\d+)\/(ack|resolve|note)|bulk)$/.exec(path);
  if (alert && method === 'POST') {
    const [, id, action] = alert;
    if (action === 'note') return actOnAlert(Number(id), action, me, String(body.message)) && { data: { ok: true } };
    const done = (id ? [Number(id)] : (body.ids as number[])).map((n) => actOnAlert(n, action ?? String(body.action), me)).filter((row) => row !== null);
    const event = done[0] && { type: 'alert', alertId: done[0].id, status: done[0].status, summary: done[0].summary, serviceId: done[0].serviceId };
    return { data: id ? (done[0] ?? (await look(`/api/v1/alerts/${id}`))) : { changed: done.length }, event };
  }

  const incident = /^\/api\/v1\/incidents\/(INC-\d+)(\/updates|\/timeline|\/tasks\/([^/]+))?$/.exec(path);
  const from = incident && seen.incidents.get(incident[1]!);
  if (!from) return null;
  const [, key, part, taskId] = incident;
  const change = incidents.get(key!) ?? { from, now: {}, updates: [], timeline: [] };
  const now = { ...from, ...change.now } as unknown as Lifecycle & IncidentRow;
  // The rules compare points in time; answers carry them as text.
  for (const name of ['stabilizedAt', 'resolvedAt', 'impactEndedAt'] as const) now[name] = now[name] && new Date(now[name]);
  const tell = (type: string, text: string, meta: Json, system = true) => {
    const entry = { id: `demo-${++made}`, incidentId: from.id, type, body: text, meta, system, starred: false, author, at, updatedAt: at };
    change.timeline.push(entry);
    return entry;
  };
  const answer = async (data?: unknown) => {
    change.now.updatedAt = at;
    incidents.set(key!, change);
    return { data: data ?? (await look(`/api/v1/incidents/${key}`)), event: { type: 'incident', incidentId: from.id, status: change.now.status ?? from.status } };
  };

  if (part === '/updates' && method === 'POST') {
    const status = body.status as IncidentStatus;
    Object.assign(change.now, transitionStatus(now, status, new Date()));
    change.now.status = status;
    change.updates.unshift({ id: `demo-${++made}`, status, message: body.message, createdAt: at, author: me.name });
    tell('status_update', `${me.name} posted a public update (${STATUS_LABEL[status]}): ${String(body.message)}`, { public: true, status, message: body.message });
    return answer();
  }
  if (part === '/timeline' && method === 'POST' && body.type === 'note') return answer(tell('note', String(body.body), {}, false));
  if (taskId && method === 'PATCH' && Object.keys(body).join() === 'done') {
    const list = (await look(`/api/v1/incidents/${key}/tasks`)) as Json[];
    const task = list.find((t) => t.id === taskId);
    if (!task) return null;
    if (task.done !== body.done) change.now.openTasks = Number(now.openTasks) + (body.done ? -1 : 1);
    tasks.set(taskId, { done: body.done, doneAt: body.done ? at : null, doneBy: body.done ? author : null, updatedAt: at });
    return answer({ ...task, ...tasks.get(taskId) });
  }
  if (!part && method === 'PATCH' && Object.keys(body).every((name) => EDITABLE.includes(name))) {
    const { state, ...fields } = body;
    Object.assign(change.now, fields, state ? transitionState(now, state as IncidentState, new Date()) : {});
    if (state && state !== now.state) tell('state', `${me.name} changed the state to ${String(state).replace(/^./, (c) => c.toUpperCase())}`, { field: 'state', from: now.state, to: state });
    return answer();
  }
  return null;
}
