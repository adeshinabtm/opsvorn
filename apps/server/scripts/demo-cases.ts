// Demo data for case management: three projects (Operations, Security, Support escalations) with
// automation rules, SLA policies, saved views and templates, 34 cases with a month of history, and
// Jira, ServiceNow, Slack and Teams connections. Those connections talk to local stand-ins started
// here, so ticket sync, incident channels and cards work without any outside account.
//
// History goes through the real engine (rules, SLA sweeps, ticket sync, Slack channels): each step
// runs now with the stand-ins' clock set to the step's time, and the rows it wrote are then moved
// back to that time.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, asc, desc, eq, ilike, inArray, isNull, sql } from 'drizzle-orm';
import { casesWorkIdle, findCase, keyOfCase, listProjects, type CaseActor, type CaseRow } from '../src/cases/core';
import { addIncidentIntegration } from '../src/cases/incidents';
import { adfText } from '../src/cases/jira';
import { onAlertTriggered, onLinkedResolved } from '../src/cases/rules';
import { checkSlaBreaches } from '../src/cases/sla';
import { addAttachment, addComment, addLink, createCase, updateCase, type CasePatch, type CreateCaseInput } from '../src/cases/store';
import { createCaseTicket, refreshTicket } from '../src/cases/tickets';
import { alerts, caseActivity, caseLinks, caseProjects, caseTickets, cases, incidents, services, users } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { incidentWorkIdle, type IncidentRow } from '../src/engine/incident-core';
import { errorMessage } from '../src/lib/util';
import { caseSla, type CaseRule } from '../src/shared/cases';
import type { DemoKit, DemoSeed } from './demo-kit';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const JIRA_EMAIL = 'bot@acme.example';
const JIRA_TOKEN = 'demo-jira-token';
const SN_USER = 'opsvorn.integration';
const SN_PASSWORD = 'demo-servicenow-password';
const SLACK_TOKEN = 'xoxb-demo';

interface Person {
  id: string;
  name: string;
  email: string;
}

