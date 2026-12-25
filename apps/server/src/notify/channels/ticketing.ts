import type { OutMessage } from '../messages';
import { execute } from './http';
import type { ChannelDef, Config, ProviderResponse, RequestSpec } from './types';
import { actionOf, apiBase, basic, bearer, dedupOrTitle, enc, htmlBody, jsonPost, list, markdown, opt, req, s, sevMap, sha1, trimSlash } from './util';

// Ticketing channels keep one ticket per alert (or monitor): a trigger opens it (or reopens a
// closed one), later triggers, acknowledgements and reminders comment on it, and a resolve
// comments and closes it. Each ticket carries a marker derived from the dedup key so it can be
// found again by search, even after a restart; a small cache saves the search on hot paths.

export interface Ticket {
  id: string;
  open: boolean;
}

interface CloseLookup {
  spec: RequestSpec;
  read(json: unknown): Record<string, string>;
}

interface TicketTool {
  find(c: Config, marker: string): RequestSpec;
  found(json: unknown): Ticket | null;
  create(c: Config, msg: OutMessage, marker: string): RequestSpec;
  created(json: unknown): string | null;
  comment(c: Config, id: string, text: string, msg: OutMessage): RequestSpec;
  close(c: Config, id: string, text: string, vars: Record<string, string>): RequestSpec;
  reopen?(c: Config, id: string): RequestSpec;
  /** The close request carries the comment itself. */
  closeComments?: boolean;
  /** A lookup needed before closing (Linear's completed workflow state). */
  closeLookup?(c: Config): CloseLookup | null;
  check?(res: ProviderResponse): string | null;
}

export const ticketMarker = (msg: OutMessage): string => `opsvorn-${sha1(dedupOrTitle(msg)).slice(0, 12)}`;
const ID = '<ticket id>';
const pathId = (id: string) => (id === ID ? id : enc(id));

const ticketCache = new Map<string, Ticket>();
export function clearTicketCache(): void {
  ticketCache.clear();
}
function remember(key: string, ticket: Ticket) {
  ticketCache.delete(key);
  ticketCache.set(key, ticket);
  if (ticketCache.size > 500) ticketCache.delete(ticketCache.keys().next().value!);
}

function headline(msg: OutMessage): string {
  const action = actionOf(msg);
  if (action === 'ack') return 'Acknowledged in Opsvorn.';
  if (action === 'resolve') return 'Resolved in Opsvorn.';
  if (msg.state === 'reminder') return 'Still firing.';
  if (msg.state === 'test') return 'Test notification from Opsvorn.';
  return 'Triggered again.';
}
const commentText = (msg: OutMessage) => `${headline(msg)}\n\n${markdown(msg, { title: false })}`;
const commentHtml = (msg: OutMessage) => `<p><b>${headline(msg)}</b></p>${htmlBody(msg)}`;
const footer = (marker: string) => `\n\n---\n_Opened by Opsvorn · reference ${marker}_`;
const ticketBody = (msg: OutMessage, marker: string) => `${markdown(msg, { title: false })}${footer(marker)}`;
const ticketHtml = (msg: OutMessage, marker: string) => `${htmlBody(msg)}<p><i>Opened by Opsvorn · reference ${marker}</i></p>`;
const labelled = (spec: RequestSpec, label: string): RequestSpec => ({ ...spec, label });
const get = (url: string, headers: Record<string, string>): RequestSpec => ({ method: 'GET', url, headers });

/** The requests a message leads to, assuming no ticket exists for a trigger and one does otherwise. */
function ticketSteps(tool: TicketTool, config: Config, msg: OutMessage): RequestSpec[] {
  const marker = ticketMarker(msg);
  const steps = [labelled(tool.find(config, marker), 'Find the alert’s ticket')];
  const action = actionOf(msg);
  if (action === 'trigger') return [...steps, labelled(tool.create(config, msg, marker), 'Open a ticket (none found)')];
  if (!(action === 'resolve' && tool.closeComments)) steps.push(labelled(tool.comment(config, ID, commentText(msg), msg), 'Comment on it'));
  if (action === 'resolve') {
    const lookup = tool.closeLookup?.(config);
    if (lookup) steps.push(labelled(lookup.spec, 'Look up the closed state'));
    steps.push(labelled(tool.close(config, ID, commentText(msg), { stateId: '<completed state id>' }), 'Close it'));
  }
  return steps;
}

