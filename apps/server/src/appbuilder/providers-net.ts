// Providers that reach outside Opsvorn: HTTP requests through a connection, Kubernetes, the workflow
// connector actions (GitHub, AWS, Slack…) and JavaScript transforms in the sandbox.
//
// HTTP requests always go through an HTTP connection with a base URL and cannot leave it: an app
// builder picks paths, an admin picks where the connection points and what its credentials are.
// Addresses of cloud metadata services and link-local networks are refused even then.
import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { ACTION_MAP, type ActionField } from '../shared/workflows';
import type { ProviderCategory, ProviderField } from '../shared/appbuilder';
import { parseBody, statusMatches, type HttpResponse } from '../workflows/httpclient';
import type { ResolvedConnection } from '../workflows/connections';
import { ACTION_HANDLERS, ActionError, type ActionContext } from '../workflows/actions';
import { authHeaders } from '../workflows/actions/http';
import { errorText, send, trimSlash } from '../workflows/actions/net';
import { clamp, F, flag, numberOr, ProviderError, text, type ProviderCall, type ServerProvider } from './provider-core';
import { runInSandbox, SANDBOX_LIMITS, SandboxError } from './sandbox';

const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Runs a workflow-style network call, turning its errors into messages for the app user. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ActionError) throw new ProviderError(err.message, err.output);
    throw err;
  }
}

function requireConnection(call: ProviderCall, kind: string): ResolvedConnection {
  if (!call.connection) throw new ProviderError(`Choose a ${kind} connection for this query`);
  return call.connection;
}

// ------------------------------------------------------------------ outbound address guard

const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal', 'metadata.azure.internal']);
const blocked = new BlockList();
blocked.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local: AWS, GCP, Azure, OpenStack metadata
blocked.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
blocked.addSubnet('0.0.0.0', 8, 'ipv4');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addAddress('fd00:ec2::254', 'ipv6'); // AWS metadata over IPv6