// ------------------------------------------------------------------ HTML helpers

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
/** Only web links and paths on this server are rendered as links. */
const hrefOf = (u: string) => (/^(https?:\/\/|\/(?!\/))/i.test(u) ? u : null);
const anchor = (u: string, label: string, cls = '') => {
  const h = hrefOf(u);
  return h ? `<a href="${esc(h)}"${cls ? ` class="${cls}"` : ''}>${esc(label)}</a>` : esc(label);
};
const linkify = (text: string) =>
  esc(text)
    .replace(/https?:\/\/[^\s<>]+/g, (m) => {
      const trail = /(&quot;|&#39;|[.,;:!?)\]])+$/.exec(m)?.[0] ?? '';
      const u = m.slice(0, m.length - trail.length);
      return `<a href="${u}">${u}</a>${trail}`;
    })
    .replace(/\n/g, '<br>');
const stamp = (ms: number) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');
const initials = (name: string) =>
  name
    .split(/[\s.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
const avatar = (name: string, size = 36) =>
  `<span class="avatar" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px;background:hsl(${parseInt(md5(name).slice(0, 4), 16) % 360} 42% 42%)">${esc(initials(name))}</span>`;

const CSS = `
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2937;background:#f4f5f7}
a{color:var(--accent)}
header.bar{display:flex;align-items:center;gap:12px;padding:0 20px;height:48px;background:var(--accent);color:#fff}
header.bar .brand{font-weight:700;font-size:15px;letter-spacing:.01em}
header.bar .tag{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.2)}
header.bar nav{margin-left:auto;display:flex;gap:18px}
header.bar nav a{color:#fff;opacity:.92;text-decoration:none;font-size:13px}
header.bar nav a:hover{opacity:1;text-decoration:underline}
main{max-width:1160px;margin:0 auto;padding:24px 20px 8px}
footer{max-width:1160px;margin:0 auto;padding:12px 20px 28px;color:#6b7280;font-size:12px}
h1{font-size:22px;line-height:1.3;margin:4px 0 16px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#6b7280;margin:0 0 10px}
.card{background:#fff;border:1px solid #e3e6ea;border-radius:8px;padding:16px 20px;margin-bottom:16px}
.card.flush{padding:0;overflow:hidden}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:9px 14px;border-bottom:1px solid #eef0f3;vertical-align:top}
th{font-size:12px;color:#6b7280;font-weight:600;background:#fafbfc}
tr:last-child td{border-bottom:0}
.muted{color:#6b7280}.small{font-size:12px}
.pill{display:inline-block;padding:1px 7px;border-radius:3px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;white-space:nowrap}
.label{display:inline-block;padding:0 7px;border-radius:3px;background:#eef0f3;font-size:12px;margin:0 4px 4px 0}
.grid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}
dl{display:grid;grid-template-columns:110px minmax(0,1fr);gap:9px 12px;margin:0}
dt{color:#6b7280}dd{margin:0;overflow-wrap:anywhere}
.entry{padding:12px 0;border-top:1px solid #eef0f3}
.entry:first-of-type{border-top:0;padding-top:4px}
.entry .row{display:flex;align-items:center;gap:8px}
.who{font-weight:600}
.body{white-space:normal;overflow-wrap:anywhere;margin-top:4px}
.history{color:#4b5563;font-size:13px}
.avatar{display:inline-flex;align-items:center;justify-content:center;border-radius:6px;color:#fff;font-weight:700;flex:none}
.crumbs{margin-bottom:2px}
.tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.tiles .card h3{margin:0 0 4px;font-size:16px}
.tiles ul{margin:8px 0 0;padding-left:18px}
.btn{display:inline-block;padding:5px 12px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#1f2937;text-decoration:none;font-size:13px;font-weight:600;margin:6px 8px 0 0}
.empty{padding:28px;text-align:center;color:#6b7280}
`;

function page(o: { title: string; brand: string; accent: string; nav?: Array<[string, string]>; body: string; css?: string; bare?: boolean }): string {
  const nav = [...(o.nav ?? []), ['/', 'All stand-ins'] as [string, string]].map(([href, label]) => anchor(href, label)).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(o.title)}</title><style>:root{--accent:${o.accent}}${CSS}${o.css ?? ''}</style></head><body><header class="bar"><span class="brand">${esc(o.brand)}</span><span class="tag">Demo stand-in</span><nav>${nav}</nav></header>${o.bare ? o.body : `<main>${o.body}</main>`}<footer>Local stand-in for the Opsvorn demo. Nothing here leaves your machine.</footer></body></html>`;
}

// ------------------------------------------------------------------ stand-ins

interface Reply {
  status?: number;
  body?: unknown;
  html?: string;
}

interface JiraUser {
  accountId: string;
  displayName: string;
}
interface JiraComment {
  id: string;
  body: unknown;
  created: number;
  author: JiraUser;
}
interface JiraIssue {
  id: string;
  key: string;
  status: string;
  created: number;
  updated: number;
  reporter: JiraUser;
  fields: Record<string, Json>;
  comments: JiraComment[];
  history: Array<{ at: number; who: string; text: string }>;
}

const JIRA_CATEGORY: Record<string, string> = { 'To Do': 'new', 'In Progress': 'indeterminate', 'In Review': 'indeterminate', Done: 'done' };
const JIRA_TRANSITIONS = [
  { id: '11', name: 'Reopen', to: 'To Do' },
  { id: '21', name: 'Start work', to: 'In Progress' },
  { id: '41', name: 'Request review', to: 'In Review' },
  { id: '31', name: 'Resolve', to: 'Done' },
];
const JIRA_BOT: JiraUser = { accountId: 'acc-opsvorn', displayName: 'Opsvorn (Acme)' };
const DANA: JiraUser = { accountId: 'acc-dana', displayName: 'Dana Reyes' };
const jiraTime = (ms: number) => new Date(ms).toISOString().replace('Z', '+0000');
const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: text.split(/\n{2,}/).map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })),
});

interface SnRecord {
  sys_id: string;
  number: string;
  state: string;
  created: number;
  updated: number;
  fields: Record<string, Json>;
  history: Array<{ at: number; who: string; text: string }>;
}
interface SnEntry {
  sys_id: string;
  element_id: string;
  element: 'comments' | 'work_notes';
  value: string;
  by: string;
  at: number;
}
const SN_STATES: Record<string, string> = { '1': 'New', '2': 'In Progress', '3': 'On Hold', '6': 'Resolved', '7': 'Closed', '8': 'Canceled' };
const SN_NAMES: Record<string, string> = { [SN_USER]: 'Opsvorn Integration', 'priya.shah': 'Priya Shah' };
const snTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

interface SlackUser {
  id: string;
  name: string;
  realName: string;
  email: string | null;
  bot?: boolean;
}
interface SlackMessage {
  ts: string;
  user: string;
  text: string;
  at: number;
  blocks?: Json[];
  subtype?: string;
  threadTs?: string;
}
interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  topic: string;
  created: number;
  members: Set<string>;
  archived: boolean;
  messages: SlackMessage[];
  pins: Set<string>;
}
const EMOJI: Record<string, string> = {
  large_orange_circle: '🟠',
  large_yellow_circle: '🟡',
  large_green_circle: '🟢',
  red_circle: '🔴',
  white_check_mark: '✅',
  rotating_light: '🚨',
  warning: '⚠️',
  mega: '📣',
  memo: '📝',
  pushpin: '📌',
  bust_in_silhouette: '👤',
  traffic_light: '🚦',
  telephone_receiver: '📞',
  eyes: '👀',
  link: '🔗',
};

/** Local Jira, ServiceNow, Slack and Teams with just enough API for Opsvorn, plus pages to look at. */
function standIns(people: Person[]) {
  let clock: { base: number; setAt: number } | null = null;
  const now = () => (clock ? clock.base + (Date.now() - clock.setAt) : Date.now());
  let url = '';

  // ---------------------------------------------------------------- Jira

  const issues = new Map<string, JiraIssue>();
  let issueSeq = 1200;
  let issueIds = 10_000;
  let commentIds = 10_500;

  function newIssue(key: string, fields: Record<string, Json>, reporter: JiraUser, status = 'To Do'): JiraIssue {
    const t = now();
    const issue: JiraIssue = { id: String(++issueIds), key, status, created: t, updated: t, reporter, fields, comments: [], history: [{ at: t, who: reporter.displayName, text: 'created the issue' }] };
    issues.set(key, issue);
    return issue;
  }
  function jiraComment(issue: JiraIssue, author: JiraUser, body: unknown): JiraComment {
    const c: JiraComment = { id: String(++commentIds), body, created: now(), author };
    issue.comments.push(c);
    issue.updated = c.created;
    return c;
  }
  function jiraMove(issue: JiraIssue, status: string, who: JiraUser): void {
    if (issue.status === status) return;
    issue.history.push({ at: now(), who: who.displayName, text: `changed the status from ${issue.status} to ${status}` });
    issue.status = status;
    issue.updated = now();
  }
  const issueView = (i: JiraIssue) => ({
    id: i.id,
    key: i.key,
    self: `${url}/jira/rest/api/3/issue/${i.id}`,
    fields: {
      ...i.fields,
      status: { name: i.status, statusCategory: { key: JIRA_CATEGORY[i.status] ?? 'indeterminate' } },
      reporter: i.reporter,
      created: jiraTime(i.created),
      updated: jiraTime(i.updated),
    },
  });
  const commentView = (c: JiraComment) => ({ id: c.id, body: c.body, author: c.author, created: jiraTime(c.created), updated: jiraTime(c.created) });

  function jiraApi(method: string, path: string, body: Json): Reply {
    if (path === '/rest/api/3/myself') return { body: { ...JIRA_BOT, emailAddress: JIRA_EMAIL, active: true } };
    if (path === '/rest/api/3/issue' && method === 'POST') {
      const fields = (body?.fields ?? {}) as Record<string, Json>;
      const project = String(fields.project?.key ?? '');
      if (!/^[A-Z][A-Z0-9]+$/.test(project)) return { status: 400, body: { errorMessages: [], errors: { project: 'Specify a valid project ID or key' } } };
      if (!String(fields.summary ?? '').trim()) return { status: 400, body: { errorMessages: [], errors: { summary: 'You must specify a summary of the issue.' } } };
      const issue = newIssue(`${project}-${++issueSeq}`, fields, JIRA_BOT);
      return { status: 201, body: { id: issue.id, key: issue.key, self: issueView(issue).self } };
    }
    const m = /^\/rest\/api\/3\/issue\/([^/]+)(\/comment|\/transitions)?$/.exec(path);
    if (!m) return { status: 404, body: { errorMessages: ['Not found'] } };
    const ref = decodeURIComponent(m[1]!);
    const issue = issues.get(ref) ?? [...issues.values()].find((i) => i.id === ref);
    if (!issue) return { status: 404, body: { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} } };
    if (m[2] === '/comment') {
      if (method === 'POST') return { status: 201, body: commentView(jiraComment(issue, JIRA_BOT, body?.body ?? adf(''))) };
      const list = [...issue.comments].sort((a, b) => b.created - a.created || Number(b.id) - Number(a.id));
      return { body: { startAt: 0, maxResults: 50, total: list.length, comments: list.slice(0, 50).map(commentView) } };
    }
    if (m[2] === '/transitions') {
      if (method === 'POST') {
        const t = JIRA_TRANSITIONS.find((x) => x.id === String(body?.transition?.id ?? ''));
        if (!t || t.to === issue.status) return { status: 400, body: { errorMessages: [`Transition id '${String(body?.transition?.id)}' is not valid for this issue.`], errors: {} } };
        jiraMove(issue, t.to, JIRA_BOT);
        return { status: 204 };
      }
      return {
        body: {
          transitions: JIRA_TRANSITIONS.filter((t) => t.to !== issue.status).map((t) => ({ id: t.id, name: t.name, to: { name: t.to, statusCategory: { key: JIRA_CATEGORY[t.to] } } })),
        },
      };
    }
    if (method === 'PUT') {
      const fields = (body?.fields ?? {}) as Record<string, Json>;
      for (const [k, v] of Object.entries(fields)) {
        if (JSON.stringify(issue.fields[k]) === JSON.stringify(v)) continue;
        const text =
          k === 'priority'
            ? `changed the priority to ${String(v?.name ?? '')}`
            : k === 'summary'
              ? `renamed the issue to "${String(v)}"`
              : k === 'labels' && Array.isArray(v)
                ? `set the labels to ${v.join(', ')}`
                : `updated ${k}`;
        issue.history.push({ at: now(), who: JIRA_BOT.displayName, text });
      }
      issue.fields = { ...issue.fields, ...fields };
      issue.updated = now();
      return { status: 204 };
    }
    return { body: issueView(issue) };
  }

  const lozenge = (status: string) => {
    const cat = JIRA_CATEGORY[status] ?? 'indeterminate';
    const [bg, fg] = cat === 'done' ? ['#dcfff1', '#216e4e'] : cat === 'new' ? ['#e4e6ea', '#44546f'] : ['#e9f2ff', '#0055cc'];
    return `<span class="pill" style="background:${bg};color:${fg}">${esc(status)}</span>`;
  };

  function jiraList(): string {
    const rows = [...issues.values()]
      .sort((a, b) => b.updated - a.updated)
      .map(
        (i) =>
          `<tr><td>${anchor(`/jira/browse/${i.key}`, i.key)}</td><td>${esc(i.fields.summary ?? '')}</td><td>${lozenge(i.status)}</td><td>${esc(i.fields.priority?.name ?? 'Medium')}</td><td class="muted">${esc(i.reporter.displayName)}</td><td class="muted">${stamp(i.updated)}</td></tr>`,
      )
      .join('');
    return page({
      title: 'Issues · Jira',
      brand: 'Jira',
      accent: '#0052cc',
      nav: [['/jira/', 'Issues']],
      body: `<div class="crumbs muted small">Projects / Operations</div><h1>Operations (OPS)</h1><div class="card flush"><table><thead><tr><th>Key</th><th>Summary</th><th>Status</th><th>Priority</th><th>Reporter</th><th>Updated</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="empty">No issues yet.</td></tr>'}</tbody></table></div>`,
    });
  }

  function jiraPage(i: JiraIssue): string {
    const activity = [
      ...i.comments.map((c) => ({
        at: c.created,
        html: `<div class="entry"><div class="row">${avatar(c.author.displayName, 28)}<span class="who">${esc(c.author.displayName)}</span><span class="muted small">${stamp(c.created)}</span></div><div class="body">${linkify(adfText(c.body))}</div></div>`,
      })),
      ...i.history.map((h) => ({ at: h.at, html: `<div class="entry history"><span class="who">${esc(h.who)}</span> ${esc(h.text)} <span class="muted small">· ${stamp(h.at)}</span></div>` })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((e) => e.html)
      .join('');
    const labels = Array.isArray(i.fields.labels) ? (i.fields.labels as string[]) : [];
    const details = `<dl><dt>Status</dt><dd>${lozenge(i.status)}</dd><dt>Priority</dt><dd>${esc(i.fields.priority?.name ?? 'Medium')}</dd><dt>Type</dt><dd>${esc(i.fields.issuetype?.name ?? 'Task')}</dd><dt>Labels</dt><dd>${labels.map((l) => `<span class="label">${esc(l)}</span>`).join('') || 'None'}</dd><dt>Reporter</dt><dd>${esc(i.reporter.displayName)}</dd><dt>Created</dt><dd>${stamp(i.created)}</dd><dt>Updated</dt><dd>${stamp(i.updated)}</dd></dl>`;
    return page({
      title: `${i.key} · Jira`,
      brand: 'Jira',
      accent: '#0052cc',
      nav: [['/jira/', 'Issues']],
      body: `<div class="crumbs muted small">Projects / Operations / ${esc(i.key)}</div><h1>${esc(i.fields.summary ?? i.key)}</h1><div class="grid"><div><div class="card"><h2>Description</h2><div class="body">${linkify(adfText(i.fields.description) || 'No description')}</div></div><div class="card"><h2>Activity</h2>${activity || '<p class="muted">No activity yet.</p>'}</div></div><aside class="card">${details}</aside></div>`,
    });
  }

  // ---------------------------------------------------------------- ServiceNow

  const records = new Map<string, SnRecord>();
  const journal: SnEntry[] = [];
  let recordSeq = 0;

  function snNote(r: SnRecord, element: SnEntry['element'], value: string, by: string): void {
    const v = value.trim();
    if (!v) return;
    journal.push({ sys_id: md5(`journal-${journal.length}-${r.sys_id}`), element_id: r.sys_id, element, value: v, by, at: now() });
    r.updated = now();
  }
  function snApply(r: SnRecord, fields: Record<string, Json>, by: string): void {
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'work_notes' || k === 'comments') snNote(r, k, String(v ?? ''), by);
      else if (k === 'state') {
        const next = String(v);
        if (next === r.state) continue;
        r.history.push({ at: now(), who: by, text: `State changed from ${SN_STATES[r.state] ?? r.state} to ${SN_STATES[next] ?? next}` });
        r.state = next;
      } else if (r.fields[k] !== v) {
        r.fields[k] = v;
        if (k === 'close_code') r.history.push({ at: now(), who: by, text: `Resolution code set to ${String(v)}` });
      }
    }
    r.updated = now();
  }
  const snView = (r: SnRecord) => ({ ...r.fields, sys_id: r.sys_id, number: r.number, state: r.state, sys_created_on: snTime(r.created), sys_updated_on: snTime(r.updated) });

  function snApi(method: string, path: string, q: URLSearchParams, body: Json): Reply {
    const limit = Math.min(Number(q.get('sysparm_limit') ?? 50) || 50, 1000);
    if (path === '/api/now/table/incident') {
      if (method === 'POST') {
        const n = ++recordSeq;
        const t = now();
        const { work_notes: notes, comments, state, ...fields } = (body ?? {}) as Record<string, Json>;
        const r: SnRecord = {
          sys_id: md5(`acme-incident-${n}`),
          number: `INC${String(10_040 + n).padStart(7, '0')}`,
          state: '1',
          created: t,
          updated: t,
          fields,
          history: [{ at: t, who: SN_USER, text: 'Created the incident' }],
        };
        records.set(r.sys_id, r);
        snApply(r, { ...(state ? { state } : {}), ...(notes ? { work_notes: notes } : {}), ...(comments ? { comments } : {}) }, SN_USER);
        return { status: 201, body: { result: snView(r) } };
      }
      const query = q.get('sysparm_query') ?? '';
      const bySys = /(?:^|\^)sys_id=([^^]+)/.exec(query)?.[1];
      const byNumber = /(?:^|\^)number=([^^]+)/.exec(query)?.[1]?.toUpperCase();
      const list = [...records.values()].filter((r) => (!bySys || r.sys_id === bySys) && (!byNumber || r.number === byNumber));
      return { body: { result: list.slice(0, limit).map(snView) } };
    }
    const m = /^\/api\/now\/table\/incident\/([0-9a-f]{32})$/.exec(path);
    if (m) {
      const r = records.get(m[1]!);
      if (!r) return { status: 404, body: { error: { message: 'No Record found', detail: "Record doesn't exist or ACL restricts the record retrieval" }, status: 'failure' } };
      if (method === 'PATCH' || method === 'PUT') snApply(r, (body ?? {}) as Record<string, Json>, SN_USER);
      return { body: { result: snView(r) } };
    }
    if (path === '/api/now/table/sys_journal_field') {
      const parts = (q.get('sysparm_query') ?? '').split('^');
      const id = parts.find((p) => p.startsWith('element_id='))?.slice('element_id='.length);
      const elements = parts.find((p) => p.startsWith('elementIN'))?.slice('elementIN'.length).split(',');
      const after = parts.find((p) => p.startsWith('sys_created_on>'))?.slice('sys_created_on>'.length);
      const afterMs = after ? Date.parse(`${after.replace(' ', 'T')}Z`) : Number.NaN;
      const list = journal
        .filter((j) => (!id || j.element_id === id) && (!elements || elements.includes(j.element)) && (Number.isNaN(afterMs) || j.at > afterMs))
        .sort((a, b) => a.at - b.at);
      return {
        body: {
          result: list.slice(0, limit).map((j) => ({ sys_id: j.sys_id, element: j.element, element_id: j.element_id, value: j.value, sys_created_by: j.by, sys_created_on: snTime(j.at) })),
        },
      };
    }
    return { status: 404, body: { error: { message: 'Invalid table', detail: path }, status: 'failure' } };
  }

  const snState = (state: string) => {
    const [bg, fg] = state === '6' || state === '7' ? ['#dcfce7', '#166534'] : state === '3' ? ['#fef3c7', '#92400e'] : state === '8' ? ['#e5e7eb', '#374151'] : ['#dbeafe', '#1e40af'];
    return `<span class="pill" style="background:${bg};color:${fg}">${esc(SN_STATES[state] ?? state)}</span>`;
  };
  const recordHref = (r: SnRecord) => `/servicenow/nav_to.do?uri=${encodeURIComponent(`incident.do?sys_id=${r.sys_id}`)}`;

  function snList(): string {
    const rows = [...records.values()]
      .sort((a, b) => b.updated - a.updated)
      .map(
        (r) =>
          `<tr><td>${anchor(recordHref(r), r.number)}</td><td>${esc(r.fields.short_description ?? '')}</td><td>${snState(r.state)}</td><td>${esc(r.fields.assignment_group ?? '')}</td><td class="muted">${stamp(r.updated)}</td></tr>`,
      )
      .join('');
    return page({
      title: 'Incidents · ServiceNow',
      brand: 'ServiceNow',
      accent: '#1f6f5c',
      nav: [['/servicenow/', 'Incidents']],
      body: `<h1>Incidents</h1><div class="card flush"><table><thead><tr><th>Number</th><th>Short description</th><th>State</th><th>Assignment group</th><th>Updated</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="empty">No incidents yet.</td></tr>'}</tbody></table></div>`,
    });
  }

  function snPage(r: SnRecord): string {
    const who = (u: string) => SN_NAMES[u] ?? u;
    const feed = [
      ...journal
        .filter((j) => j.element_id === r.sys_id)
        .map((j) => ({
          at: j.at,
          html: `<div class="entry sn-${j.element}"><div class="row">${avatar(who(j.by), 28)}<span class="who">${esc(who(j.by))}</span><span class="muted small">${j.element === 'work_notes' ? 'Work notes' : 'Additional comments'} · ${stamp(j.at)}</span></div><div class="body">${linkify(j.value)}</div></div>`,
        })),
      ...r.history.map((h) => ({ at: h.at, html: `<div class="entry history"><span class="who">${esc(who(h.who))}</span> · ${esc(h.text)} <span class="muted small">· ${stamp(h.at)}</span></div>` })),
    ]
      .sort((a, b) => b.at - a.at)
      .map((e) => e.html)
      .join('');
    const f = r.fields;
    const urgency = f.urgency ? `${String(f.urgency)} / ${String(f.impact ?? f.urgency)}` : '3 / 3';
    const form = `<dl class="form"><dt>Number</dt><dd>${esc(r.number)}</dd><dt>State</dt><dd>${snState(r.state)}</dd><dt>Category</dt><dd>${esc(f.category ?? 'inquiry')}</dd><dt>Assignment group</dt><dd>${esc(f.assignment_group ?? '')}</dd><dt>Urgency / impact</dt><dd>${esc(urgency)}</dd><dt>Correlation ID</dt><dd>${esc(f.correlation_id ?? '')}</dd>${f.close_code ? `<dt>Resolution code</dt><dd>${esc(f.close_code)}</dd>` : ''}${f.close_notes ? `<dt>Resolution notes</dt><dd>${esc(f.close_notes)}</dd>` : ''}<dt>Opened</dt><dd>${stamp(r.created)}</dd><dt>Updated</dt><dd>${stamp(r.updated)}</dd></dl>`;
    return page({
      title: `${r.number} · ServiceNow`,
      brand: 'ServiceNow',
      accent: '#1f6f5c',
      nav: [['/servicenow/', 'Incidents']],
      css: '.sn-work_notes{border-left:3px solid #f2c94c;padding-left:12px}.sn-comments{border-left:3px solid #c4cbd4;padding-left:12px}dl.form{grid-template-columns:140px minmax(0,1fr)}',
      body: `<div class="crumbs muted small">Incident</div><h1>${esc(r.number)}: ${esc(f.short_description ?? '')}</h1><div class="grid"><div><div class="card"><h2>Description</h2><div class="body">${linkify(String(f.description ?? '') || 'No description')}</div></div><div class="card"><h2>Activity</h2>${feed || '<p class="muted">No activity yet.</p>'}</div></div><aside class="card">${form}</aside></div>`,
    });
  }

  // ---------------------------------------------------------------- Slack

  const slackUsers = new Map<string, SlackUser>();
  const addUser = (u: SlackUser) => slackUsers.set(u.id, u);
  addUser({ id: 'UOPSVORN', name: 'opsvorn', realName: 'Opsvorn', email: null, bot: true });
  for (const p of people) {
    const first = p.name.split(/\s+/)[0] || p.email.split('@')[0] || 'user';
    addUser({ id: `U${first.toUpperCase().replace(/[^A-Z0-9]/g, '')}`, name: first.toLowerCase(), realName: p.name, email: p.email.toLowerCase() });
  }
  addUser({ id: 'UDANA', name: 'dana', realName: 'Dana Reyes', email: 'dana@acme.example' });
  addUser({ id: 'UPRIYA', name: 'priya', realName: 'Priya Shah', email: 'priya@acme.example' });

  const channels = new Map<string, SlackChannel>();
  let tsSeq = 0;
  const newTs = () => {
    const us = now() * 1000 + (tsSeq++ % 1000);
    return `${Math.floor(us / 1e6)}.${String(us % 1e6).padStart(6, '0')}`;
  };
  function openChannel(name: string, isPrivate = false): SlackChannel {
    const ch: SlackChannel = { id: `C0${md5(name).slice(0, 8).toUpperCase()}`, name, isPrivate, topic: '', created: now(), members: new Set(['UOPSVORN']), archived: false, messages: [], pins: new Set() };
    channels.set(ch.id, ch);
    return ch;
  }
  function post(ch: SlackChannel, user: string, text: string, extra: Partial<SlackMessage> = {}): SlackMessage {
    const msg: SlackMessage = { ts: newTs(), user, text, at: now(), ...extra };
    ch.messages.push(msg);
    return msg;
  }
  const incidentsChannel = openChannel('incidents');
  incidentsChannel.topic = 'Incident announcements. Join the incident channel to help.';
  for (const id of slackUsers.keys()) incidentsChannel.members.add(id);

  const findChannel = (ref: unknown) => {
    const s = String(ref ?? '').replace(/^#/, '');
    return channels.get(s) ?? [...channels.values()].find((c) => c.name === s);
  };
  const channelView = (c: SlackChannel) => ({
    id: c.id,
    name: c.name,
    is_channel: !c.isPrivate,
    is_group: c.isPrivate,
    is_private: c.isPrivate,
    is_archived: c.archived,
    created: Math.floor(c.created / 1000),
    creator: 'UOPSVORN',
    topic: { value: c.topic },
    num_members: c.members.size,
  });
  const userView = (u: SlackUser) => ({
    id: u.id,
    team_id: 'T0ACME',
    name: u.name,
    real_name: u.realName,
    is_bot: Boolean(u.bot),
    profile: { real_name: u.realName, display_name: u.name, ...(u.email ? { email: u.email } : {}) },
  });
  const messageView = (ch: SlackChannel, m: SlackMessage) => ({
    type: 'message',
    ts: m.ts,
    user: m.user,
    text: m.text,
    ...(m.subtype ? { subtype: m.subtype } : {}),
    ...(m.blocks ? { blocks: m.blocks } : {}),
    ...(m.threadTs ? { thread_ts: m.threadTs } : {}),
    ...(ch.pins.has(m.ts) ? { pinned_to: [ch.id] } : {}),
  });

  function slackApi(method: string, args: Record<string, Json>): Reply {
    const ok = (extra: Record<string, unknown> = {}): Reply => ({ body: { ok: true, ...extra } });
    const fail = (error: string): Reply => ({ body: { ok: false, error } });
    switch (method) {
      case 'auth.test':
        return ok({ url: `${url}/slack/`, team: 'Acme', user: 'opsvorn', team_id: 'T0ACME', user_id: 'UOPSVORN', bot_id: 'BOPSVORN' });
      case 'conversations.create': {
        const name = String(args.name ?? '');
        if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name)) return fail('invalid_name_specials');
        if (findChannel(name)) return fail('name_taken');
        const ch = openChannel(name, args.is_private === true || args.is_private === 'true');
        post(ch, 'UOPSVORN', 'has joined the channel', { subtype: 'channel_join' });
        return ok({ channel: channelView(ch) });
      }
      case 'conversations.invite': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        const ids = String(args.users ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (ids.some((id) => !slackUsers.has(id))) return fail('user_not_found');
        for (const id of ids) {
          if (ch.members.has(id)) continue;
          ch.members.add(id);
          post(ch, id, 'was added to the channel by <@UOPSVORN>', { subtype: 'channel_join' });
        }
        return ok({ channel: channelView(ch) });
      }
      case 'conversations.setTopic': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        ch.topic = String(args.topic ?? '');
        post(ch, 'UOPSVORN', `set the channel topic: ${ch.topic}`, { subtype: 'channel_topic' });
        return ok({ channel: channelView(ch) });
      }
      case 'chat.postMessage': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        if (ch.archived) return fail('is_archived');
        const msg = post(ch, 'UOPSVORN', String(args.text ?? ''), {
          ...(Array.isArray(args.blocks) ? { blocks: args.blocks as Json[] } : {}),
          ...(args.thread_ts ? { threadTs: String(args.thread_ts) } : {}),
        });
        return ok({ channel: ch.id, ts: msg.ts, message: messageView(ch, msg) });
      }
      case 'pins.add': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        const ts = String(args.timestamp ?? '');
        if (!ch.messages.some((m) => m.ts === ts)) return fail('message_not_found');
        if (ch.pins.has(ts)) return fail('already_pinned');
        ch.pins.add(ts);
        post(ch, 'UOPSVORN', 'pinned a message to this channel.', { subtype: 'pinned_item' });
        return ok();
      }
      case 'users.lookupByEmail': {
        const email = String(args.email ?? '').toLowerCase();
        const u = [...slackUsers.values()].find((x) => x.email === email);
        return u ? ok({ user: userView(u) }) : fail('users_not_found');
      }
      case 'users.info': {
        const u = slackUsers.get(String(args.user ?? ''));
        return u ? ok({ user: userView(u) }) : fail('user_not_found');
      }
      case 'conversations.history': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        const latest = args.latest ? Number(args.latest) : Number.POSITIVE_INFINITY;
        const oldest = args.oldest ? Number(args.oldest) : Number.NEGATIVE_INFINITY;
        const limit = Math.min(Number(args.limit ?? 100) || 100, 1000);
        const list = ch.messages.filter((m) => (!m.threadTs || m.threadTs === m.ts) && Number(m.ts) < latest && Number(m.ts) > oldest).reverse();
        return ok({ messages: list.slice(0, limit).map((m) => messageView(ch, m)), has_more: list.length > limit });
      }
      case 'conversations.replies': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        const ts = String(args.ts ?? '');
        const parent = ch.messages.find((m) => m.ts === ts);
        if (!parent) return fail('thread_not_found');
        return ok({ messages: [parent, ...ch.messages.filter((m) => m.threadTs === ts && m.ts !== ts)].map((m) => messageView(ch, m)), has_more: false });
      }
      case 'conversations.archive': {
        const ch = findChannel(args.channel);
        if (!ch) return fail('channel_not_found');
        if (ch.archived) return fail('already_archived');
        post(ch, 'UOPSVORN', 'archived the channel', { subtype: 'channel_archive' });
        ch.archived = true;
        return ok();
      }
      default:
        return fail('unknown_method');
    }
  }

  const unslack = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  function inline(s: string): string {
    return esc(unslack(s))
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<b>$2</b>')
      .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, '$1<i>$2</i>')
      .replace(/(^|[\s(])~([^~\n]+)~(?=$|[\s).,!?:;])/g, '$1<s>$2</s>')
      .replace(/:([a-z0-9_+-]+):/g, (m, name: string) => EMOJI[name] ?? m)
      .replace(/\n/g, '<br>');
  }
  function token(raw: string): string {
    const bar = raw.indexOf('|');
    const target = bar < 0 ? raw : raw.slice(0, bar);
    const label = bar < 0 ? '' : raw.slice(bar + 1);
    if (target.startsWith('#C')) {
      const id = target.slice(1);
      return anchor(`/slack/archives/${id}`, `#${unslack(label) || channels.get(id)?.name || id}`, 'mention');
    }
    if (target.startsWith('@U') || target.startsWith('@W')) {
      const u = slackUsers.get(target.slice(1));
      return `<span class="mention">@${esc(unslack(label) || u?.realName || target.slice(1))}</span>`;
    }
    if (target.startsWith('!')) return `<span class="mention">@${esc(unslack(label) || target.slice(1).split('^')[0])}</span>`;
    return anchor(unslack(target), unslack(label || target));
  }
  function mrkdwn(text: string): string {
    let out = '';
    let last = 0;
    for (const m of text.matchAll(/<([^<>\n]+)>/g)) {
      const index = m.index ?? 0;
      out += inline(text.slice(last, index)) + token(m[1]!);
      last = index + m[0].length;
    }
    return out + inline(text.slice(last));
  }
  function blocksHtml(blocks: Json[]): string {
    const text = (t: Json) => (t?.type === 'mrkdwn' ? mrkdwn(String(t.text ?? '')) : esc(t?.text ?? ''));
    return blocks
      .map((b) => {
        switch (b?.type) {
          case 'header':
            return `<div class="b-header">${esc(b.text?.text ?? '')}</div>`;
          case 'section':
            return `<div class="b-section">${b.text ? `<div>${text(b.text)}</div>` : ''}${Array.isArray(b.fields) ? `<div class="b-fields">${b.fields.map((f: Json) => `<div>${text(f)}</div>`).join('')}</div>` : ''}</div>`;
          case 'context':
            return `<div class="b-context">${(Array.isArray(b.elements) ? b.elements : [])
              .filter((e: Json) => e?.type !== 'image')
              .map((e: Json) => `<span>${text(e)}</span>`)
              .join(' ')}</div>`;
          case 'divider':
            return '<hr>';
          case 'actions':
            return `<div class="b-actions">${(Array.isArray(b.elements) ? b.elements : [])
              .map((e: Json) => (e?.url ? anchor(String(e.url), String(e.text?.text ?? 'Open'), 'btn') : `<span class="btn">${esc(e?.text?.text ?? '')}</span>`))
              .join('')}</div>`;
          default:
            return '';
        }
      })
      .join('');
  }
  function slackMessage(ch: SlackChannel, m: SlackMessage): string {
    const u = slackUsers.get(m.user);
    const name = u?.realName ?? m.user;
    if (m.subtype) {
      return `<div class="msg sys">${avatar(name, 20)}<div><b>${esc(name)}</b> ${mrkdwn(m.text)} <span class="muted small">${stamp(m.at)}</span></div></div>`;
    }
    const replies = ch.messages.filter((r) => r.threadTs === m.ts && r.ts !== m.ts).length;
    return `<div class="msg">${avatar(name)}<div class="msg-main"><div><b>${esc(name)}</b>${u?.bot ? ' <span class="app">APP</span>' : ''} <span class="muted small">${stamp(m.at)}</span>${ch.pins.has(m.ts) ? ' <span class="pin">📌 Pinned</span>' : ''}</div>${m.blocks?.length ? blocksHtml(m.blocks) : `<div>${mrkdwn(m.text)}</div>`}${replies ? `<div class="small"><a href="#">${replies} ${replies === 1 ? 'reply' : 'replies'}</a></div>` : ''}</div></div>`;
  }
  const SLACK_CSS = `
.slack{display:grid;grid-template-columns:250px minmax(0,1fr);min-height:calc(100vh - 48px - 52px);background:#fff}
.slack aside{background:#3f0e40;color:#e7d6e8;padding:14px 0}
.slack aside .ws{font-weight:700;color:#fff;font-size:16px;padding:0 18px 12px;border-bottom:1px solid rgba(255,255,255,.12);margin-bottom:10px}
.slack aside .sec{font-size:12px;text-transform:uppercase;letter-spacing:.05em;padding:6px 18px;opacity:.75}
.slack aside a.chan{display:block;padding:4px 18px;color:#e7d6e8;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.slack aside a.chan.on{background:#1164a3;color:#fff}
.slack aside a.chan.arch{opacity:.55}
.slack section{display:flex;flex-direction:column;min-width:0}
.slack .chead{padding:12px 22px;border-bottom:1px solid #e3e6ea}
.slack .chead .cname{font-weight:800;font-size:17px}
.slack .chead .topic{color:#616061;font-size:13px;margin-top:2px}
.slack .msgs{padding:10px 22px 24px}
.msg{display:flex;gap:10px;padding:8px 0}
.msg .msg-main{min-width:0;flex:1}
.msg.sys{align-items:center;gap:8px;padding:3px 0;color:#616061;font-size:13px}
.msg.sys b{color:#1d1c1d}
.app{font-size:10px;background:#e8e8e8;color:#616061;border-radius:3px;padding:1px 4px;font-weight:700}
.pin{font-size:12px;color:#8a6d00}
.mention{background:#e8f5fa;color:#1264a3;border-radius:3px;padding:0 2px;text-decoration:none}
code{background:#f6f6f6;border:1px solid #e1e1e1;border-radius:3px;padding:0 3px;font-size:12px;color:#c7254e}
.b-header{font-weight:800;font-size:16px;margin:2px 0 4px}
.b-section{margin:4px 0}
.b-fields{display:grid;grid-template-columns:1fr 1fr;gap:6px 18px;margin-top:6px}
.b-context{color:#616061;font-size:12px;margin:6px 0}
.b-context a{color:#1264a3}
hr{border:0;border-top:1px solid #e3e6ea;margin:8px 0}
.slack .msgs a{color:#1264a3}
`;
  const firstChannel = () => [...channels.values()].find((c) => c.name.startsWith('inc-') && !c.archived) ?? incidentsChannel;

  function slackPage(ch: SlackChannel): string {
    const list = [...channels.values()].sort((a, b) => (a.name === 'incidents' ? -1 : b.name === 'incidents' ? 1 : a.name.localeCompare(b.name)));
    const side = list
      .map((c) => `<a class="chan${c === ch ? ' on' : ''}${c.archived ? ' arch' : ''}" href="/slack/archives/${esc(c.id)}">${c.isPrivate ? '🔒' : '#'} ${esc(c.name)}</a>`)
      .join('');
    const msgs = ch.messages.filter((m) => !m.threadTs || m.threadTs === m.ts).map((m) => slackMessage(ch, m));
    const body = `<div class="slack"><aside><div class="ws">Acme</div><div class="sec">Channels</div>${side}</aside><section><div class="chead"><div class="cname">${ch.isPrivate ? '🔒' : '#'} ${esc(ch.name)}${ch.archived ? ' <span class="muted small">(archived)</span>' : ''}</div>${ch.topic ? `<div class="topic">${mrkdwn(ch.topic)}</div>` : ''}<div class="muted small">${ch.members.size} members</div></div><div class="msgs">${msgs.join('') || '<p class="muted">No messages yet.</p>'}</div></section></div>`;
    return page({ title: `#${ch.name} · Slack`, brand: 'Slack', accent: '#4a154b', nav: [['/slack/', 'Workspace']], body, css: SLACK_CSS, bare: true });
  }

  // ---------------------------------------------------------------- Teams

  const cards: Array<{ at: number; card: Json }> = [];
  const teamsText = (s: string) =>
    esc(s)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, u: string) => {
        const h = hrefOf(u.replace(/&amp;/g, '&'));
        return h ? `<a href="${esc(h)}">${label}</a>` : label;
      })
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\n/g, '<br>');
  function cardHtml(card: Json): string {
    const content = card?.attachments?.[0]?.content ?? card;
    const el = (e: Json): string => {
      switch (e?.type) {
        case 'Container':
          return `<div class="t-container">${(Array.isArray(e.items) ? e.items : []).map(el).join('')}</div>`;
        case 'ColumnSet':
          return `<div class="t-columns">${(Array.isArray(e.columns) ? e.columns : []).map((c: Json) => `<div>${(Array.isArray(c?.items) ? c.items : []).map(el).join('')}</div>`).join('')}</div>`;
        case 'TextBlock': {
          const cls = [e.weight === 'Bolder' ? 'b' : '', e.size === 'Large' || e.size === 'ExtraLarge' ? 'lg' : e.size === 'Medium' ? 'md' : '', e.isSubtle ? 'muted' : ''].filter(Boolean).join(' ');
          return `<div class="t-text ${cls}">${teamsText(String(e.text ?? ''))}</div>`;
        }
        case 'FactSet':
          return `<table class="t-facts">${(Array.isArray(e.facts) ? e.facts : []).map((f: Json) => `<tr><th>${esc(f?.title)}</th><td>${teamsText(String(f?.value ?? ''))}</td></tr>`).join('')}</table>`;
        default:
          return '';
      }
    };
    const actions = (Array.isArray(content?.actions) ? content.actions : []).map((a: Json) => (a?.url ? anchor(String(a.url), String(a.title ?? 'Open'), 'btn') : '')).join('');
    return `${(Array.isArray(content?.body) ? content.body : []).map(el).join('')}${actions ? `<div>${actions}</div>` : ''}`;
  }
  /** The card's first line of text, for the index. */
  function cardTitle(card: Json): string {
    const first = (items: Json[]): string | null => {
      for (const e of items) {
        if (e?.type === 'TextBlock' && e.text) return String(e.text);
        const inner =
          e?.type === 'Container'
            ? first(Array.isArray(e.items) ? e.items : [])
            : e?.type === 'ColumnSet'
              ? first((Array.isArray(e.columns) ? e.columns : []).flatMap((c: Json) => (Array.isArray(c?.items) ? c.items : [])))
              : null;
        if (inner) return inner;
      }
      return null;
    };
    const content = card?.attachments?.[0]?.content ?? card;
    return first(Array.isArray(content?.body) ? content.body : []) ?? 'Card';
  }
  const TEAMS_CSS = `
.teams{max-width:860px}
.post{display:flex;gap:12px;margin-bottom:18px}
.post .bubble{flex:1;min-width:0;background:#fff;border:1px solid #e1dfdd;border-radius:6px;padding:12px 16px;border-left:4px solid #5b5fc7}
.t-text{margin:2px 0}.t-text.b{font-weight:700}.t-text.lg{font-size:18px}.t-text.md{font-size:15px}
.t-facts{width:auto;margin:8px 0}.t-facts th,.t-facts td{border:0;padding:2px 16px 2px 0;background:none;font-size:13px}.t-facts th{color:#605e5c}
.t-columns{display:flex;gap:16px}
`;
  function teamsPage(): string {
    const posts = cards
      .map(
        (c) =>
          `<div class="post">${avatar('Opsvorn Workflows', 32)}<div class="bubble"><div class="small"><b>Opsvorn</b> <span class="muted">via Workflows · ${stamp(c.at)}</span></div>${cardHtml(c.card)}</div></div>`,
      )
      .join('');
    return page({
      title: 'Incidents · Teams',
      brand: 'Microsoft Teams',
      accent: '#5b5fc7',
      nav: [['/teams/', 'Incidents channel']],
      css: TEAMS_CSS,
      body: `<div class="teams"><div class="crumbs muted small">Acme Operations</div><h1>Incidents</h1>${posts || '<div class="card empty">No cards yet.</div>'}</div>`,
    });
  }

  // ---------------------------------------------------------------- index and routing

  function indexPage(): string {
    const issueList = [...issues.values()]
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 6)
      .map((i) => `<li>${anchor(`/jira/browse/${i.key}`, i.key)} ${esc(i.fields.summary ?? '')}</li>`)
      .join('');
    const recordList = [...records.values()]
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 6)
      .map((r) => `<li>${anchor(recordHref(r), r.number)} ${esc(r.fields.short_description ?? '')}</li>`)
      .join('');
    const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const channelList = [...channels.values()].map((c) => `<li>${anchor(`/slack/archives/${c.id}`, `#${c.name}`)} <span class="muted">${count(c.messages.length, 'message')}</span></li>`).join('');
    const cardList = [...cards]
      .sort((a, b) => b.at - a.at)
      .slice(0, 6)
      .map((c) => `<li>${esc(cardTitle(c.card).replace(/\*\*/g, ''))} <span class="muted">${stamp(c.at)}</span></li>`)
      .join('');
    const tile = (title: string, href: string, blurb: string, list: string) =>
      `<div class="card"><h3>${anchor(href, title)}</h3><div class="muted">${esc(blurb)}</div>${list ? `<ul>${list}</ul>` : ''}</div>`;
    return page({
      title: 'Opsvorn demo stand-ins',
      brand: 'Opsvorn demo stand-ins',
      accent: '#334155',
      body: `<h1>Jira, ServiceNow, Slack and Teams for the demo</h1><p class="muted">The demo's case and incident connections point at this local server. Open a ticket, channel or card from Opsvorn, or start here.</p><div class="tiles">${tile('Jira', '/jira/', `${count(issues.size, 'issue')} in the OPS project`, issueList)}${tile('ServiceNow', '/servicenow/', count(records.size, 'incident'), recordList)}${tile('Slack', '/slack/', `${count(channels.size, 'channel')} in the Acme workspace`, channelList)}${tile('Microsoft Teams', '/teams/', `${count(cards.length, 'card')} in the Incidents channel`, cardList)}</div>`,
    });
  }

  const notFound = (what: string): Reply => ({
    status: 404,
    html: page({ title: 'Not found', brand: 'Opsvorn demo stand-ins', accent: '#334155', body: `<h1>Not found</h1><p class="muted">${esc(what)}</p>` }),
  });
  const JIRA_AUTH = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString('base64')}`;
  const SN_AUTH = `Basic ${Buffer.from(`${SN_USER}:${SN_PASSWORD}`).toString('base64')}`;

  function route(method: string, u: URL, auth: string, body: Json): Reply {
    const [, first = '', ...rest] = u.pathname.split('/');
    const sub = `/${rest.join('/')}`;
    switch (first) {
      case '':
        return { html: indexPage() };
      case 'favicon.ico':
        return { status: 204 };
      case 'jira': {
        if (sub === '/') return { html: jiraList() };
        const browse = /^\/browse\/([A-Za-z0-9_-]+)$/.exec(sub);
        if (browse) {
          const issue = issues.get(browse[1]!);
          return issue ? { html: jiraPage(issue) } : notFound(`There is no issue ${browse[1]!}.`);
        }
        if (auth !== JIRA_AUTH) return { status: 401, body: { errorMessages: ['Client must be authenticated to access this resource.'], errors: {} } };
        return jiraApi(method, sub, body);
      }
      case 'servicenow': {
        if (sub === '/') return { html: snList() };
        if (sub === '/nav_to.do') {
          const id = /sys_id=([0-9a-f]{32})/.exec(u.searchParams.get('uri') ?? '')?.[1];
          const r = id ? records.get(id) : undefined;
          return r ? { html: snPage(r) } : notFound('There is no such incident.');
        }
        if (auth !== SN_AUTH) return { status: 401, body: { error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' }, status: 'failure' } };
        return snApi(method, sub, u.searchParams, body);
      }
      case 'slack': {
        if (sub === '/') return { html: slackPage(firstChannel()) };
        const archive = /^\/archives\/([A-Z0-9]+)$/.exec(sub);
        if (archive) {
          const ch = channels.get(archive[1]!);
          return ch ? { html: slackPage(ch) } : notFound('There is no such channel.');
        }
        const call = /^\/api\/([a-zA-Z.]+)$/.exec(sub);
        if (!call) return notFound('There is no such page.');
        if (auth !== `Bearer ${SLACK_TOKEN}`) return { body: { ok: false, error: 'invalid_auth' } };
        const args = { ...Object.fromEntries(u.searchParams), ...(body && typeof body === 'object' ? (body as Record<string, Json>) : {}) };
        return slackApi(call[1]!, args);
      }
      case 'teams':
        if (sub === '/workflows/incidents' && method === 'POST') {
          cards.push({ at: now(), card: body });
          return { status: 202 };
        }
        if (sub === '/' || sub === '/workflows/incidents') return { html: teamsPage() };
        return notFound('There is no such page.');
      default:
        return notFound('There is no such page.');
    }
  }

  function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 5_000_000) {
          reject(new Error('Request body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function send(res: http.ServerResponse, r: Reply): void {
    if (r.html !== undefined) {
      res.writeHead(r.status ?? 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(r.html);
    } else if (r.body === undefined) {
      res.writeHead(r.status ?? 204);
      res.end();
    } else {
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r.body));
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let reply: Reply;
      try {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const raw = await readBody(req);
        const type = String(req.headers['content-type'] ?? '');
        let body: Json;
        try {
          body = !raw ? undefined : type.includes('json') ? JSON.parse(raw) : type.includes('x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : raw;
        } catch {
          send(res, { status: 400, body: { error: 'Malformed JSON' } });
          return;
        }
        reply = route(req.method ?? 'GET', u, String(req.headers.authorization ?? ''), body);
      } catch (err) {
        reply = { status: 500, body: { error: errorMessage(err) } };
      }
      send(res, reply);
    })();
  });

  return {
    get url() {
      return url;
    },
    setClock(ms: number | null) {
      clock = ms === null ? null : { base: ms, setAt: Date.now() };
    },
    async listen(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    jira: {
      /** An issue filed by a person on the Jira side (not by Opsvorn). */
      file(key: string, summary: string, description: string, status: string, labels: string[] = []) {
        const issue = newIssue(key, { project: { key: key.split('-')[0] }, issuetype: { name: 'Bug' }, summary, description: adf(description), priority: { name: 'Medium' }, labels }, DANA);
        jiraMove(issue, status, DANA);
      },
      comment(key: string, text: string) {
        const issue = issues.get(key);
        if (!issue) throw new Error(`Jira stand-in: no issue ${key}`);
        jiraComment(issue, DANA, adf(text));
      },
      move(key: string, status: string) {
        const issue = issues.get(key);
        if (!issue) throw new Error(`Jira stand-in: no issue ${key}`);
        jiraMove(issue, status, DANA);
      },
    },
    servicenow: {
      /** The service desk (not Opsvorn) comments on or changes a record. */
      desk(sysId: string, o: { comment?: string; state?: string }) {
        const r = records.get(sysId);
        if (!r) throw new Error(`ServiceNow stand-in: no record ${sysId}`);
        snApply(r, { ...(o.state ? { state: o.state, close_code: 'Solution provided', close_notes: o.comment ?? '' } : {}), ...(o.comment ? { comments: o.comment } : {}) }, 'priya.shah');
      },
    },
    slack: {
      /** Someone writes in the open incident channel. */
      say(userId: string, text: string): boolean {
        const ch = [...channels.values()].find((c) => c.name.startsWith('inc-') && !c.archived);
        if (!ch) return false;
        ch.members.add(userId);
        post(ch, userId, text);
        return true;
      },
    },
  };
}

type StandIns = ReturnType<typeof standIns>;

// ------------------------------------------------------------------ replay

/** Timestamps written while a step runs; everything else (alerts, incidents) belongs to other seeds. */
const SHIFT: Record<string, string[]> = {
  cases: ['created_at', 'updated_at', 'responded_at', 'closed_at'],
  case_comments: ['created_at', 'updated_at'],
  case_activity: ['created_at'],
  case_links: ['created_at'],
  case_watchers: ['created_at'],
  case_attachments: ['created_at'],
  case_tickets: ['created_at', 'updated_at', 'synced_at'],
  case_incident_links: ['created_at', 'updated_at'],
  case_connections: ['created_at', 'updated_at', 'checked_at'],
  case_projects: ['created_at', 'updated_at'],
  case_views: ['created_at', 'updated_at'],
  case_templates: ['created_at', 'updated_at'],
  incident_timeline: ['created_at', 'updated_at'],
  audit_log: ['created_at'],
};

async function moveBack(ctx: Ctx, from: number, to: number, byMs: number): Promise<void> {
  if (byMs <= 0) return;
  const lo = `'${new Date(from).toISOString()}'::timestamptz`;
  const hi = `'${new Date(to).toISOString()}'::timestamptz`;
  const within = (c: string) => `(${c} >= ${lo} and ${c} <= ${hi})`;
  const by = `make_interval(secs => ${(byMs / 1000).toFixed(3)})`;
  const moves = Object.entries(SHIFT).map(
    ([table, cols], i) => `m${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${within(c)} then ${c} - ${by} else ${c} end`).join(', ')} where ${cols.map(within).join(' or ')})`,
  );
  await ctx.db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
  // A Teams link keeps when its card was last sent in its jsonb meta, which the columns above miss.
  const sentAt = `(meta->>'sentAt')::timestamptz`;
  await ctx.db.execute(
    sql.raw(
      `update case_incident_links set meta = jsonb_set(meta, '{sentAt}', to_jsonb(to_char((${sentAt} - ${by}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) where meta->>'sentAt' is not null and ${within(sentAt)}`,
    ),
  );
}

