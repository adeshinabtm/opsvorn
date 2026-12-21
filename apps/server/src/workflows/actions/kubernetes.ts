// Kubernetes actions: rollout restarts and scaling through the API server (bearer token auth).
import { parseBody } from '../httpclient';
import type { ResolvedConnection } from '../connections';
import { errorText, send, trimSlash, type CallOptions } from './net';
import { ActionError, invalid, num, requireConnection, str, type ActionContext, type ActionHandler } from './types';

const PLURAL: Record<string, string> = { deployment: 'deployments', statefulset: 'statefulsets', daemonset: 'daemonsets' };
const NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

function target(conn: ResolvedConnection) {
  const base = trimSlash(str(conn.config.apiUrl));
  if (!/^https?:\/\//i.test(base)) throw invalid('The connection has no valid API server URL');
  return {
    base,
    tls: { ca: str(conn.config.caCert) || undefined, rejectUnauthorized: conn.config.insecureSkipTlsVerify !== true },
    headers: { authorization: `Bearer ${conn.secrets.token ?? ''}`, accept: 'application/json' },
  };
}

function resource(conn: ResolvedConnection, inputs: Record<string, unknown>, kinds: string[]) {
  const kind = str(inputs.kind) || 'deployment';
  if (!kinds.includes(kind)) throw invalid(`Unsupported kind "${kind}" (use ${kinds.join(', ')})`);
  const name = str(inputs.name);
  if (!NAME_RE.test(name)) throw invalid(`"${name}" is not a valid ${kind} name`);
  const namespace = str(inputs.namespace) || str(conn.config.namespace) || 'default';
  if (!NAME_RE.test(namespace)) throw invalid(`"${namespace}" is not a valid namespace`);
  return { kind, name, namespace, path: `/apis/apps/v1/namespaces/${namespace}/${PLURAL[kind]}/${name}` };
}

function k8sError(res: { status: number; body: string; headers: Record<string, string> }, what: string): ActionError {
  const msg = errorText({ ...res, truncated: false, durationMs: 0 });
  const retryable = res.status >= 500 || res.status === 429 || res.status === 409;
  const hint = res.status === 404 ? ` (${what} not found)` : res.status === 403 ? ' (the service account lacks permission)' : '';
  return new ActionError(`Kubernetes returned HTTP ${res.status}${hint}${msg ? `: ${msg}` : ''}`, retryable, { status: res.status, body: parseBody({ body: res.body, headers: res.headers }) });
}

async function call(ac: ActionContext, method: string, path: string, body?: unknown, contentType?: string) {
  const conn = requireConnection(ac);
  const t = target(conn);
  return send(
    {
      method,
      url: `${t.base}${path}`,
      headers: { ...t.headers, ...(contentType ? { 'content-type': contentType } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...t.tls,
    },
    { signal: ac.signal, timeoutMs: ac.timeoutMs },
  );
}

const restart: ActionHandler = async (inputs, ac) => {
  const r = resource(requireConnection(ac), inputs, ['deployment', 'statefulset', 'daemonset']);
  const restartedAt = new Date().toISOString();
  const res = await call(ac, 'PATCH', r.path, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': restartedAt } } } } }, 'application/strategic-merge-patch+json');
  if (res.status !== 200) throw k8sError(res, `${r.kind} ${r.namespace}/${r.name}`);
  ac.log(`Restarted ${r.kind} ${r.namespace}/${r.name}`);
  return { kind: r.kind, name: r.name, namespace: r.namespace, restartedAt };
};

const scale: ActionHandler = async (inputs, ac) => {
  const r = resource(requireConnection(ac), inputs, ['deployment', 'statefulset']);
  const replicas = num(inputs.replicas, 'Replicas');
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 1000) throw invalid('Replicas must be a whole number between 0 and 1000');
  const current = await call(ac, 'GET', `${r.path}/scale`);
  if (current.status !== 200) throw k8sError(current, `${r.kind} ${r.namespace}/${r.name}`);
  const previous = (parseBody(current) as { spec?: { replicas?: number } }).spec?.replicas ?? null;
  const res = await call(ac, 'PATCH', `${r.path}/scale`, { spec: { replicas } }, 'application/merge-patch+json');
  if (res.status !== 200) throw k8sError(res, `${r.kind} ${r.namespace}/${r.name}`);
  ac.log(`Scaled ${r.kind} ${r.namespace}/${r.name} from ${previous ?? '?'} to ${replicas}`);
  return { name: r.name, namespace: r.namespace, previous, replicas };
};

export async function testKubernetes(conn: ResolvedConnection, opts: CallOptions): Promise<string> {
  const t = target(conn);
  const version = await send({ method: 'GET', url: `${t.base}/version`, headers: t.headers, ...t.tls }, opts);
  if (version.status === 401) throw new ActionError('The API server rejected the token (HTTP 401)', false);
  if (version.status !== 200) throw new ActionError(`The API server answered HTTP ${version.status}`, version.status >= 500);
  const v = parseBody(version) as { gitVersion?: string };
  const namespace = str(conn.config.namespace) || 'default';
  const list = await send({ method: 'GET', url: `${t.base}/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments?limit=1`, headers: t.headers, ...t.tls }, opts);
  if (list.status === 403) throw new ActionError(`Connected to Kubernetes ${v.gitVersion ?? ''}, but the token cannot list deployments in "${namespace}"`, false);
  if (list.status !== 200) throw new ActionError(`Listing deployments in "${namespace}" failed (HTTP ${list.status})`, false);
  return `Connected to Kubernetes ${v.gitVersion ?? '(unknown version)'}; deployments in "${namespace}" are readable`;
}

export const KUBERNETES_ACTIONS: Record<string, ActionHandler> = { 'k8s.restart': restart, 'k8s.scale': scale };