/** The eight 16-bit words of a valid IPv6 address (a trailing dotted IPv4 part included). */
function ipv6Words(addr: string): number[] | null {
  let s = addr.split('%')[0]!;
  const lastColon = s.lastIndexOf(':');
  const last = s.slice(lastColon + 1);
  if (last.includes('.')) {
    const parts = last.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
    s = `${s.slice(0, lastColon + 1)}${((parts[0]! << 8) | parts[1]!).toString(16)}:${((parts[2]! << 8) | parts[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const words = [...head, ...new Array<string>(fill).fill('0'), ...tail].map((h) => (/^[0-9a-f]{1,4}$/i.test(h) ? parseInt(h, 16) : NaN));
  return words.length === 8 && words.every((w) => Number.isInteger(w)) ? words : null;
}

/** The IPv4 address inside an IPv4-mapped, IPv4-compatible or NAT64 IPv6 address (::ffff:a9fe:a9fe…). */
export function embeddedIpv4(addr: string): string | null {
  const w = ipv6Words(addr);
  if (!w) return null;
  const zero = (from: number, to: number) => w.slice(from, to).every((x) => x === 0);
  const mapped = zero(0, 5) && w[5] === 0xffff;
  const compatible = zero(0, 6) && (w[6] !== 0 || w[7]! > 1);
  const nat64 = w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6);
  if (!mapped && !compatible && !nat64) return null;
  return `${w[6]! >> 8}.${w[6]! & 255}.${w[7]! >> 8}.${w[7]! & 255}`;
}

export function isBlockedAddress(addr: string): boolean {
  const bare = addr.replace(/^\[|\]$/g, '');
  const v4 = isIP(bare) === 4 ? bare : isIP(bare) === 6 ? embeddedIpv4(bare) : null;
  if (v4 && isIP(v4) === 4) return blocked.check(v4, 'ipv4');
  return isIP(bare) === 6 ? blocked.check(bare, 'ipv6') : false;
}

/** Refuses metadata and link-local destinations (checked on every address the host resolves to). */
export async function assertAllowedHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const refuse = () => new ProviderError(`Requests to ${host} are not allowed (cloud metadata and link-local addresses are blocked)`);
  if (METADATA_HOSTS.has(host)) throw refuse();
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw refuse();
    return;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ProviderError(`Host ${host} not found`);
  }
  if (addrs.some((a) => isBlockedAddress(a.address))) throw refuse();
}

// ------------------------------------------------------------------ http.request

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
/** Headers an app cannot set: they would change where or how the request is delivered. */
const FIXED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect', 'proxy-authorization', 'keep-alive']);
const HIDDEN_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

/** The connection base URL, which every request of the connection must stay under. */
function baseOf(conn: ResolvedConnection): URL {
  const raw = typeof conn.config.baseUrl === 'string' ? conn.config.baseUrl.trim() : '';
  if (!raw) throw new ProviderError(`The connection "${conn.name}" has no base URL; apps can only call connections with one`);
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new ProviderError(`The base URL of "${conn.name}" is not valid`);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new ProviderError('Only http and https connections are supported');
  return base;
}

/**
 * The request URL: a path (or an absolute URL) that resolves under the connection base URL. Encoded
 * dots, slashes and backslashes are refused so a server that decodes them can't be walked out of
 * the base path either.
 */
export function confinedUrl(conn: ResolvedConnection, raw: string): URL {
  const base = baseOf(conn);
  const value = raw.trim();
  if (/%2e|%2f|%5c|\\/i.test(value)) throw new ProviderError('The path cannot contain encoded dots, slashes or backslashes');
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new ProviderError('The path contains control characters');
  let url: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) url = new URL(value);
    else if (value.startsWith('//')) throw new ProviderError('Use a path or a full URL');
    else {
      const [pathPart, ...rest] = value.split(/(?=[?#])/);
      const basePath = trimSlash(base.pathname);
      url = new URL(base.origin);
      url.pathname = `${basePath}/${(pathPart ?? '').replace(/^\/+/, '')}`;
      const tail = rest.join('');
      const q = tail.indexOf('?') >= 0 ? tail.slice(tail.indexOf('?')).split('#')[0]! : '';
      url.search = q;
      for (const [k, v] of base.searchParams) if (!url.searchParams.has(k)) url.searchParams.append(k, v);
    }
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`"${short(value, 80)}" is not a valid path`);
  }
  url.hash = '';
  if (url.username || url.password) throw new ProviderError('URLs with credentials are not allowed; put credentials in the connection');
  if (url.origin !== base.origin) throw new ProviderError(`Requests of "${conn.name}" must stay on ${base.origin}`);
  const prefix = trimSlash(base.pathname);
  if (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) throw new ProviderError(`Requests of "${conn.name}" must stay under ${base.origin}${prefix}/`);
  return url;
}

function requestBody(raw: unknown, headers: Record<string, string>): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string') {
    headers['content-type'] ??= 'text/plain; charset=utf-8';
    return raw;
  }
  headers['content-type'] ??= 'application/json';
  return JSON.stringify(raw);
}

const httpRequestProvider: ServerProvider = {
  id: 'http.request',
  label: 'HTTP request',
  description: 'Calls an API through an HTTP connection (its base URL and credentials). GET and HEAD read; other methods are actions.',
  category: 'HTTP',
  kind: 'query',
  // An unset method runs as GET (the field default), so it reads too.
  kindFromField: { key: 'method', queryValues: ['GET', 'HEAD', ''] },
  connectionKinds: ['http'],
  permission: 'apps.run',
  minRole: 'viewer',
  actionPermission: 'apps.run',
  actionMinRole: 'responder',
  fields: [
    F.select('method', 'Method', METHODS, { default: 'GET' }),
    F.text('url', 'Path', { placeholder: '/v1/orders/{{ table1.selectedRow.id }}', help: 'Resolved under the connection base URL; requests cannot leave it.' }),
    F.kv('query', 'Query parameters'),
    F.kv('headers', 'Headers', { help: 'Added to the connection credentials.' }),
    F.json('body', 'Body', { help: 'JSON (sent as application/json) or text. Ignored for GET and HEAD.' }),
    F.text('expectStatus', 'Expected status', { default: '2xx', advanced: true, help: 'e.g. 2xx, 200-299 or 2xx,404; others fail the query.' }),
    F.bool('fullResponse', 'Return status and headers', { default: false, advanced: true, help: 'Return {status, headers, body, durationMs} instead of the body.' }),
  ],
  async run(call) {
    const conn = requireConnection(call, 'HTTP');
    const { inputs } = call;
    const method = (text(inputs, 'method') || 'GET').toUpperCase();
    if (!METHODS.includes(method)) throw new ProviderError(`Unsupported method "${method}"`);
    const url = confinedUrl(conn, text(inputs, 'url'));
    for (const [k, v] of Object.entries((inputs.query as Record<string, string> | undefined) ?? {})) url.searchParams.append(k, v);
    await assertAllowedHost(url);
    const headers: Record<string, string> = { accept: 'application/json, text/plain;q=0.9, */*;q=0.8', 'user-agent': 'Opsvorn-Apps/1.0' };
    for (const [k, v] of Object.entries((inputs.headers as Record<string, string> | undefined) ?? {})) {
      const key = k.toLowerCase();
      if (FIXED_HEADERS.has(key)) throw new ProviderError(`The ${key} header cannot be set`);
      if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(key)) throw new ProviderError(`"${short(k, 40)}" is not a valid header name`);
      if (/[\r\n]/.test(v)) throw new ProviderError(`The ${key} header contains a line break`);
      headers[key] = v;
    }
    Object.assign(headers, authHeaders(conn));
    const body = method === 'GET' || method === 'HEAD' ? undefined : requestBody(inputs.body, headers);
    const tls = { ...(typeof conn.config.caCert === 'string' && conn.config.caCert ? { ca: conn.config.caCert } : {}), ...(conn.config.insecureSkipTlsVerify === true ? { rejectUnauthorized: false } : {}) };
    const res: HttpResponse = await guarded(() => send({ method, url: url.toString(), headers, body, ...tls }, { signal: call.signal, timeoutMs: call.timeoutMs }));
    const parsed = method === 'HEAD' ? null : parseBody(res);
    const expect = text(inputs, 'expectStatus') || '2xx';
    const responseHeaders = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !HIDDEN_RESPONSE_HEADERS.has(k)));
    const full = { status: res.status, headers: responseHeaders, body: parsed, durationMs: res.durationMs, truncated: res.truncated };
    if (!statusMatches(res.status, expect)) {
      const msg = errorText(res);
      throw new ProviderError(`HTTP ${res.status} (expected ${expect})${msg ? `: ${short(msg, 200)}` : ''}`, full);
    }
    if (res.truncated) throw new ProviderError('The response is larger than 1 MB', { status: res.status, headers: responseHeaders, durationMs: res.durationMs });
    return flag(inputs, 'fullResponse') || method === 'HEAD' ? full : parsed;
  },
};

// ------------------------------------------------------------------ Kubernetes

const NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const SELECTOR_RE = /^[A-Za-z0-9_./=!,()\s-]{0,1000}$/;
const MAX_PODS = 500;

function k8sTarget(conn: ResolvedConnection) {
  const base = trimSlash(typeof conn.config.apiUrl === 'string' ? conn.config.apiUrl.trim() : '');
  if (!/^https?:\/\//i.test(base)) throw new ProviderError('The connection has no valid API server URL');
  return {
    base,
    tls: { ca: typeof conn.config.caCert === 'string' && conn.config.caCert ? conn.config.caCert : undefined, rejectUnauthorized: conn.config.insecureSkipTlsVerify !== true },
    headers: { authorization: `Bearer ${conn.secrets.token ?? ''}`, accept: 'application/json' },
  };
}

function k8sName(v: string, what: string): string {
  if (!NAME_RE.test(v)) throw new ProviderError(`"${short(v, 80)}" is not a valid ${what}`);
  return v;
}

function namespaceOf(call: ProviderCall, conn: ResolvedConnection): string {
  return k8sName(text(call.inputs, 'namespace') || (typeof conn.config.namespace === 'string' ? conn.config.namespace : '') || 'default', 'namespace');
}

function k8sFailure(res: HttpResponse, what: string): ProviderError {
  const msg = errorText(res);
  const hint = res.status === 404 ? ` (${what} not found)` : res.status === 403 ? ' (the service account lacks permission)' : res.status === 401 ? ' (the token was rejected)' : '';
  return new ProviderError(`Kubernetes returned HTTP ${res.status}${hint}${msg ? `: ${short(msg, 200)}` : ''}`, { status: res.status, body: parseBody(res) });
}

async function k8s(call: ProviderCall, method: string, path: string, body?: unknown, contentType?: string): Promise<HttpResponse> {
  const conn = requireConnection(call, 'Kubernetes');
  const t = k8sTarget(conn);
  const url = new URL(`${t.base}${path}`);
  await assertAllowedHost(url);
  return guarded(() =>
    send(
      {
        method,
        url: url.toString(),
        headers: { ...t.headers, ...(contentType ? { 'content-type': contentType } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...t.tls,
      },
      { signal: call.signal, timeoutMs: call.timeoutMs },
    ),
  );
}

interface K8sPod {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; creationTimestamp?: string; ownerReferences?: Array<{ kind?: string; name?: string }> };
  spec?: { nodeName?: string; containers?: Array<{ name?: string; image?: string }> };
  status?: {
    phase?: string;
    reason?: string;
    podIP?: string;
    startTime?: string;
    containerStatuses?: Array<{ name?: string; ready?: boolean; restartCount?: number; state?: Record<string, { reason?: string } | undefined> }>;
  };
}

function presentPod(p: K8sPod) {
  const statuses = p.status?.containerStatuses ?? [];
  const waiting = statuses.map((c) => c.state?.waiting?.reason ?? c.state?.terminated?.reason).find(Boolean);
  const owner = p.metadata?.ownerReferences?.[0];
  return {
    name: p.metadata?.name ?? '',
    namespace: p.metadata?.namespace ?? '',
    status: waiting ?? p.status?.reason ?? p.status?.phase ?? 'Unknown',
    phase: p.status?.phase ?? 'Unknown',
    ready: `${statuses.filter((c) => c.ready).length}/${statuses.length || p.spec?.containers?.length || 0}`,
    restarts: statuses.reduce((n, c) => n + (c.restartCount ?? 0), 0),
    node: p.spec?.nodeName ?? null,
    ip: p.status?.podIP ?? null,
    owner: owner ? `${owner.kind ?? ''}/${owner.name ?? ''}` : null,
    images: (p.spec?.containers ?? []).map((c) => c.image ?? ''),
    labels: p.metadata?.labels ?? {},
    createdAt: p.metadata?.creationTimestamp ?? null,
    startedAt: p.status?.startTime ?? null,
  };
}

const NAMESPACE_FIELD = F.text('namespace', 'Namespace', { help: 'Defaults to the connection namespace.' });

const k8sPods: ServerProvider = {
  id: 'k8s.pods',
  label: 'Kubernetes pods',
  description: 'Pods of a namespace (or every namespace with "*"), with their status, readiness, restarts and node.',
  category: 'Kubernetes',
  kind: 'query',
  connectionKinds: ['kubernetes'],
  permission: 'apps.run',
  minRole: 'viewer',
  fields: [
    F.text('namespace', 'Namespace', { help: 'Defaults to the connection namespace; "*" lists every namespace.' }),
    F.text('labelSelector', 'Label selector', { placeholder: 'app=checkout' }),
    F.text('node', 'Node', { help: 'Only pods on this node.' }),
    F.number('limit', 'Limit', { default: 200, help: `At most ${MAX_PODS}.` }),
  ],
  async run(call) {
    const conn = requireConnection(call, 'Kubernetes');
    const all = text(call.inputs, 'namespace') === '*';
    const ns = all ? null : namespaceOf(call, conn);
    const params = new URLSearchParams({ limit: String(clamp(numberOr(call.inputs, 'limit', 200), 1, MAX_PODS)) });
    const selector = text(call.inputs, 'labelSelector');
    if (selector) {
      if (!SELECTOR_RE.test(selector)) throw new ProviderError('The label selector contains unsupported characters');
      params.set('labelSelector', selector);
    }
    const node = text(call.inputs, 'node');
    if (node) params.set('fieldSelector', `spec.nodeName=${k8sName(node, 'node name')}`);
    const res = await k8s(call, 'GET', `${ns ? `/api/v1/namespaces/${ns}/pods` : '/api/v1/pods'}?${params}`);
    if (res.status !== 200) throw k8sFailure(res, ns ? `namespace ${ns}` : 'pods');
    const items = ((parseBody(res) as { items?: K8sPod[] }).items ?? []).slice(0, MAX_PODS);
    return items.map(presentPod);
  },
};

interface K8sNode {
  metadata?: { name?: string; labels?: Record<string, string>; creationTimestamp?: string };
  spec?: { unschedulable?: boolean; taints?: Array<{ key?: string; effect?: string }> };
  status?: {
    conditions?: Array<{ type?: string; status?: string; reason?: string }>;
    nodeInfo?: { kubeletVersion?: string; osImage?: string };
    addresses?: Array<{ type?: string; address?: string }>;
    capacity?: Record<string, string>;
    allocatable?: Record<string, string>;
  };
}

const k8sNodes: ServerProvider = {
  id: 'k8s.nodes',
  label: 'Kubernetes nodes',
  description: 'Nodes with their readiness, scheduling state, roles, version and problems.',
  category: 'Kubernetes',
  kind: 'query',
  connectionKinds: ['kubernetes'],
  permission: 'apps.run',
  minRole: 'viewer',
  fields: [F.text('labelSelector', 'Label selector', { placeholder: 'node-role.kubernetes.io/worker' })],
  async run(call) {
    const params = new URLSearchParams({ limit: '500' });
    const selector = text(call.inputs, 'labelSelector');
    if (selector) {
      if (!SELECTOR_RE.test(selector)) throw new ProviderError('The label selector contains unsupported characters');
      params.set('labelSelector', selector);
    }
    const res = await k8s(call, 'GET', `/api/v1/nodes?${params}`);
    if (res.status !== 200) throw k8sFailure(res, 'nodes');
    return ((parseBody(res) as { items?: K8sNode[] }).items ?? []).map((n) => {
      const conditions = n.status?.conditions ?? [];
      const ready = conditions.find((c) => c.type === 'Ready')?.status === 'True';
      const roles = Object.keys(n.metadata?.labels ?? {})
        .filter((l) => l.startsWith('node-role.kubernetes.io/'))
        .map((l) => l.slice('node-role.kubernetes.io/'.length) || 'node');
      return {
        name: n.metadata?.name ?? '',
        status: `${ready ? 'Ready' : 'NotReady'}${n.spec?.unschedulable ? ',SchedulingDisabled' : ''}`,
        ready,
        unschedulable: n.spec?.unschedulable === true,
        roles,
        version: n.status?.nodeInfo?.kubeletVersion ?? null,
        internalIp: n.status?.addresses?.find((a) => a.type === 'InternalIP')?.address ?? null,
        problems: conditions.filter((c) => c.type !== 'Ready' && c.status === 'True').map((c) => c.type ?? ''),
        cpu: n.status?.allocatable?.cpu ?? null,
        memory: n.status?.allocatable?.memory ?? null,
        labels: n.metadata?.labels ?? {},
        createdAt: n.metadata?.creationTimestamp ?? null,
      };
    });
  },
};

const k8sDeletePod: ServerProvider = {
  id: 'k8s.delete_pod',
  label: 'Delete pod',
  description: 'Deletes a pod so its controller replaces it (kubectl delete pod).',
  category: 'Kubernetes',
  kind: 'action',
  connectionKinds: ['kubernetes'],
  permission: 'apps.run',
  minRole: 'responder',
  fields: [
    F.text('name', 'Pod', { required: true, help: 'Pod name, or a row picked in a pods table.' }),
    NAMESPACE_FIELD,
    F.number('gracePeriodSeconds', 'Grace period (seconds)', { advanced: true, help: 'Empty uses the pod default.' }),
  ],
  async run(call) {
    const conn = requireConnection(call, 'Kubernetes');
    const name = k8sName(text(call.inputs, 'name'), 'pod name');
    const ns = namespaceOf(call, conn);
    const grace = call.inputs.gracePeriodSeconds;
    const q = typeof grace === 'number' ? `?gracePeriodSeconds=${clamp(grace, 0, 3600)}` : '';
    const res = await k8s(call, 'DELETE', `/api/v1/namespaces/${ns}/pods/${name}${q}`);
    if (res.status !== 200 && res.status !== 202) throw k8sFailure(res, `pod ${ns}/${name}`);
    return { name, namespace: ns, deleted: true };
  },
};

const k8sCordon: ServerProvider = {
  id: 'k8s.cordon',
  label: 'Cordon or uncordon node',
  description: 'Marks a node unschedulable (cordon) or schedulable again (uncordon).',
  category: 'Kubernetes',
  kind: 'action',
  connectionKinds: ['kubernetes'],
  permission: 'apps.run',
  minRole: 'responder',
  fields: [F.text('node', 'Node', { required: true }), F.bool('uncordon', 'Uncordon', { default: false })],
  async run(call) {
    const node = k8sName(text(call.inputs, 'node'), 'node name');
    const unschedulable = !flag(call.inputs, 'uncordon');
    const res = await k8s(call, 'PATCH', `/api/v1/nodes/${node}`, { spec: { unschedulable } }, 'application/merge-patch+json');
    if (res.status !== 200) throw k8sFailure(res, `node ${node}`);
    return { node, unschedulable };
  },
};

const k8sDrain: ServerProvider = {
  id: 'k8s.drain',
  label: 'Drain node',
  description: 'Cordons a node and evicts its pods (DaemonSet and mirror pods stay), respecting PodDisruptionBudgets (kubectl drain).',
  category: 'Kubernetes',
  kind: 'action',
  connectionKinds: ['kubernetes'],
  permission: 'apps.run',
  minRole: 'responder',
  fields: [F.text('node', 'Node', { required: true }), F.bool('deleteEmptyDirData', 'Evict pods with emptyDir volumes', { default: true, advanced: true })],
  async run(call) {
    const node = k8sName(text(call.inputs, 'node'), 'node name');
    const cordon = await k8s(call, 'PATCH', `/api/v1/nodes/${node}`, { spec: { unschedulable: true } }, 'application/merge-patch+json');
    if (cordon.status !== 200) throw k8sFailure(cordon, `node ${node}`);
    const list = await k8s(call, 'GET', `/api/v1/pods?fieldSelector=${encodeURIComponent(`spec.nodeName=${node}`)}&limit=${MAX_PODS}`);
    if (list.status !== 200) throw k8sFailure(list, `pods of ${node}`);
    const pods = (parseBody(list) as { items?: K8sPod[] }).items ?? [];
    const evicted: string[] = [];
    const skipped: Array<{ pod: string; reason: string }> = [];
    const failed: Array<{ pod: string; error: string }> = [];
    for (const p of pods.slice(0, MAX_PODS)) {
      const name = p.metadata?.name ?? '';
      const ns = p.metadata?.namespace ?? 'default';
      const id = `${ns}/${name}`;
      if (p.metadata?.annotations?.['kubernetes.io/config.mirror']) {
        skipped.push({ pod: id, reason: 'mirror pod' });
        continue;
      }
      if (p.metadata?.ownerReferences?.some((o) => o.kind === 'DaemonSet')) {
        skipped.push({ pod: id, reason: 'DaemonSet pod' });
        continue;
      }
      if (p.status?.phase === 'Succeeded' || p.status?.phase === 'Failed') {
        skipped.push({ pod: id, reason: `already ${p.status.phase.toLowerCase()}` });
        continue;
      }
      if (!NAME_RE.test(name) || !NAME_RE.test(ns)) {
        failed.push({ pod: id, error: 'unexpected pod name' });
        continue;
      }
      const res = await k8s(call, 'POST', `/api/v1/namespaces/${ns}/pods/${name}/eviction`, { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name, namespace: ns } }, 'application/json');
      if (res.status === 200 || res.status === 201) evicted.push(id);
      else if (res.status === 404) skipped.push({ pod: id, reason: 'already gone' });
      else failed.push({ pod: id, error: res.status === 429 ? 'blocked by a PodDisruptionBudget; retry later' : k8sFailure(res, id).message });
    }
    return { node, cordoned: true, evicted, skipped, failed, complete: failed.length === 0 };
  },
};

// ------------------------------------------------------------------ workflow connector actions

const FIELD_TYPES: Partial<Record<ActionField['type'], ProviderField['type']>> = {
  number: 'number',
  boolean: 'boolean',
  select: 'select',
  json: 'json',
  keyvalue: 'keyvalue',
  list: 'list',
};

function fieldOf(f: ActionField): ProviderField {
  const out: ProviderField = { key: f.key, label: f.label, type: FIELD_TYPES[f.type] ?? 'template' };
  if (f.required) out.required = true;
  if (f.options) out.options = f.options;
  if (f.default !== undefined) out.default = f.default;
  if (f.help) out.help = f.help;
  if (f.placeholder) out.placeholder = f.placeholder;
  if (f.advanced) out.advanced = true;
  if (f.type === 'text') out.multiline = true;
  return out;
}

/** A workflow connector action (same handler, same connection) run as an app action. */
function connectorAction(type: string, category: ProviderCategory): ServerProvider {
  const def = ACTION_MAP[type];
  const handler = ACTION_HANDLERS[type];
  if (!def || !handler || !def.connection) throw new Error(`Workflow action ${type} is missing`);
  const kind = def.connection;
  return {
    id: type,
    label: def.label,
    description: `${def.description} Uses a ${kind} connection, like the workflow step.`,
    category,
    kind: 'action',
    connectionKinds: [kind],
    permission: 'apps.run',
    minRole: 'responder',
    fields: def.fields.map(fieldOf),
    async run(call) {
      const conn = requireConnection(call, kind);
      const inputs = { ...call.inputs };
      if (type === 'aws.ssm.command' && !text(inputs, 'comment')) inputs.comment = `Opsvorn app ${call.app.name}`.slice(0, 100);
      const logs: string[] = [];
      const ac: ActionContext = {
        ctx: call.ctx,
        run: {
          id: `app:${call.app.id}`,
          number: 0,
          workflowId: call.app.id,
          workflowName: `app ${call.app.name}`,
          version: call.app.version,
          url: `${call.ctx.config.baseUrl}/app-builder/apps/${call.app.id}`,
          triggerKind: 'app',
          startedBy: call.user.id,
          alertId: call.context.alertId,
          incidentId: call.context.incidentId,
          chainDepth: 0,
        },
        step: { id: call.query.id, kind: 'action', action: type, connectionId: conn.id, inputs },
        path: call.query.id,
        attempt: 1,
        connection: conn,
        signal: call.signal,
        timeoutMs: call.timeoutMs,
        log: (message) => {
          if (logs.length < 50) logs.push(short(message, 500));
        },
      };
      const out = await guarded(() => handler(inputs, ac));
      return out && typeof out === 'object' && !Array.isArray(out) && logs.length ? { ...(out as Record<string, unknown>), log: logs } : out;
    },
  };
}

const CONNECTOR_ACTIONS: Array<[string, ProviderCategory]> = [
  ['k8s.restart', 'Kubernetes'],
  ['k8s.scale', 'Kubernetes'],
  ['github.issue', 'GitHub'],
  ['github.dispatch', 'GitHub'],
  ['aws.ec2.reboot', 'AWS'],
  ['aws.lambda.invoke', 'AWS'],
  ['aws.ssm.command', 'AWS'],
  ['slack.message', 'Slack'],
];

// ------------------------------------------------------------------ js.transform

const jsTransform: ServerProvider = {
  id: 'js.transform',
  label: 'JavaScript',
  description: 'Computes data with JavaScript in an isolated sandbox: `data` is the Data input, the code returns the result. No network, files, timers or modules.',
  category: 'Transform',
  kind: 'query',
  permission: 'apps.run',
  minRole: 'viewer',
  fields: [
    { key: 'code', label: 'Code', type: 'code', required: true, default: 'return data;', help: 'A function body; `data`, `currentUser`, `app` and `context` are in scope.' },
    F.json('data', 'Data', { help: 'Usually a template such as {{ orders.data }}.' }),
  ],
  async run(call) {
    const code = typeof call.inputs.code === 'string' ? call.inputs.code : '';
    try {
      const res = await runInSandbox(code, call.inputs.data ?? null, {
        timeoutMs: clamp(call.timeoutMs, SANDBOX_LIMITS.minTimeoutMs, SANDBOX_LIMITS.maxTimeoutMs),
        scope: {
          currentUser: { id: call.user.id, name: call.user.name, email: call.user.email, role: call.user.role, teamIds: call.user.teamIds },
          app: { id: call.app.id, name: call.app.name, version: call.app.version },
          context: call.contextValue ?? call.context,
        },
        signal: call.signal,
      });
      call.logs?.push(...res.logs);
      return res.value;
    } catch (err) {
      if (err instanceof SandboxError) throw new ProviderError(err.message, err.logs.length ? { logs: err.logs } : undefined);
      throw err;
    }
  },
};

export const NET_PROVIDERS: ServerProvider[] = [
  httpRequestProvider,
  k8sPods,
  k8sNodes,
  k8sDeletePod,
  k8sCordon,
  k8sDrain,
  ...CONNECTOR_ACTIONS.map(([type, category]) => connectorAction(type, category)),
  jsTransform,
];