type ProjectKey = 'OPS' | 'SEC' | 'SUP';
type Cast = Record<'ada' | 'grace' | 'alan' | 'katherine', Person>;

async function loadCast(kit: DemoKit): Promise<Cast> {
  const ids = Object.values(kit.story.people).map((p) => p.id);
  const rows = await kit.ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const one = (k: keyof Cast): Person => {
    const p = kit.story.people[k];
    const r = byId.get(p.id);
    return { id: p.id, name: r?.name || p.name || k, email: r?.email || p.email || `${k}@example.com` };
  };
  return { ada: one('ada'), grace: one('grace'), alan: one('alan'), katherine: one('katherine') };
}

async function replay(kit: DemoKit, cast: Cast, fakes: StandIns): Promise<number> {
  const { ctx, api } = kit;
  const { ada, grace, alan, katherine } = cast;
  const start = kit.start;
  const midnight = start - (start % DAY);
  const D = (daysAgo: number, h = 0, m = 0) => midnight - daysAgo * DAY + h * HOUR + m * MIN;
  const ago = (h: number, m = 0) => start - h * HOUR - m * MIN;
  // Minutes into the live incident (declared 34 minutes before the demo starts).
  const T = (m: number) => start - 34 * MIN + m * MIN;
  const SETUP = D(31, 15);
  const LATEST = start - MIN;

  const settle = async () => {
    for (let i = 0; i < 2; i++) {
      await casesWorkIdle(ctx);
      await incidentWorkIdle(ctx);
    }
    await casesWorkIdle(ctx);
  };

  /** Runs `fn` with the stand-ins at time `t`, then moves the rows it wrote back to `t`. */
  async function at<R>(t: number, fn: () => Promise<R>): Promise<R> {
    const target = Math.min(t, LATEST);
    const from = Date.now() - 1;
    fakes.setClock(target);
    let out: R | undefined;
    let failure: unknown;
    let failed = false;
    try {
      out = await fn();
    } catch (err) {
      failed = true;
      failure = err;
    }
    try {
      await settle();
    } catch {
      // Background work logs its own failures.
    }
    fakes.setClock(null);
    await moveBack(ctx, from, Date.now() + 1, from - target);
    if (failed) throw failure;
    return out as R;
  }

  // ---------------------------------------------------------------- what the story needs

  const alertNamed = async (pattern: string) =>
    (await ctx.db.select().from(alerts).where(ilike(alerts.summary, pattern)).orderBy(desc(alerts.createdAt)).limit(1))[0];
  const disk = await alertNamed('Disk usage%on db-2%');
  const cpu = await alertNamed('CPU throttling on search-3%');
  const fiveXx = await alertNamed('Search 5xx rate%');
  const incidentNamed = async (title: string) => (await ctx.db.select().from(incidents).where(eq(incidents.title, title)).limit(1))[0];
  const past = await incidentNamed('Slow search results');
  const live = await incidentNamed('Card payments failing for some customers');
  const infraId =
    disk?.serviceId ?? cpu?.serviceId ?? (await ctx.db.select({ id: services.id }).from(services).where(eq(services.name, 'Infrastructure')).limit(1))[0]?.id ?? null;
  const missing = [!disk && 'the db-2 disk alert', !cpu && 'the search-3 CPU alert', !fiveXx && 'the search 5xx alert', !past && 'the past incident', !live && 'the live incident'].filter(Boolean);
  if (missing.length) kit.log(`Cases demo: ${missing.join(', ')} not found; the cases that use them are skipped`);

  // ---------------------------------------------------------------- setup a month ago

  const conn = { jira: '', servicenow: '', slack: '', teams: '', bridge: '' };
  const projectIds: Record<ProjectKey, string> = { OPS: '', SEC: '', SUP: '' };

  await at(SETUP, async () => {
    const connect = async (kind: keyof typeof conn, name: string, config: Record<string, unknown>, secrets: Record<string, string> = {}) => {
      const view = await api<{ id: string }>('POST', '/case-connections', { kind, name, enabled: true, config, secrets });
      conn[kind] = view.id;
      const test = await api<{ ok: boolean; message: string }>('POST', `/case-connections/${view.id}/test`);
      if (!test.ok) kit.log(`Cases demo: testing the ${name} connection failed: ${test.message}`);
    };
    await connect(
      'jira',
      'Acme Jira',
      { baseUrl: `${fakes.url}/jira`, authType: 'basic', email: JIRA_EMAIL, projectKey: 'OPS', issueType: 'Task', autoIncidents: 'SEV-1' },
      { apiToken: JIRA_TOKEN },
    );
    await connect(
      'servicenow',
      'Acme ServiceNow',
      { instanceUrl: `${fakes.url}/servicenow`, username: SN_USER, assignmentGroup: 'Service Desk', category: 'inquiry', closeCode: 'Solution provided', autoIncidents: 'off' },
      { password: SN_PASSWORD },
    );
    await connect(
      'slack',
      'Acme Slack',
      { autoChannel: 'SEV-2', channelPrefix: 'inc', announceChannel: '#incidents', archiveOnResolve: true, apiUrl: `${fakes.url}/slack/api` },
      { botToken: SLACK_TOKEN, signingSecret: 'demo-slack-signing-secret' },
    );
    await connect('teams', 'Acme Teams', { autoCards: 'SEV-2' }, { webhookUrl: `${fakes.url}/teams/workflows/incidents` });
    await connect('bridge', 'Jitsi bridge', { provider: 'jitsi', urlTemplate: 'https://meet.jit.si/acme-{{key}}-{{slug}}', autoBridge: 'SEV-2' });

    const project = async (key: ProjectKey, body: Record<string, unknown>) => {
      projectIds[key] = (await api<{ id: string }>('POST', '/case-projects', { key, ...body })).id;
    };
    await project('OPS', {
      name: 'Operations',
      description: 'Follow-up work from alerts and incidents: fixes, maintenance and postmortem actions. Synced with the OPS project in Jira.',
      statuses: [
        { key: 'open', name: 'Open', category: 'open', color: 'slate' },
        { key: 'in_progress', name: 'In progress', category: 'active', color: 'sky' },
        { key: 'in_review', name: 'In review', category: 'active', color: 'violet' },
        { key: 'closed', name: 'Closed', category: 'done', color: 'emerald' },
      ],
      defaultTeam: 'SRE',
      sync: {
        connectionId: conn.jira,
        autoCreate: 'P2',
        projectKey: 'OPS',
        issueType: 'Task',
        statusMap: { open: 'To Do', in_progress: 'In Progress', in_review: 'In Review', closed: 'Done' },
        remoteStatusMap: { 'to do': 'open', backlog: 'open', 'in progress': 'in_progress', 'in review': 'in_review', done: 'closed' },
        syncComments: true,
      },
    });
    await project('SEC', {
      name: 'Security',
      description: 'Triage of security signals and application security findings.',
      statuses: [
        { key: 'open', name: 'Triage', category: 'open', color: 'slate' },
        { key: 'in_progress', name: 'Investigating', category: 'active', color: 'sky' },
        { key: 'contained', name: 'Contained', category: 'active', color: 'amber' },
        { key: 'closed', name: 'Closed', category: 'done', color: 'emerald' },
      ],
      slas: {
        P1: { responseMins: 15, resolveMins: 480 },
        P2: { responseMins: 30, resolveMins: 2880 },
        P3: { responseMins: 240, resolveMins: 10_080 },
        P4: { responseMins: 1440, resolveMins: 43_200 },
      },
      defaultTeam: 'Security',
    });
    await project('SUP', {
      name: 'Support escalations',
      description: 'Customer issues escalated from the service desk. Synced with ServiceNow incidents.',
      statuses: [
        { key: 'open', name: 'New', category: 'open', color: 'slate' },
        { key: 'in_progress', name: 'Investigating', category: 'active', color: 'sky' },
        { key: 'waiting', name: 'Waiting on customer', category: 'active', color: 'amber' },
        { key: 'closed', name: 'Resolved', category: 'done', color: 'emerald' },
      ],
      slas: {
        P1: { responseMins: 30, resolveMins: 480 },
        P2: { responseMins: 60, resolveMins: 1440 },
        P3: { responseMins: 480, resolveMins: 7200 },
        P4: { responseMins: 1440, resolveMins: 14_400 },
      },
      defaultTeam: 'Support',
      sync: {
        connectionId: conn.servicenow,
        autoCreate: null,
        statusMap: { open: '1', in_progress: '2', waiting: '3', closed: '6' },
        remoteStatusMap: {
          '1': 'open',
          '2': 'in_progress',
          '3': 'waiting',
          '6': 'closed',
          '7': 'closed',
          '8': 'closed',
          new: 'open',
          'in progress': 'in_progress',
          'on hold': 'waiting',
          resolved: 'closed',
          closed: 'closed',
          canceled: 'closed',
        },
        syncComments: true,
      },
    });

    const rule = (key: ProjectKey, body: Record<string, unknown>) => api('POST', `/case-projects/${projectIds[key]}/rules`, { enabled: true, ...body });
    const escalate = {
      name: 'Escalate breached cases',
      trigger: 'sla_breached',
      conditions: { priorities: ['P1', 'P2'] },
      actions: { addLabels: ['escalated'], watcherIds: [grace.id], comment: 'This case breached its SLA, so it was escalated. Grace Hopper (on-call lead) is now watching it.' },
    };
    if (infraId) {
      await rule('OPS', {
        name: 'Infrastructure alerts open cases',
        trigger: 'alert',
        conditions: { serviceIds: [infraId] },
        actions: { team: 'Platform', addLabels: ['infra'], assigneeId: alan.id },
      });
    }
    await rule('OPS', { name: 'Database work to Platform', trigger: 'labeled', conditions: { labels: ['database'] }, actions: { team: 'Platform', assigneeId: alan.id } });
    await rule('OPS', {
      name: 'Close when linked alerts resolve',
      trigger: 'links_resolved',
      conditions: { sources: ['alert'] },
      actions: { status: 'closed', comment: 'Every linked alert resolved, so this case was closed. Reopen it if follow-up work remains.' },
    });
    await rule('OPS', escalate);
    await rule('SEC', {
      name: 'Signals and findings to the security rota',
      trigger: 'created',
      conditions: { sources: ['signal', 'finding'] },
      actions: { team: 'Security', assigneeId: grace.id, addLabels: ['triage'] },
    });
    await rule('SEC', escalate);
    await rule('SUP', {
      name: 'Payment escalations to the payments team',
      trigger: 'labeled',
      conditions: { labels: ['payments'] },
      actions: { team: 'Payments', assigneeId: katherine.id, watcherIds: [grace.id] },
    });
    await rule('SUP', escalate);

    await api('POST', '/case-templates', {
      projectId: projectIds.OPS,
      name: 'Incident follow-up',
      title: 'Follow up: ',
      description: '## What happened\n\n## What we will change\n\n## How we will know it worked\n',
      priority: 'P3',
      labels: ['postmortem'],
      team: 'SRE',
    });
    await api('POST', '/case-templates', {
      projectId: projectIds.SEC,
      name: 'Security finding',
      title: 'Finding: ',
      description: '## Finding\n\n## Affected systems\n\n## Remediation\n',
      priority: 'P3',
      labels: ['finding'],
      team: 'Security',
    });
    await api('POST', '/case-templates', {
      projectId: projectIds.SUP,
      name: 'Customer escalation',
      title: 'Customer: ',
      description: '## Customer and account\n\n## What they reported\n\n## Steps to reproduce\n\n## Workaround\n',
      priority: 'P3',
      labels: ['customer'],
      team: 'Support',
    });

    await api('POST', '/case-views', { name: 'My open cases', shared: false, layout: 'list', filters: { assignees: ['me'], categories: ['open', 'active'], sort: 'sla' } });
    await api('POST', '/case-views', { name: 'SLA breached', shared: true, layout: 'list', filters: { sla: 'breached', sort: 'sla' } });
    await api('POST', '/case-views', { name: 'Operations board', shared: true, layout: 'board', filters: { projectId: projectIds.OPS } });
    await api('POST', '/case-views', { name: 'Unassigned triage', shared: true, layout: 'list', filters: { assignees: ['none'], categories: ['open', 'active'], sort: 'created' } });
  });

  // ---------------------------------------------------------------- helpers for the story

  const handles = new Map<string, { id: string; key: string }>();
  const handle = (name: string) => {
    const h = handles.get(name);
    if (!h) throw new Error(`case "${name}" was not created`);
    return h;
  };
  const row = async (name: string): Promise<CaseRow> => {
    const found = await findCase(ctx.db, handle(name).id);
    if (!found) throw new Error(`case "${name}" is gone`);
    return found.row;
  };
  const as = (p: Person): CaseActor => ({ userId: p.id, name: p.name, via: 'web' });
  const viaApi = (name: string): CaseActor => ({ userId: null, name, via: 'api' });
  const open = async (name: string, project: ProjectKey, input: Omit<CreateCaseInput, 'projectId'>, who: CaseActor) => {
    const c = await createCase(ctx, { ...input, projectId: projectIds[project] }, who);
    handles.set(name, { id: c.id, key: keyOfCase({ key: project }, c) });
  };
  const note = async (name: string, who: Person, body: string) => {
    await addComment(ctx, await row(name), { body }, as(who));
  };
  const change = async (name: string, who: Person, patch: CasePatch) => {
    await updateCase(ctx, handle(name).id, patch, as(who));
  };
  const ticketOf = async (name: string) => {
    const [t] = await ctx.db.select().from(caseTickets).where(eq(caseTickets.caseId, handle(name).id)).orderBy(asc(caseTickets.createdAt)).limit(1);
    if (!t) throw new Error(`case "${name}" has no ticket`);
    return t;
  };
  const refresh = async (name: string) => refreshTicket(ctx, await ticketOf(name));
  const attach = async (name: string, who: Person, file: string, contentType: string, text: string) => {
    await addAttachment(ctx, await row(name), { name: file, contentType, data: Buffer.from(text).toString('base64') }, as(who));
  };
  /** Replays an alert firing so the "alert" rules open the case they would have opened. */
  const replayAlert = async (name: string, a: typeof alerts.$inferSelect) => {
    await ctx.db.update(alerts).set({ status: 'triggered' }).where(eq(alerts.id, a.id));
    try {
      await onAlertTriggered(ctx, a.id);
    } finally {
      await ctx.db.update(alerts).set({ status: a.status }).where(eq(alerts.id, a.id));
    }
    const [link] = await ctx.db
      .select({ caseId: caseLinks.caseId })
      .from(caseLinks)
      .where(and(eq(caseLinks.kind, 'alert'), eq(caseLinks.ref, String(a.id))))
      .limit(1);
    const found = link ? await findCase(ctx.db, link.caseId) : null;
    if (!found) throw new Error(`no rule opened a case for alert ${a.id}`);
    handles.set(name, { id: found.row.id, key: keyOfCase(found.project.row, found.row) });
  };

  interface Step {
    t: number;
    label: string;
    run: () => Promise<unknown>;
  }
  const steps: Step[] = [];
  const step = (t: number, label: string, run: () => Promise<unknown>) => steps.push({ t, label, run });

  // ---------------------------------------------------------------- the first weeks

  // Quieter work from the weeks after setup, so analytics has a month of history. Every case is
  // answered and closed inside its project's SLA targets.
  step(D(29, 10, 0), 'CDN purge case', () =>
    open('cdn', 'OPS', { title: 'Purge the CDN automatically after a frontend deploy', priority: 'P4', assigneeId: katherine.id, team: 'SRE', labels: ['cdn'] }, as(katherine)),
  );
  step(D(29, 11, 0), 'CDN purge start', () => change('cdn', katherine, { status: 'in_progress' }));
  step(D(28, 15, 20), 'CDN purge note', () => note('cdn', katherine, 'The deploy pipeline now purges the changed asset paths right after the upload step. No more stale bundles after a release.'));
  step(D(28, 15, 22), 'CDN purge close', () => change('cdn', katherine, { status: 'closed' }));

  step(D(27, 10, 15), 'gateway key case', () =>
    open(
      'gateway-key',
      'OPS',
      {
        title: 'Rotate the API gateway signing key before it expires',
        description: 'The signing key the API gateway uses for internal tokens expires at the end of the month.',
        priority: 'P3',
        assigneeId: alan.id,
        team: 'Platform',
        labels: ['gateway'],
      },
      as(alan),
    ),
  );
  step(D(27, 10, 30), 'gateway key start', () => change('gateway-key', alan, { status: 'in_progress' }));
  step(D(27, 14, 40), 'gateway key note', () => note('gateway-key', alan, 'Rotated the key in the secrets manager and rolled the gateways one region at a time. The old key is revoked.'));
  step(D(27, 14, 42), 'gateway key close', () => change('gateway-key', alan, { status: 'closed' }));

  step(D(25, 13, 0), 'phishing case', () =>
    open(
      'phishing',
      'SEC',
      {
        title: 'Phishing email posing as a supplier invoice sent to finance',
        description: 'Two people in finance reported an invoice email from a look-alike supplier domain with a link to a fake sign-in page.',
        priority: 'P2',
        assigneeId: grace.id,
        team: 'Security',
        labels: ['phishing'],
      },
      as(ada),
    ),
  );
  step(D(25, 13, 12), 'phishing start', () => change('phishing', grace, { status: 'in_progress' }));
  step(D(25, 15, 40), 'phishing note', () =>
    note('phishing', grace, 'Blocked the sender domain and pulled the message from six mailboxes. The sign-in logs show nobody entered credentials on the fake page.'),
  );
  step(D(25, 15, 45), 'phishing close', () => change('phishing', grace, { status: 'closed' }));

  step(D(24, 9, 5), 'cache alert case', () =>
    open(
      'cache-alert',
      'OPS',
      { title: 'Tune the memory alert on the cache nodes', description: 'The cache memory alert fires most nights and nobody acts on it.', priority: 'P4', assigneeId: katherine.id, labels: ['alert-tuning'] },
      as(grace),
    ),
  );
  step(D(24, 11, 30), 'cache alert note', () =>
    note('cache-alert', katherine, 'Eviction keeps the cache near 80% memory by design. Raised the alert to 92% for 10 minutes so it only fires when eviction falls behind.'),
  );
  step(D(23, 16, 0), 'cache alert close', () => change('cache-alert', katherine, { status: 'closed' }));

  step(D(22, 11, 0), 'partner webhook case', () =>
    open(
      'partner-webhook',
      'SUP',
      {
        title: 'Partner received the refund webhook twice',
        description: 'A marketplace partner says every refund webhook from last Tuesday arrived twice.',
        priority: 'P3',
        assigneeId: katherine.id,
        labels: ['payments', 'webhooks'],
      },
      as(grace),
    ),
  );
  step(D(22, 12, 10), 'partner webhook note', () =>
    note('partner-webhook', katherine, "The partner's endpoint answered after our 10 second timeout, so we retried. Sent them the docs on deduplicating by event id."),
  );
  step(D(21, 10, 0), 'partner webhook close', () => change('partner-webhook', katherine, { status: 'closed' }));

  step(D(20, 15, 30), 'failover runbook case', () =>
    open('runbook', 'OPS', { title: 'Write the failover runbook for orders-db', priority: 'P3', assigneeId: alan.id, labels: ['database', 'runbook'] }, as(grace)),
  );
  step(D(20, 16, 0), 'failover runbook start', () => change('runbook', alan, { status: 'in_progress' }));
  step(D(17, 11, 20), 'failover runbook note', () =>
    note('runbook', alan, 'The runbook is in the wiki under Databases, orders-db. Katherine and I walked through it on a replica and it took 12 minutes.'),
  );
  step(D(17, 11, 25), 'failover runbook close', () => change('runbook', alan, { status: 'closed' }));

  step(D(18, 10, 0), 'support MFA case', () =>
    open('mfa', 'SEC', { title: 'Require MFA for the support admin console', priority: 'P3', assigneeId: grace.id, team: 'Security', labels: ['access'] }, as(grace)),
  );
  step(D(18, 10, 30), 'support MFA start', () => change('mfa', grace, { status: 'in_progress' }));
  step(D(16, 17, 0), 'support MFA note', () =>
    note('mfa', grace, 'Every support console role now requires a second factor. Three accounts without one are disabled until their owners enroll.'),
  );
  step(D(16, 17, 5), 'support MFA close', () => change('mfa', grace, { status: 'closed' }));

  step(D(15, 14, 30), 'password reset case', () =>
    open(
      'password-reset',
      'SUP',
      {
        title: 'Password reset link opens the wrong screen in the iOS app',
        description: 'Customers on iOS who tap the reset link land on the home screen instead of the reset form.',
        priority: 'P3',
        assigneeId: alan.id,
        labels: ['mobile'],
      },
      as(grace),
    ),
  );
  step(D(15, 15, 10), 'password reset start', () => change('password-reset', alan, { status: 'in_progress' }));
  step(D(14, 11, 45), 'password reset note', () =>
    note('password-reset', alan, "The app's universal links file lost the reset path when we moved domains. Fixed it, and new links open the reset form."),
  );
  step(D(14, 12, 0), 'password reset close', () => change('password-reset', alan, { status: 'closed' }));

  // ---------------------------------------------------------------- Operations

  step(D(12, 9, 40), 'TLS renewal case', () =>
    open(
      'tls',
      'OPS',
      {
        title: 'Renew the wildcard TLS certificate for the public load balancers',
        description: 'Certificate monitoring warns that the *.acme.example certificate expires in 14 days. Renew it and roll it out to every load balancer.',
        priority: 'P3',
        assigneeId: alan.id,
        team: 'Platform',
        labels: ['tls'],
      },
      as(alan),
    ),
  );
  step(D(12, 11, 5), 'TLS renewal note', () => note('tls', alan, "Renewed through Let's Encrypt and rolled out to all four load balancers. The certificate monitor now shows 89 days left."));
  step(D(12, 11, 6), 'TLS renewal close', () => change('tls', alan, { status: 'closed' }));

  if (fiveXx) {
    const fired = fiveXx.createdAt.getTime();
    step(fired + 9 * MIN, 'search 5xx case', () =>
      open(
        'search-5xx',
        'OPS',
        { source: { kind: 'alert', ref: String(fiveXx.id) }, assigneeId: grace.id, description: 'search-api started returning 5xx minutes after a deploy. Tracking the rollback and the root cause here.' },
        as(grace),
      ),
    );
    step(fired + 10 * MIN, 'search 5xx start', () => change('search-5xx', grace, { status: 'in_progress' }));
    step(fired + 14 * MIN, 'search 5xx note', () => note('search-5xx', grace, 'Rolled back search-api to the previous release. The 5xx rate is back under 0.5% and falling.'));
    if (fiveXx.resolvedAt) step(fiveXx.resolvedAt.getTime() + 5000, 'search 5xx resolved', () => onLinkedResolved(ctx, 'alert', String(fiveXx.id)));
  }

  if (cpu && infraId) {
    const fired = cpu.createdAt.getTime();
    step(fired + 30_000, 'search-3 CPU case', () => replayAlert('cpu', cpu));
    step(fired + 4 * MIN, 'search-3 CPU note', () =>
      note('cpu', alan, 'The nightly reindex pinned search-3 at its CPU limit. Moved the reindex to 02:00 UTC and raised the limit to 4 cores.'),
    );
    if (cpu.resolvedAt) step(cpu.resolvedAt.getTime() + 5000, 'search-3 CPU resolved', () => onLinkedResolved(ctx, 'alert', String(cpu.id)));
  }

  if (disk && infraId) {
    const fired = disk.createdAt.getTime();
    step(fired + 30_000, 'db-2 disk case', () => replayAlert('disk', disk));
    step(fired + 5 * MIN, 'db-2 disk note', () =>
      note('disk', alan, "db-2 filled up because WAL archiving fell behind. Expanding the data volume from 500 GB to 750 GB now, then I'll clear the old WAL segments."),
    );
    step(fired + 5 * MIN + 20_000, 'db-2 disk start', () => change('disk', alan, { status: 'in_progress' }));
  }

  if (past) {
    step(D(4, 14, 35), 'CI follow-up case', () =>
      open(
        'ci',
        'OPS',
        {
          source: { kind: 'incident', ref: past.id },
          title: 'Fail CI when a migration drops an index that production queries use',
          description:
            'Postmortem action from the slow search incident: a migration dropped the products search index and nothing caught it before production. Add a check to the pipeline that compares dropped indexes with the queries production runs.',
          priority: 'P4',
          assigneeId: alan.id,
          team: 'Platform',
          labels: ['ci', 'postmortem'],
        },
        as(grace),
      ),
    );
    step(D(4, 16, 20), 'CI follow-up ticket', async () => createCaseTicket(ctx, handle('ci').id, conn.jira, as(alan)));
    step(D(4, 16, 25), 'CI follow-up start', () => change('ci', alan, { status: 'in_progress' }));
    step(D(2, 11, 40), 'CI follow-up Jira comment', async () => fakes.jira.comment((await ticketOf('ci')).externalKey, 'Added a migration lint step to the pipeline. It flags DROP INDEX on tables with more than a million rows.'));
    step(D(2, 11, 45), 'CI follow-up sync', () => refresh('ci'));
    step(D(2, 15, 30), 'CI follow-up note', () => note('ci', alan, "Thanks Dana. I ran it against last month's migrations and it would have caught the search index drop."));
    step(D(1, 10, 5), 'CI follow-up review', async () => fakes.jira.move((await ticketOf('ci')).externalKey, 'In Review'));
    step(D(1, 10, 6), 'CI follow-up sync again', () => refresh('ci'));
  }

  step(D(2, 3, 12), 'backup verification case', () =>
    open(
      'backup',
      'OPS',
      {
        title: 'Nightly backup verification failed for orders-db',
        description: 'pg_verifybackup reported a checksum mismatch in base/16384/2619 for the 02:00 backup of orders-db.',
        priority: 'P2',
        labels: ['backup', 'database'],
      },
      viaApi('backup-verify'),
    ),
  );
  step(D(2, 3, 31), 'backup verification note', () =>
    note('backup', alan, 'The 02:00 backup started while the volume snapshot was still syncing. Re-ran the backup at 03:20 and verification passed.'),
  );
  step(D(2, 4, 5), 'backup verification close', () => change('backup', alan, { status: 'closed' }));

  step(D(8, 10, 0), 'restore drill case', () =>
    open(
      'drill',
      'OPS',
      {
        title: 'Quarterly restore drill for the orders database',
        description: 'Restore last night\'s snapshot into a scratch cluster, check row counts against production and time the whole restore. Target: under one hour.',
        priority: 'P4',
        labels: ['dr', 'database'],
      },
      as(ada),
    ),
  );
  step(D(8, 13, 0), 'restore drill start', () => change('drill', alan, { status: 'in_progress' }));
  step(D(7, 15, 20), 'restore drill notes', () =>
    attach(
      'drill',
      alan,
      'restore-drill-notes.md',
      'text/markdown',
      '# Restore drill: orders-db\n\n- Snapshot: 02:00 UTC nightly\n- Target: scratch cluster restore-drill-1\n- Restore time: 41 minutes (target: 60)\n- Row counts match production for orders, payments and refunds\n- Follow-up: script the WAL replay step, it was done by hand\n',
    ),
  );
  step(D(7, 15, 22), 'restore drill note', () => note('drill', alan, 'Restored the 02:00 snapshot into a scratch cluster in 41 minutes, inside the one hour target. Notes attached.'));
  step(D(6, 9, 30), 'restore drill close', () => change('drill', alan, { status: 'closed' }));

  step(D(9, 11, 0), 'Postgres upgrade case', () =>
    open(
      'pg17',
      'OPS',
      {
        title: 'Upgrade the orders database from PostgreSQL 15 to 17',
        description: 'Version 15 is fine for now, but 17 brings faster vacuum and incremental backups. Rehearse on staging first and plan the maintenance window.',
        priority: 'P4',
        labels: ['database'],
        dueAt: new Date(start + 10 * DAY),
      },
      as(grace),
    ),
  );
  step(D(9, 15, 0), 'Postgres upgrade start', () => change('pg17', alan, { status: 'in_progress' }));
  step(D(3, 10, 0), 'Postgres upgrade note', () =>
    note('pg17', alan, 'Rehearsed on staging with pg_upgrade --link: 6 minutes of downtime. Scheduling production for the next maintenance window.'),
  );

  step(D(5, 9, 30), 'Kafka lag case', () =>
    open(
      'kafka',
      'OPS',
      {
        title: 'Consumer lag alerts for payments-events are too noisy',
        description: 'The consumer lag monitor fired 9 times this week and every page resolved on its own within minutes.',
        priority: 'P4',
      },
      as(katherine),
    ),
  );
  step(D(5, 11, 0), 'Kafka lag note', () => note('kafka', grace, 'The lag spikes line up with consumer restarts during deploys. Could we alert on sustained lag instead?'));
  step(D(4, 16, 45), 'Kafka lag fix', () => note('kafka', katherine, 'Changed the monitor to alert on 5 minutes of sustained lag. No false alarms through two deploys.'));
  step(D(4, 16, 46), 'Kafka lag close', () => change('kafka', katherine, { status: 'closed' }));

  step(D(3, 13, 40), 'idempotency case', async () => {
    const links = handles.has('double-charge') ? [{ kind: 'case' as const, ref: handle('double-charge').key }] : [];
    await open(
      'idempotency',
      'OPS',
      {
        title: 'Add idempotency keys to the Stripe charge retries',
        description: 'Charge retries after a Stripe timeout send a new request, so a slow first attempt can still succeed and the customer is charged twice. Reuse the idempotency key of the first attempt.',
        priority: 'P2',
        team: 'Payments',
        assigneeId: katherine.id,
        labels: ['payments', 'stripe'],
        links,
      },
      as(katherine),
    );
  });
  step(D(3, 14, 0), 'idempotency start', () => change('idempotency', katherine, { status: 'in_progress' }));
  step(D(2, 9, 15), 'idempotency note', () =>
    note('idempotency', katherine, 'Retries now reuse the idempotency key of the first attempt. Waiting on a review from the payments team before rolling it out.'),
  );

  step(D(10, 10, 0), 'status page component case', () =>
    open('statuspage', 'OPS', { title: 'Show the search API as its own status page component', priority: 'P4', assigneeId: grace.id }, as(grace)),
  );
  step(D(10, 16, 0), 'status page component note', () => note('statuspage', grace, 'Added Search API as a component and linked it to the search monitors.'));
  step(D(10, 16, 1), 'status page component close', () => change('statuspage', grace, { status: 'closed' }));

  step(D(9, 10, 0), 'OPS-1188 filed in Jira', async () =>
    fakes.jira.file('OPS-1188', '3DS checkout synthetic fails intermittently from eu-west', 'The 3-D Secure checkout synthetic test fails a few times a day from eu-west only.', 'In Progress', ['synthetics']),
  );
  step(D(8, 16, 0), 'OPS-1188 first comment', async () => fakes.jira.comment('OPS-1188', "Failed 3 of the last 200 runs. Every failure times out on the bank's challenge page."));
  step(D(6, 9, 0), 'flaky synthetic case', () =>
    open(
      'synthetic',
      'OPS',
      {
        title: 'Flaky 3-D Secure checkout synthetic test',
        description: 'The 3DS checkout journey fails from eu-west a few times a day and pages the payments on-call for nothing.',
        priority: 'P4',
        labels: ['synthetics'],
        assigneeId: katherine.id,
      },
      as(katherine),
    ),
  );
  step(D(6, 9, 5), 'flaky synthetic link OPS-1188', async () => createCaseTicket(ctx, handle('synthetic').id, conn.jira, as(katherine), 'OPS-1188'));
  step(D(6, 9, 6), 'flaky synthetic start', () => change('synthetic', katherine, { status: 'in_progress' }));
  step(D(5, 14, 10), 'OPS-1188 second comment', async () =>
    fakes.jira.comment('OPS-1188', "The bank's test ACS is slow from eu-west. Raising the challenge timeout to 20 seconds should fix it."),
  );
  step(D(5, 14, 12), 'flaky synthetic sync', () => refresh('synthetic'));
  step(D(5, 15, 0), 'flaky synthetic note', () => note('synthetic', katherine, 'Raised the timeout to 20 seconds. Watching the next 500 runs before closing this.'));

  // ---------------------------------------------------------------- Security

  step(D(11, 8, 12), 'impossible travel case', () =>
    open(
      'travel',
      'SEC',
      {
        source: { kind: 'signal', ref: 'sig-7f3a', title: 'Impossible travel: Grace Hopper signed in from Lisbon and Chicago 20 minutes apart', url: '/security' },
        priority: 'P2',
      },
      as(ada),
    ),
  );
  step(D(11, 8, 30), 'impossible travel start', async () => {
    await change('travel', grace, { status: 'in_progress' });
    await note('travel', grace, 'That was me: the conference network in Lisbon exits through a VPN in Chicago. Checking the session details to be sure.');
  });
  step(D(11, 9, 5), 'impossible travel note', () =>
    note('travel', grace, "Both sessions come from my laptop's device certificate. Closing as a false positive and adding the conference VPN range to the allow list."),
  );
  step(D(11, 9, 10), 'impossible travel close', () => change('travel', grace, { status: 'closed' }));

  step(D(9, 13, 0), 'lodash finding case', () =>
    open(
      'lodash',
      'SEC',
      {
        source: { kind: 'finding', ref: 'FND-1042', title: 'Prototype pollution in lodash 4.17.20 (CVE-2021-23337) in checkout-api', url: '/app-security' },
        priority: 'P3',
      },
      viaApi('App security'),
    ),
  );
  step(D(9, 13, 40), 'lodash finding triage', async () => {
    await change('lodash', grace, { assigneeId: katherine.id, status: 'in_progress' });
    await note('lodash', grace, 'checkout-api pulls lodash in through an old version of the shipping SDK. Katherine, can you bump the SDK?');
  });
  step(D(8, 11, 0), 'lodash finding fix', () => note('lodash', katherine, 'Upgraded the shipping SDK to 3.2, which uses lodash 4.17.21. The finding is gone from the latest scan.'));
  step(D(8, 11, 5), 'lodash finding close', () => change('lodash', katherine, { status: 'closed' }));

  step(D(2, 10, 0), 'access review case', () =>
    open(
      'access',
      'SEC',
      {
        title: 'Quarterly access review for production database roles',
        description: 'List every role with access to the production databases, confirm each one with its owner and remove what nobody needs.',
        priority: 'P4',
        assigneeId: grace.id,
        labels: ['compliance'],
        dueAt: new Date(start + 4 * DAY),
      },
      as(grace),
    ),
  );
  step(D(2, 10, 5), 'access review start', () => change('access', grace, { status: 'in_progress' }));
  step(D(2, 10, 20), 'access review export', () =>
    attach(
      'access',
      grace,
      'production-db-roles.csv',
      'text/csv',
      'role,members,access,decision\norders_app,orders-api,read/write,keep\norders_readonly,"analytics, finance",read,keep\nreporting_legacy,old-reporting,read,remove\ncontractor_jlee,jlee,read/write,remove\ncontractor_mpatel,mpatel,read/write,remove\n',
    ),
  );
  step(D(1, 16, 0), 'access review note', () =>
    note('access', grace, 'Removed write access for two former contractors and the legacy reporting role. Waiting on sign-off from the data team.'),
  );

  step(D(1, 21, 4), 'leaked key case', () =>
    open(
      'leaked-key',
      'SEC',
      { source: { kind: 'signal', ref: 'sig-9c21', title: 'Stripe live secret key found in a public GitHub gist', url: '/security' }, priority: 'P1' },
      as(ada),
    ),
  );
  step(D(1, 21, 9), 'leaked key start', async () => {
    await change('leaked-key', grace, { status: 'in_progress' });
    await note('leaked-key', grace, "Rolling the key now. The gist belongs to a contractor's personal account.");
  });
  step(D(1, 21, 14), 'leaked key contained', async () => {
    await change('leaked-key', grace, { status: 'contained' });
    await note('leaked-key', grace, 'Rolled the key in Stripe and deployed the new one. The old key is revoked and Stripe shows no calls with it from unknown addresses.');
  });
  step(D(1, 23, 4), 'leaked key close', async () => {
    await note('leaked-key', grace, 'GitHub removed the gist. Added secret scanning to the contractor onboarding checklist.');
    await change('leaked-key', grace, { status: 'closed' });
  });

  step(ago(3, 10), 'credential stuffing case', () =>
    open(
      'stuffing',
      'SEC',
      {
        title: 'Credential stuffing against /login from 1,200 addresses',
        description: 'The WAF blocked 48,000 login attempts in 20 minutes, spread over 1,200 residential proxy addresses. About 0.3% of attempts used valid passwords.',
        priority: 'P2',
        labels: ['waf'],
      },
      viaApi('waf-alerts'),
    ),
  );

  step(ago(26), 'public bucket case', () =>
    open(
      'bucket',
      'SEC',
      { source: { kind: 'finding', ref: 'FND-1077', title: 'S3 bucket acme-exports allows public listing', url: '/app-security' }, priority: 'P2' },
      viaApi('App security'),
    ),
  );
  step(ago(25, 45), 'public bucket contained', async () => {
    await change('bucket', grace, { status: 'contained' });
    await note('bucket', grace, 'Blocked public access on the bucket. Checking the access logs for listings from outside our accounts.');
  });

  // ---------------------------------------------------------------- Support escalations

  step(D(3, 10, 20), 'double charge case', () =>
    open(
      'double-charge',
      'SUP',
      {
        title: 'Customer charged twice for order 88123',
        description: 'The customer sees two charges of $84.20 for one order. Escalated by the service desk.',
        priority: 'P2',
        labels: ['payments'],
      },
      as(grace),
    ),
  );
  step(D(3, 10, 22), 'double charge ServiceNow record', async () => createCaseTicket(ctx, handle('double-charge').id, conn.servicenow, as(grace)));
  step(D(3, 10, 35), 'double charge start', () => change('double-charge', katherine, { status: 'in_progress' }));
  step(D(3, 11, 10), 'double charge desk comment', async () =>
    fakes.servicenow.desk((await ticketOf('double-charge')).externalId, { comment: 'Customer sent the bank statement showing both charges of $84.20.' }),
  );
  step(D(3, 11, 12), 'double charge sync', () => refresh('double-charge'));
  step(D(3, 13, 50), 'double charge note', () =>
    note(
      'double-charge',
      katherine,
      `Both charges came from a retry after a Stripe timeout. Refunded the second charge; the fix is tracked in ${handles.get('idempotency')?.key ?? 'Operations'}.`,
    ),
  );
  step(D(3, 13, 52), 'double charge waiting', () => change('double-charge', katherine, { status: 'waiting' }));
  step(D(2, 9, 45), 'double charge desk resolves', async () =>
    fakes.servicenow.desk((await ticketOf('double-charge')).externalId, { comment: 'Customer confirmed the refund arrived. Resolving.', state: '6' }),
  );
  step(D(2, 9, 47), 'double charge sync again', () => refresh('double-charge'));

  step(D(7, 9, 0), 'delayed emails case', () =>
    open(
      'emails',
      'SUP',
      {
        title: 'Order confirmation emails delayed for Outlook addresses',
        description: 'Customers with Outlook and Hotmail addresses get order confirmations up to two hours late.',
        priority: 'P3',
        assigneeId: alan.id,
      },
      as(grace),
    ),
  );
  step(D(7, 10, 30), 'delayed emails note', () =>
    note('emails', alan, 'Microsoft throttled our sending address after a volume spike. Spread the queue over more sending addresses and the backlog cleared.'),
  );
  step(D(7, 11, 0), 'delayed emails close', () => change('emails', alan, { status: 'closed' }));

  step(D(1, 14, 20), 'gift card case', () =>
    open(
      'gift-card',
      'SUP',
      {
        title: 'Gift card balance shows zero after a partial refund',
        description: 'A customer paid with a gift card and a credit card, then got a partial refund. The gift card now shows a zero balance.',
        priority: 'P3',
        assigneeId: ada.id,
      },
      as(grace),
    ),
  );
  step(D(1, 14, 22), 'gift card ServiceNow record', async () => createCaseTicket(ctx, handle('gift-card').id, conn.servicenow, as(grace)));
  step(D(1, 15, 0), 'gift card start', () => change('gift-card', ada, { status: 'in_progress' }));
  step(D(1, 15, 30), 'gift card note', () =>
    note('gift-card', ada, 'The partial refund went back to the credit card instead of the gift card. Asked the customer for the gift card number so we can restore the balance.'),
  );
  step(D(1, 15, 31), 'gift card waiting', () => change('gift-card', ada, { status: 'waiting' }));
  step(D(1, 17, 5), 'gift card desk comment', async () =>
    fakes.servicenow.desk((await ticketOf('gift-card')).externalId, { comment: 'Customer will reply with the card details tomorrow morning.' }),
  );
  step(D(1, 17, 6), 'gift card sync', () => refresh('gift-card'));

  const csvAt = start - 4 * DAY - 2 * HOUR;
  step(csvAt, 'CSV export case', () =>
    open(
      'csv-export',
      'SUP',
      {
        title: 'CSV export of orders times out for large accounts',
        description: 'Accounts with more than 100,000 orders get a gateway timeout when they export orders to CSV.',
        priority: 'P3',
        assigneeId: ada.id,
      },
      as(grace),
    ),
  );
  step(csvAt + 2 * MIN, 'CSV export ServiceNow record', async () => createCaseTicket(ctx, handle('csv-export').id, conn.servicenow, as(grace)));
  step(csvAt + 40 * MIN, 'CSV export start', () => change('csv-export', ada, { status: 'in_progress' }));
  step(start - 2 * DAY - 5 * HOUR, 'CSV export note', () =>
    note('csv-export', ada, 'Exports over 100k rows hit the 30 second gateway timeout. Moving exports to a background job that emails a download link.'),
  );

  step(D(6, 11, 0), 'search dashes case', () =>
    open(
      'dashes',
      'SUP',
      { title: 'Search returns nothing for product names with dashes', description: 'Searching for "t-shirt" returns no results, while "tshirt" works.', priority: 'P3', assigneeId: alan.id },
      as(grace),
    ),
  );
  step(D(6, 13, 20), 'search dashes note', () =>
    note('dashes', alan, "The indexer split names on dashes but the query parser didn't. Fixed the analyzer and reindexed the products."),
  );
  step(D(6, 13, 30), 'search dashes close', () => change('dashes', alan, { status: 'closed' }));

  step(ago(5), 'Brazil timeouts case', () =>
    open(
      'brazil',
      'SUP',
      {
        title: 'Checkout times out for customers in Brazil',
        description: 'Four customers in Brazil reported checkout spinning until it times out. Card and Pix payments are both affected.',
        priority: 'P2',
        labels: ['checkout', 'latam'],
      },
      viaApi('Support desk'),
    ),
  );

  // ---------------------------------------------------------------- the live incident

  if (live) {
    const current = async (): Promise<IncidentRow> => (await ctx.db.select().from(incidents).where(eq(incidents.id, live.id)))[0] ?? live;
    const opsvorn = { userId: null, name: 'Opsvorn' };
    step(T(7) + 5000, 'bridge for the live incident', async () => addIncidentIntegration(ctx, await current(), { kind: 'bridge', connectionId: conn.bridge }, opsvorn));
    step(T(7) + 15_000, 'Slack channel for the live incident', async () => addIncidentIntegration(ctx, await current(), { kind: 'slack', connectionId: conn.slack }, opsvorn));
    step(T(7) + 20_000, 'Teams card for the live incident', async () => addIncidentIntegration(ctx, await current(), { kind: 'teams', connectionId: conn.teams }, opsvorn));
    step(T(9), 'Slack message from Katherine', async () =>
      fakes.slack.say('UKATHERINE', 'Stripe is declining about 30% of EU card payments with `processing_error`. US cards look fine so far.'),
    );
    step(T(12), 'Jira ticket for the live incident', async () =>
      addIncidentIntegration(ctx, await current(), { kind: 'ticket', connectionId: conn.jira }, { userId: katherine.id, name: katherine.name }),
    );
    step(T(16), 'Slack message from Grace', async () =>
      fakes.slack.say('UGRACE', "Stripe's status page now shows elevated API latency in eu-west. I opened a support ticket with them."),
    );
    step(T(19), 'Slack message from Alan', async () => fakes.slack.say('UALAN', 'Checkout retries are hiding part of it. The error budget for payments is burning at 4x.'));
    step(T(20), 'idempotency linked to the live incident', async () => addLink(ctx, await row('idempotency'), { kind: 'incident', ref: live.id }, as(katherine)));
    step(T(21), 'idempotency note during the incident', () =>
      note('idempotency', katherine, "Same failure mode as today's incident: retries during Stripe latency can charge twice. Pushing to get the review done today."),
    );
    step(T(22), 'Stripe latency paging case', () =>
      open(
        'stripe-paging',
        'OPS',
        {
          source: { kind: 'incident', ref: live.id },
          title: 'Page on Stripe API latency before card payments fail',
          description: 'We found out about the Stripe slowdown from failed payments. Add a monitor on Stripe API latency from each region that pages before checkout errors climb.',
          priority: 'P3',
          assigneeId: katherine.id,
          team: 'Payments',
        },
        as(grace),
      ),
    );
    step(T(23), 'refund requests case', () =>
      open(
        'refunds',
        'SUP',
        {
          title: 'Customers asking for refunds after failed card payments',
          description: 'Support has 14 tickets from customers who were charged although checkout showed an error.',
          priority: 'P2',
          labels: ['payments'],
          links: [{ kind: 'incident', ref: live.id }],
        },
        as(grace),
      ),
    );
  }

  // ---------------------------------------------------------------- run it in order

  const tried = new Set<string>();
  /** Lets the SLA sweep announce every breach that happened before `t`, at the time it happened. */
  async function sweep(t: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const projects = new Map((await listProjects(ctx.db, true)).map((p) => [p.row.id, p]));
      const open = await ctx.db.select().from(cases).where(isNull(cases.closedAt));
      let next: { due: number; tag: string } | null = null;
      for (const c of open) {
        const p = projects.get(c.projectId);
        if (!p || p.row.archived) continue;
        const sla = caseSla(c, p.slas, t);
        for (const k of ['response', 'resolution'] as const) {
          const clock = sla[k];
          if (clock.state !== 'breached' || !clock.dueAt || c.breaches.includes(k)) continue;
          const due = new Date(clock.dueAt).getTime();
          const tag = `${c.id}:${k}`;
          if (due > t || tried.has(tag)) continue;
          if (!next || due < next.due) next = { due, tag };
        }
      }
      if (!next) return;
      tried.add(next.tag);
      const when = next.due + 1000;
      await at(when, () => checkSlaBreaches(ctx, new Date(when)));
    }
  }

  steps.sort((a, b) => a.t - b.t);
  for (const s of steps) {
    try {
      await sweep(s.t);
      await at(s.t, s.run);
    } catch (err) {
      kit.log(`Cases demo: ${s.label} failed: ${errorMessage(err)}`);
    }
  }
  try {
    await sweep(LATEST);
  } catch (err) {
    kit.log(`Cases demo: the SLA sweep failed: ${errorMessage(err)}`);
  }

  // Projects notify the ops channel from now on; the replayed history doesn't page anyone again.
  await at(SETUP + 2 * DAY, async () => {
    for (const key of Object.keys(projectIds) as ProjectKey[]) await api('PATCH', `/case-projects/${projectIds[key]}`, { notifyChannelIds: [kit.story.opsChannelId] });
  });

  // Rule counters record real time when they fire; show when they fired in the story instead.
  const fired = await ctx.db.execute<{ rule_id: string; last: string | Date }>(
    sql`select ${caseActivity.meta}->>'ruleId' as rule_id, max(${caseActivity.createdAt}) as last from ${caseActivity}
        where ${caseActivity.type} = 'rule' and ${caseActivity.meta}->>'trigger' is not null and ${caseActivity.meta}->>'error' is null group by 1`,
  );
  const lastFired = new Map(fired.rows.map((r) => [r.rule_id, new Date(r.last).toISOString()]));
  for (const p of await ctx.db.select({ id: caseProjects.id, rules: caseProjects.rules }).from(caseProjects)) {
    const rules = (p.rules ?? []) as CaseRule[];
    if (!rules.some((r) => lastFired.has(r.id))) continue;
    await ctx.db
      .update(caseProjects)
      .set({ rules: rules.map((r) => (lastFired.has(r.id) ? { ...r, lastFiredAt: lastFired.get(r.id)! } : r)) })
      .where(eq(caseProjects.id, p.id));
  }

  const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(cases);
  return count?.n ?? 0;
}

export const seed: DemoSeed = async (kit) => {
  const cast = await loadCast(kit);
  const fakes = standIns(Object.values(cast));
  await fakes.listen();
  try {
    const n = await replay(kit, cast, fakes);
    return {
      lines: [
        `Cases:        ${n} cases in Operations, Security and Support escalations (${kit.baseUrl}/cases)`,
        `              Jira, ServiceNow, Slack and Teams stand-ins for the case connections: ${fakes.url}`,
      ],
      stop: () => fakes.close(),
    };
  } catch (err) {
    await fakes.close();
    throw err;
  }
};