async function ticketSend(type: string, tool: TicketTool, config: Config, msg: OutMessage, secrets: string[]): Promise<void> {
  const opts = { secrets, check: tool.check };
  const marker = ticketMarker(msg);
  const key = `${type}|${sha1(JSON.stringify(config))}|${marker}`;
  let ticket = ticketCache.get(key) ?? null;
  if (!ticket) ticket = tool.found((await execute(tool.find(config, marker), opts)).json);
  const action = actionOf(msg);
  if (action === 'trigger') {
    // Tools that cannot reopen get a fresh ticket once the previous one is closed.
    if (!ticket || (!ticket.open && !tool.reopen)) {
      const id = tool.created((await execute(tool.create(config, msg, marker), opts)).json);
      if (id) remember(key, { id, open: true });
      return;
    }
    if (!ticket.open && tool.reopen) await execute(tool.reopen(config, ticket.id), opts);
    await execute(tool.comment(config, ticket.id, commentText(msg), msg), opts);
    remember(key, { id: ticket.id, open: true });
    return;
  }
  if (!ticket) return;
  if (action === 'ack' || !ticket.open) {
    if (action === 'ack') await execute(tool.comment(config, ticket.id, commentText(msg), msg), opts);
    remember(key, ticket);
    return;
  }
  if (!tool.closeComments) await execute(tool.comment(config, ticket.id, commentText(msg), msg), opts);
  const lookup = tool.closeLookup?.(config);
  const vars = lookup ? lookup.read((await execute(lookup.spec, opts)).json) : {};
  await execute(tool.close(config, ticket.id, commentText(msg), vars), opts);
  remember(key, { id: ticket.id, open: false });
}

function ticketChannel(def: Omit<ChannelDef, 'build' | 'send' | 'category' | 'preview'>, tool: TicketTool, secretKeys: string[]): ChannelDef {
  return {
    ...def,
    category: 'ticketing',
    preview: 'ticket',
    templates: true,
    check: tool.check,
    build: (config, msg) => ticketSteps(tool, config, msg),
    send: (config, msg) => ticketSend(def.type, tool, config, msg, secretKeys.map((k) => s(config[k]))),
  };
}

// ------------------------------------------------------------------ GitHub

const ghHeaders = (c: Config) => ({ authorization: bearer(s(c.token)), accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'Opsvorn' });
const ghRepo = (c: Config) => `${apiBase(c, 'https://api.github.com')}/repos/${s(c.repository).trim()}`;
const github: TicketTool = {
  find: (c, marker) => get(`${apiBase(c, 'https://api.github.com')}/search/issues?q=${enc(`"${marker}" repo:${s(c.repository).trim()} is:issue in:body`)}&per_page=1`, ghHeaders(c)),
  found(json) {
    const item = (json as { items?: Array<{ number?: number; state?: string }> })?.items?.[0];
    return item?.number ? { id: String(item.number), open: item.state === 'open' } : null;
  },
  create: (c, msg, marker) => jsonPost(`${ghRepo(c)}/issues`, { title: msg.title, body: ticketBody(msg, marker), labels: list(c.labels) }, ghHeaders(c)),
  created: (json) => s((json as { number?: number })?.number) || null,
  comment: (c, id, text) => jsonPost(`${ghRepo(c)}/issues/${pathId(id)}/comments`, { body: text }, ghHeaders(c)),
  close: (c, id) => jsonPost(`${ghRepo(c)}/issues/${pathId(id)}`, { state: 'closed', state_reason: 'completed' }, ghHeaders(c), 'PATCH'),
  reopen: (c, id) => jsonPost(`${ghRepo(c)}/issues/${pathId(id)}`, { state: 'open' }, ghHeaders(c), 'PATCH'),
};

