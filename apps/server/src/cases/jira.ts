// Jira REST client plus Atlassian Document Format helpers. Jira Cloud speaks REST v3, where rich text
// is ADF; Data Center (personal access tokens) only has v2, where rich text is a wiki markup string.
import type { OpenConnection } from './connections';
import { basicAuth, callJson, trimUrl } from './http';

/** Prefix of comments Opsvorn writes, so they are recognized when Jira sends them back. */
export const BRAND_MARK = '[Opsvorn]';
/** Comments this product wrote, including before it was renamed: never copied back as someone else's. */
export const isBrandComment = (body: string) => /^\[Opsvorn\]/.test(body);

function auth(conn: OpenConnection): Record<string, string> {
  const token = conn.secrets.apiToken ?? '';
  return { authorization: conn.config.authType === 'bearer' || !conn.config.email ? `Bearer ${token}` : basicAuth(String(conn.config.email), token) };
}

const isCloud = (conn: OpenConnection) => conn.config.authType !== 'bearer';

/** URL of a REST resource, `path` relative to /rest/api/<version>. */
const api = (conn: OpenConnection, path: string) => `${trimUrl(conn.config.baseUrl)}/rest/api/${isCloud(conn) ? 3 : 2}${path}`;

const richText = (conn: OpenConnection, text: string): unknown => (isCloud(conn) ? adfDoc(text) : text);

export const jiraBrowseUrl = (conn: OpenConnection, key: string) => `${trimUrl(conn.config.baseUrl)}/browse/${encodeURIComponent(key)}`;

// ------------------------------------------------------------------ ADF

type AdfNode = { type: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown>; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> };

function inline(line: string): AdfNode[] {
  const out: AdfNode[] = [];
  let last = 0;
  for (const m of line.matchAll(/https?:\/\/[^\s<>()]+/g)) {
    if (m.index! > last) out.push({ type: 'text', text: line.slice(last, m.index) });
    out.push({ type: 'text', text: m[0], marks: [{ type: 'link', attrs: { href: m[0] } }] });
    last = m.index! + m[0].length;
  }
  if (last < line.length) out.push({ type: 'text', text: line.slice(last) });
  return out;
}

/** Plain text (or light Markdown) as an ADF document: paragraphs, line breaks and clickable links. */
export function adfDoc(text: string): AdfNode {
  const paragraphs = text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    type: 'doc',
    version: 1,
    content: (paragraphs.length ? paragraphs : ['']).map((p) => {
      const content: AdfNode[] = [];
      p.split('\n').forEach((line, i) => {
        if (i) content.push({ type: 'hardBreak' });
        content.push(...inline(line));
      });
      return { type: 'paragraph', content: content.filter((n) => n.type !== 'text' || n.text) };
    }),
  } as AdfNode;
}

const BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock', 'listItem', 'panel', 'rule', 'tableRow']);

/** Flattens ADF (or a plain string from Jira Data Center) to text. */
export function adfText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as AdfNode;
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  if (n.type === 'mention') return String(n.attrs?.text ?? '@someone');
  if (n.type === 'emoji') return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
  if (n.type === 'inlineCard') return String(n.attrs?.url ?? '');
  const inner = (n.content ?? []).map(adfText).join('');
  if (n.type === 'listItem') return `- ${inner.trim()}\n`;
  return BLOCKS.has(n.type) ? `${inner.trim()}\n\n` : inner;
}

export const cleanText = (s: string) => s.replace(/\n{3,}/g, '\n\n').trim();

// ------------------------------------------------------------------ calls

export interface JiraIdentity {
  accountId: string | null;
  displayName: string;
  [k: string]: unknown;
}

export async function jiraTest(conn: OpenConnection): Promise<JiraIdentity> {
  const me = await callJson<{ accountId?: string; name?: string; key?: string; displayName?: string; emailAddress?: string }>(api(conn, '/myself'), {
    headers: auth(conn),
  });
  return { accountId: me.accountId ?? me.key ?? me.name ?? null, displayName: me.displayName ?? me.emailAddress ?? 'Jira user' };
}

export interface JiraIssueInput {
  projectKey: string;
  issueType: string;
  summary: string;
  description: string;
  labels?: string[];
  priority?: string;
  extraFields?: Record<string, unknown>;
}

export async function jiraCreateIssue(conn: OpenConnection, input: JiraIssueInput): Promise<{ id: string; key: string; url: string }> {
  const fields: Record<string, unknown> = {
    project: { key: input.projectKey },
    issuetype: { name: input.issueType || 'Task' },
    summary: input.summary.replace(/\s+/g, ' ').slice(0, 250),
    description: richText(conn, input.description),
    ...(input.labels?.length ? { labels: input.labels.map((l) => l.replace(/\s+/g, '-')) } : {}),
    ...(input.priority ? { priority: { name: input.priority } } : {}),
    ...(input.extraFields ?? {}),
  };
  const res = await callJson<{ id: string; key: string }>(api(conn, '/issue'), { method: 'POST', headers: auth(conn), body: { fields } });
  return { id: String(res.id), key: res.key, url: jiraBrowseUrl(conn, res.key) };
}