// ------------------------------------------------------------------ GitLab

const glHeaders = (c: Config) => ({ 'private-token': s(c.token) });
const glProject = (c: Config) => `${apiBase(c, 'https://gitlab.com/api/v4')}/projects/${enc(s(c.project).trim())}`;
const gitlab: TicketTool = {
  find: (c, marker) => get(`${glProject(c)}/issues?search=${enc(marker)}&in=description&per_page=1`, glHeaders(c)),
  found(json) {
    const item = Array.isArray(json) ? (json[0] as { iid?: number; state?: string } | undefined) : undefined;
    return item?.iid ? { id: String(item.iid), open: item.state === 'opened' } : null;
  },
  create: (c, msg, marker) =>
    jsonPost(
      `${glProject(c)}/issues`,
      { title: msg.title, description: ticketBody(msg, marker), labels: list(c.labels).join(','), ...(msg.severity === 'critical' ? { issue_type: 'incident' } : {}) },
      glHeaders(c),
    ),
  created: (json) => s((json as { iid?: number })?.iid) || null,
  comment: (c, id, text) => jsonPost(`${glProject(c)}/issues/${pathId(id)}/notes`, { body: text }, glHeaders(c)),
  close: (c, id) => jsonPost(`${glProject(c)}/issues/${pathId(id)}`, { state_event: 'close' }, glHeaders(c), 'PUT'),
  reopen: (c, id) => jsonPost(`${glProject(c)}/issues/${pathId(id)}`, { state_event: 'reopen' }, glHeaders(c), 'PUT'),
};

// ------------------------------------------------------------------ Linear (GraphQL)

const linearUrl = (c: Config) => `${apiBase(c, 'https://api.linear.app')}/graphql`;
const gql = (c: Config, query: string, variables: Record<string, unknown>) => jsonPost(linearUrl(c), { query, variables }, { authorization: s(c.apiKey) });
const LINEAR_PRIORITY = sevMap({ critical: 1, high: 2, warning: 3, info: 4 });
const linear: TicketTool = {
  find: (c, marker) =>
    gql(c, 'query($m: String!, $t: ID) { issues(filter: { description: { contains: $m }, team: { id: { eq: $t } } }, first: 1) { nodes { id state { type } } } }', {
      m: marker,
      t: s(c.teamId).trim(),
    }),
  found(json) {
    const node = (json as { data?: { issues?: { nodes?: Array<{ id?: string; state?: { type?: string } }> } } })?.data?.issues?.nodes?.[0];
    return node?.id ? { id: node.id, open: !['completed', 'canceled'].includes(s(node.state?.type)) } : null;
  },
  create: (c, msg, marker) =>
    gql(c, 'mutation($i: IssueCreateInput!) { issueCreate(input: $i) { success issue { id identifier } } }', {
      i: { teamId: s(c.teamId).trim(), title: msg.title, description: ticketBody(msg, marker), priority: LINEAR_PRIORITY(msg) },
    }),
  created: (json) => s((json as { data?: { issueCreate?: { issue?: { id?: string } } } })?.data?.issueCreate?.issue?.id) || null,
  comment: (c, id, text) => gql(c, 'mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }', { i: { issueId: id, body: text } }),
  close: (c, id, _text, vars) =>
    gql(c, 'mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }', { id, i: { stateId: s(c.doneStateId).trim() || vars.stateId } }),
  closeLookup(c) {
    if (s(c.doneStateId).trim()) return null;
    return {
      spec: gql(c, 'query($t: ID) { workflowStates(filter: { team: { id: { eq: $t } }, type: { eq: "completed" } }, first: 1) { nodes { id } } }', { t: s(c.teamId).trim() }),
      read(json) {
        const id = s((json as { data?: { workflowStates?: { nodes?: Array<{ id?: string }> } } })?.data?.workflowStates?.nodes?.[0]?.id);
        if (!id) throw new Error('Linear team has no completed workflow state');
        return { stateId: id };
      },
    };
  },
  check({ json }) {
    const err = (json as { errors?: Array<{ message?: string }> })?.errors?.[0];
    return err ? s(err.message) || 'GraphQL error' : null;
  },
};