export async function jiraComment(conn: OpenConnection, key: string, text: string): Promise<string | null> {
  const res = await callJson<{ id?: string }>(api(conn, `/issue/${encodeURIComponent(key)}/comment`), {
    method: 'POST',
    headers: auth(conn),
    body: { body: richText(conn, text) },
  });
  return res?.id ? String(res.id) : null;
}

export async function jiraUpdateFields(conn: OpenConnection, key: string, fields: Record<string, unknown>): Promise<void> {
  await callJson(api(conn, `/issue/${encodeURIComponent(key)}`), { method: 'PUT', headers: auth(conn), body: { fields } });
}

/**
 * Moves an issue to the status with this name (or through the transition with this name). Returns
 * false when the workflow has no such transition from the current status.
 */
export async function jiraTransition(conn: OpenConnection, key: string, target: string): Promise<boolean> {
  const url = api(conn, `/issue/${encodeURIComponent(key)}/transitions`);
  const res = await callJson<{ transitions?: Array<{ id: string; name: string; to?: { name?: string } }> }>(url, { headers: auth(conn) });
  const want = target.trim().toLowerCase();
  const list = res?.transitions ?? [];
  const hit = list.find((t) => t.to?.name?.toLowerCase() === want) ?? list.find((t) => t.name.toLowerCase() === want);
  if (!hit) return false;
  await callJson(url, { method: 'POST', headers: auth(conn), body: { transition: { id: hit.id } } });
  return true;
}

export interface JiraIssueState {
  id: string;
  key: string;
  status: string | null;
  category: string | null;
}

export async function jiraIssue(conn: OpenConnection, key: string): Promise<JiraIssueState> {
  const res = await callJson<{ id: string; key: string; fields?: { status?: { name?: string; statusCategory?: { key?: string } } } }>(
    api(conn, `/issue/${encodeURIComponent(key)}`),
    { headers: auth(conn), query: { fields: 'status' } },
  );
  return { id: String(res.id), key: res.key, status: res.fields?.status?.name ?? null, category: res.fields?.status?.statusCategory?.key ?? null };
}

export interface JiraCommentOut {
  id: string;
  body: string;
  authorId: string | null;
  authorName: string;
  created: string | null;
}

export async function jiraComments(conn: OpenConnection, key: string): Promise<JiraCommentOut[]> {
  const res = await callJson<{ comments?: Array<{ id: string; body: unknown; created?: string; author?: { accountId?: string; name?: string; displayName?: string } }> }>(
    api(conn, `/issue/${encodeURIComponent(key)}/comment`),
    { headers: auth(conn), query: { orderBy: '-created', maxResults: 50 } },
  );
  return (res?.comments ?? []).map((c) => ({
    id: String(c.id),
    body: cleanText(adfText(c.body)),
    authorId: c.author?.accountId ?? c.author?.name ?? null,
    authorName: c.author?.displayName ?? 'Jira user',
    created: c.created ?? null,
  }));
}

// ------------------------------------------------------------------ webhooks

export interface JiraHookEvent {
  event: 'issue_updated' | 'comment_created' | 'issue_deleted' | 'other';
  issueId: string | null;
  issueKey: string | null;
  status: string | null;
  statusCategory: string | null;
  statusChanged: boolean;
  comment: JiraCommentOut | null;
}

/** Normalizes a Jira webhook payload (issue and comment events). */
export function parseJiraHook(payload: any): JiraHookEvent {
  const name = String(payload?.webhookEvent ?? '');
  const issue = payload?.issue ?? {};
  const status = issue?.fields?.status;
  const items: any[] = Array.isArray(payload?.changelog?.items) ? payload.changelog.items : [];
  const statusItem = items.find((i) => i?.field === 'status' || i?.fieldId === 'status');
  const c = payload?.comment;
  return {
    event:
      name === 'jira:issue_updated'
        ? 'issue_updated'
        : name === 'comment_created'
          ? 'comment_created'
          : name === 'jira:issue_deleted'
            ? 'issue_deleted'
            : 'other',
    issueId: issue?.id ? String(issue.id) : null,
    issueKey: issue?.key ? String(issue.key) : null,
    // The changelog item's own "toString" field (not Object.prototype.toString) is the new status.
    status: (typeof statusItem?.toString === 'string' ? statusItem.toString : null) ?? status?.name ?? null,
    statusCategory: status?.statusCategory?.key ?? null,
    statusChanged: Boolean(statusItem),
    comment: c?.id
      ? {
          id: String(c.id),
          body: cleanText(adfText(c.body)),
          authorId: c.author?.accountId ?? c.author?.name ?? null,
          authorName: c.author?.displayName ?? 'Jira user',
          created: c.created ?? null,
        }
      : null,
  };
}