// ------------------------------------------------------------------ Azure DevOps

const adoBase = (c: Config) => apiBase(c, `https://dev.azure.com/${enc(s(c.organization).trim())}`) + `/${enc(s(c.project).trim())}`;
const adoAuth = (c: Config) => ({ authorization: basic('', s(c.pat)) });
const patch = (url: string, ops: unknown[], c: Config): RequestSpec => ({
  method: 'PATCH',
  url,
  headers: { 'content-type': 'application/json-patch+json', ...adoAuth(c) },
  body: JSON.stringify(ops),
});
const ADO_SEVERITY = sevMap({ critical: '1 - Critical', high: '2 - High', warning: '3 - Medium', info: '4 - Low' });
const closedState = (c: Config) => s(c.closedState).trim() || 'Closed';
const wiqlString = (v: string) => v.replace(/'/g, "''");
const azureDevops: TicketTool = {
  find: (c, marker) =>
    jsonPost(
      `${adoBase(c)}/_apis/wit/wiql?api-version=7.0&$top=1`,
      {
        query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS '${marker}' AND [System.State] <> '${wiqlString(closedState(c))}' ORDER BY [System.Id] DESC`,
      },
      adoAuth(c),
    ),
  found(json) {
    const id = (json as { workItems?: Array<{ id?: number }> })?.workItems?.[0]?.id;
    return id ? { id: String(id), open: true } : null;
  },
  create(c, msg, marker) {
    const type = s(c.workItemType).trim() || 'Bug';
    const ops = [
      { op: 'add', path: '/fields/System.Title', value: msg.title },
      { op: 'add', path: type === 'Bug' ? '/fields/Microsoft.VSTS.TCM.ReproSteps' : '/fields/System.Description', value: ticketHtml(msg, marker) },
      { op: 'add', path: '/fields/System.Tags', value: `opsvorn; ${marker}` },
      ...(type === 'Bug' ? [{ op: 'add', path: '/fields/Microsoft.VSTS.Common.Severity', value: ADO_SEVERITY(msg) }] : []),
      ...(s(c.areaPath).trim() ? [{ op: 'add', path: '/fields/System.AreaPath', value: s(c.areaPath).trim() }] : []),
    ];
    return { ...patch(`${adoBase(c)}/_apis/wit/workitems/$${enc(type)}?api-version=7.0`, ops, c), method: 'POST' };
  },
  created: (json) => s((json as { id?: number })?.id) || null,
  comment: (c, id, _text, msg) => jsonPost(`${adoBase(c)}/_apis/wit/workItems/${pathId(id)}/comments?api-version=7.0-preview.3`, { text: commentHtml(msg) }, adoAuth(c)),
  close: (c, id) => patch(`${adoBase(c)}/_apis/wit/workitems/${pathId(id)}?api-version=7.0`, [{ op: 'add', path: '/fields/System.State', value: closedState(c) }], c),
};

// ------------------------------------------------------------------ Zendesk

const zdBase = (c: Config) => apiBase(c, `https://${s(c.subdomain).trim()}.zendesk.com`);
const zdAuth = (c: Config) => ({ authorization: basic(`${s(c.email).trim()}/token`, s(c.apiToken)) });
const ZD_PRIORITY = sevMap({ critical: 'urgent', high: 'high', warning: 'normal', info: 'low' });
const zendesk: TicketTool = {
  find: (c, marker) => get(`${zdBase(c)}/api/v2/tickets?external_id=${enc(marker)}`, zdAuth(c)),
  found(json) {
    const t = (json as { tickets?: Array<{ id?: number; status?: string }> })?.tickets?.[0];
    return t?.id ? { id: String(t.id), open: !['solved', 'closed'].includes(s(t.status)) } : null;
  },
  create: (c, msg, marker) =>
    jsonPost(
      `${zdBase(c)}/api/v2/tickets`,
      { ticket: { subject: msg.title, comment: { body: ticketBody(msg, marker), public: false }, priority: ZD_PRIORITY(msg), type: 'incident', external_id: marker, tags: ['opsvorn'] } },
      zdAuth(c),
    ),
  created: (json) => s((json as { ticket?: { id?: number } })?.ticket?.id) || null,
  comment: (c, id, text) => jsonPost(`${zdBase(c)}/api/v2/tickets/${pathId(id)}`, { ticket: { comment: { body: text, public: false } } }, zdAuth(c), 'PUT'),
  close: (c, id, text) => jsonPost(`${zdBase(c)}/api/v2/tickets/${pathId(id)}`, { ticket: { status: 'solved', comment: { body: text, public: false } } }, zdAuth(c), 'PUT'),
  reopen: (c, id) => jsonPost(`${zdBase(c)}/api/v2/tickets/${pathId(id)}`, { ticket: { status: 'open' } }, zdAuth(c), 'PUT'),
  closeComments: true,
};

// ------------------------------------------------------------------ Freshdesk

const fdBase = (c: Config) => {
  const domain = s(c.domain).trim();
  return apiBase(c, domain.includes('.') ? `https://${domain}` : `https://${domain}.freshdesk.com`);
};
const fdAuth = (c: Config) => ({ authorization: basic(s(c.apiKey), 'X') });
const FD_PRIORITY = sevMap({ critical: 4, high: 3, warning: 2, info: 1 });
const freshdesk: TicketTool = {
  find: (c, marker) => get(`${fdBase(c)}/api/v2/search/tickets?query=${enc(`"tag:'${marker}'"`)}`, fdAuth(c)),
  found(json) {
    const t = (json as { results?: Array<{ id?: number; status?: number }> })?.results?.[0];
    return t?.id ? { id: String(t.id), open: t.status === 2 || t.status === 3 } : null;
  },
  create: (c, msg, marker) =>
    jsonPost(
      `${fdBase(c)}/api/v2/tickets`,
      { subject: msg.title, description: ticketHtml(msg, marker), email: s(c.requesterEmail).trim(), priority: FD_PRIORITY(msg), status: 2, tags: ['opsvorn', marker] },
      fdAuth(c),
    ),
  created: (json) => s((json as { id?: number })?.id) || null,
  comment: (c, id, _text, msg) => jsonPost(`${fdBase(c)}/api/v2/tickets/${pathId(id)}/notes`, { body: commentHtml(msg), private: true }, fdAuth(c)),
  close: (c, id) => jsonPost(`${fdBase(c)}/api/v2/tickets/${pathId(id)}`, { status: 4 }, fdAuth(c), 'PUT'),
  reopen: (c, id) => jsonPost(`${fdBase(c)}/api/v2/tickets/${pathId(id)}`, { status: 2 }, fdAuth(c), 'PUT'),
};

// ------------------------------------------------------------------ ClickUp

const cuBase = (c: Config) => `${apiBase(c, 'https://api.clickup.com')}/api/v2`;
const cuAuth = (c: Config) => ({ authorization: s(c.token) });
const CU_PRIORITY = sevMap({ critical: 1, high: 2, warning: 3, info: 4 });
const clickup: TicketTool = {
  find: (c, marker) => get(`${cuBase(c)}/list/${enc(s(c.listId).trim())}/task?include_closed=true&tags%5B%5D=${enc(marker)}`, cuAuth(c)),
  found(json) {
    const t = (json as { tasks?: Array<{ id?: string; status?: { type?: string } }> })?.tasks?.[0];
    return t?.id ? { id: t.id, open: t.status?.type !== 'closed' && t.status?.type !== 'done' } : null;
  },
  create: (c, msg, marker) =>
    jsonPost(`${cuBase(c)}/list/${enc(s(c.listId).trim())}/task`, { name: msg.title, markdown_description: ticketBody(msg, marker), priority: CU_PRIORITY(msg), tags: ['opsvorn', marker] }, cuAuth(c)),
  created: (json) => s((json as { id?: string })?.id) || null,
  comment: (c, id, text) => jsonPost(`${cuBase(c)}/task/${pathId(id)}/comment`, { comment_text: text, notify_all: false }, cuAuth(c)),
  close: (c, id) => jsonPost(`${cuBase(c)}/task/${pathId(id)}`, { status: s(c.closedStatus).trim() || 'complete' }, cuAuth(c), 'PUT'),
  reopen: (c, id) => jsonPost(`${cuBase(c)}/task/${pathId(id)}`, { status: s(c.openStatus).trim() || 'to do' }, cuAuth(c), 'PUT'),
};

// ------------------------------------------------------------------ YouTrack

const ytBase = (c: Config) => `${trimSlash(s(c.serverUrl))}/api`;
const ytAuth = (c: Config) => ({ authorization: bearer(s(c.token)), accept: 'application/json' });
const youtrack: TicketTool = {
  find: (c, marker) => get(`${ytBase(c)}/issues?query=${enc(`"${marker}"`)}&fields=idReadable,resolved&$top=1`, ytAuth(c)),
  found(json) {
    const t = Array.isArray(json) ? (json[0] as { idReadable?: string; resolved?: number | null } | undefined) : undefined;
    return t?.idReadable ? { id: t.idReadable, open: t.resolved == null } : null;
  },
  create: (c, msg, marker) => jsonPost(`${ytBase(c)}/issues?fields=idReadable`, { project: { id: s(c.projectId).trim() }, summary: msg.title, description: ticketBody(msg, marker) }, ytAuth(c)),
  created: (json) => s((json as { idReadable?: string })?.idReadable) || null,
  comment: (c, id, text) => jsonPost(`${ytBase(c)}/issues/${pathId(id)}/comments`, { text }, ytAuth(c)),
  close: (c, id) => jsonPost(`${ytBase(c)}/commands`, { query: `State ${s(c.resolvedState).trim() || 'Fixed'}`, issues: [{ idReadable: id }] }, ytAuth(c)),
  reopen: (c, id) => jsonPost(`${ytBase(c)}/commands`, { query: `State ${s(c.openState).trim() || 'Open'}`, issues: [{ idReadable: id }] }, ytAuth(c)),
};

export const ticketingChannels: ChannelDef[] = [
  ticketChannel(
    {
      type: 'github_issues',
      label: 'GitHub Issues',
      description: 'Open an issue per alert, comment on updates and close it on resolve',
      docsUrl: 'https://docs.github.com/en/rest/issues/issues#create-an-issue',
      popular: true,
      keywords: ['github enterprise'],
      fields: [
        req('token', 'Token', 'password', { help: 'Fine-grained token with Issues read and write on the repository' }),
        req('repository', 'Repository', 'text', { placeholder: 'acme/payments' }),
        opt('labels', 'Labels', 'text', { placeholder: 'incident, opsvorn' }),
      ],
      validate: (c) => (/^[\w.-]+\/[\w.-]+$/.test(s(c.repository).trim()) ? null : 'Repository is owner/name'),
    },
    github,
    ['token'],
  ),
  ticketChannel(
    {
      type: 'gitlab_issues',
      label: 'GitLab Issues',
      description: 'Open a GitLab issue (an incident for critical alerts) per alert and close it on resolve',
      docsUrl: 'https://docs.gitlab.com/api/issues/',
      fields: [
        req('token', 'Access token', 'password', { help: 'Project or personal access token with the api scope' }),
        req('project', 'Project', 'text', { placeholder: 'acme/payments or 1234' }),
        opt('labels', 'Labels', 'text', { placeholder: 'incident, opsvorn' }),
      ],
    },
    gitlab,
    ['token'],
  ),
  ticketChannel(
    {
      type: 'linear',
      label: 'Linear',
      description: 'Open a Linear issue per alert with matching priority; resolves move it to done',
      docsUrl: 'https://developers.linear.app/docs/graphql/working-with-the-graphql-api',
      fields: [
        req('apiKey', 'API key', 'password'),
        req('teamId', 'Team ID', 'text', { help: 'Settings → Teams → copy the team ID' }),
        opt('doneStateId', 'Done state ID', 'text', { help: 'Defaults to the team’s first completed state' }),
      ],
    },
    linear,
    ['apiKey'],
  ),
  ticketChannel(
    {
      type: 'azure_devops',
      label: 'Azure DevOps Boards',
      description: 'Open a work item per alert, comment on updates and close it on resolve',
      docsUrl: 'https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/create',
      keywords: ['ado', 'vsts', 'boards', 'microsoft'],
      fields: [
        req('organization', 'Organization', 'text', { placeholder: 'contoso' }),
        req('project', 'Project', 'text', { placeholder: 'Payments' }),
        req('pat', 'Personal access token', 'password', { help: 'Work Items (read and write) scope' }),
        opt('workItemType', 'Work item type', 'text', { placeholder: 'Bug' }),
        opt('closedState', 'Closed state', 'text', { placeholder: 'Closed' }),
        opt('areaPath', 'Area path', 'text'),
      ],
    },
    azureDevops,
    ['pat'],
  ),
  ticketChannel(
    {
      type: 'zendesk',
      label: 'Zendesk',
      description: 'Open a Zendesk incident ticket per alert and solve it on resolve',
      docsUrl: 'https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/',
      fields: [req('subdomain', 'Subdomain', 'text', { placeholder: 'acme' }), req('email', 'Agent email'), req('apiToken', 'API token', 'password')],
    },
    zendesk,
    ['apiToken'],
  ),
  ticketChannel(
    {
      type: 'freshdesk',
      label: 'Freshdesk',
      description: 'Open a Freshdesk ticket per alert, add private notes and resolve it',
      docsUrl: 'https://developers.freshdesk.com/api/#create_ticket',
      keywords: ['freshworks', 'freshservice'],
      fields: [
        req('domain', 'Domain', 'text', { placeholder: 'acme (for acme.freshdesk.com)' }),
        req('apiKey', 'API key', 'password'),
        req('requesterEmail', 'Requester email', 'text', { placeholder: 'opsvorn@example.com' }),
      ],
    },
    freshdesk,
    ['apiKey'],
  ),
  ticketChannel(
    {
      type: 'clickup',
      label: 'ClickUp',
      description: 'Create a ClickUp task per alert and complete it on resolve',
      docsUrl: 'https://developer.clickup.com/reference/createtask',
      fields: [
        req('token', 'API token', 'password'),
        req('listId', 'List ID'),
        opt('closedStatus', 'Closed status', 'text', { placeholder: 'complete' }),
        opt('openStatus', 'Reopen status', 'text', { placeholder: 'to do' }),
      ],
    },
    clickup,
    ['token'],
  ),
  ticketChannel(
    {
      type: 'youtrack',
      label: 'YouTrack',
      description: 'Open a YouTrack issue per alert and set it Fixed on resolve',
      docsUrl: 'https://www.jetbrains.com/help/youtrack/devportal/resource-api-issues.html',
      keywords: ['jetbrains'],
      noApiUrl: true,
      fields: [
        req('serverUrl', 'YouTrack URL', 'url', { placeholder: 'https://acme.youtrack.cloud' }),
        req('token', 'Permanent token', 'password'),
        req('projectId', 'Project ID', 'text', { placeholder: '0-1' }),
        opt('resolvedState', 'Resolved state', 'text', { placeholder: 'Fixed' }),
        opt('openState', 'Reopen state', 'text', { placeholder: 'Open' }),
      ],
    },
    youtrack,
    ['token'],
  ),
];
