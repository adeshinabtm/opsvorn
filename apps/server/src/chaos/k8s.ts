// A minimal Kubernetes API client for chaos faults: bearer-token auth over node:https, only the calls
// the faults need. Credentials stay on the server; faults that use it never run on runners.
import http from 'node:http';
import https from 'node:https';

export interface KubeConfig {
  apiUrl: string;
  token: string;
  caCert?: string | null;
  insecureSkipTlsVerify?: boolean;
}

export class KubeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Never targeted, whatever a cluster's allowlist says. */
export const PROTECTED_NAMESPACES = ['kube-system', 'kube-public', 'kube-node-lease'];

export function namespaceError(namespace: string, allowed: string[]): string | null {
  if (PROTECTED_NAMESPACES.includes(namespace)) return `Namespace "${namespace}" is protected and can never be a chaos target`;
  if (!allowed.includes(namespace)) return `Namespace "${namespace}" is not one of this cluster's allowed namespaces (${allowed.join(', ') || 'none'})`;
  return null;
}

export interface KubePod {
  name: string;
  namespace: string;
  phase: string;
  ready: boolean;
  terminating: boolean;
  labels: Record<string, string>;
  owner: string | null;
  node: string | null;
}

export interface KubeDeployment {
  name: string;
  namespace: string;
  replicas: number;
  ready: number;
  labels: Record<string, string>;
}

const MAX_BODY = 32 * 1024 * 1024;

const NEEDED_ACCESS: Array<{ verb: string; group: string; resource: string; subresource?: string }> = [
  { verb: 'list', group: '', resource: 'pods' },
  { verb: 'delete', group: '', resource: 'pods' },
  { verb: 'list', group: 'apps', resource: 'deployments' },
  { verb: 'patch', group: 'apps', resource: 'deployments' },
  { verb: 'patch', group: 'apps', resource: 'deployments', subresource: 'scale' },
];

/** "The token has no access to billing." or "The token can't delete pods in billing." plus the way out. */
export function noAccess(namespace: string, missing: string[]): string {
  const what = missing.length === NEEDED_ACCESS.length ? `has no access to the namespace ${namespace}` : `can't ${missing.join(', ')} in the namespace ${namespace}`;
  return `The cluster's token ${what}. Open the cluster's settings and apply opsvorn-chaos.yaml again.`;
}

interface RawMeta {
  name?: string;
  namespace?: string;
  labels?: Record<string, string>;
  deletionTimestamp?: string;
  ownerReferences?: Array<{ kind?: string; name?: string }>;
}

export class KubeClient {
  constructor(
    private cfg: KubeConfig,
    private timeoutMs = 10_000,
  ) {}

  async request<T>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
    const url = new URL(this.cfg.apiUrl.replace(/\/+$/, '') + path);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const secure = url.protocol === 'https:';
    const options: https.RequestOptions = {
      method,
      timeout: this.timeoutMs,
      headers: {
        authorization: `Bearer ${this.cfg.token}`,
        accept: 'application/json',
        ...(payload === undefined ? {} : { 'content-type': contentType, 'content-length': Buffer.byteLength(payload) }),
      },
      ...(secure ? { ca: this.cfg.caCert || undefined, rejectUnauthorized: !this.cfg.insecureSkipTlsVerify } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      const req = (secure ? https : http).request(url, options, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) req.destroy(new Error('The Kubernetes API response is too large'));
          else chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          const status = res.statusCode ?? 0;
          if (status >= 400) {
            const message = (json as { message?: string } | null)?.message || text.slice(0, 200) || `HTTP ${status}`;
            const denied = status === 403 ? /cannot (\w+) resource "([^"]+)".* in the namespace "([^"]+)"/.exec(message) : null;
            return reject(new KubeError(denied ? noAccess(denied[3]!, [`${denied[1]} ${denied[2]}`]) : `Kubernetes API ${method} ${url.pathname}: ${message} (HTTP ${status})`, status));
          }
          resolve(json as T);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error(`The Kubernetes API did not answer within ${Math.round(this.timeoutMs / 1000)}s`)));
      req.on('error', reject);
      req.end(payload);
    });
  }

  async version(): Promise<string> {
    const v = await this.request<{ gitVersion?: string }>('GET', '/version');
    return v?.gitVersion ?? 'unknown';
  }

  /** What the token may not do in a namespace; empty when every fault can run there. */
  async missingAccess(namespace: string): Promise<string[]> {
    const denied = await Promise.all(
      NEEDED_ACCESS.map(async ({ verb, group, resource, subresource }) => {
        const review = await this.request<{ status?: { allowed?: boolean } }>('POST', '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
          apiVersion: 'authorization.k8s.io/v1',
          kind: 'SelfSubjectAccessReview',
          spec: { resourceAttributes: { namespace, verb, group, resource, subresource } },
        }).catch((err) => {
          // Some clusters don't let a token ask about itself. The first run then shows what is missing.
          if (err instanceof KubeError && (err.status === 403 || err.status === 404)) return null;
          throw err;
        });
        return review?.status?.allowed === false ? `${verb} ${resource}${subresource ? `/${subresource}` : ''}` : null;
      }),
    );
    return denied.filter((x) => x !== null);
  }

  async listPods(namespace: string, selector: string): Promise<KubePod[]> {
    const q = selector ? `?labelSelector=${encodeURIComponent(selector)}` : '';
    const res = await this.request<{ items?: Array<{ metadata?: RawMeta; spec?: { nodeName?: string }; status?: { phase?: string; conditions?: Array<{ type?: string; status?: string }> } }> }>(
      'GET',
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods${q}`,
    );
    return (res?.items ?? []).map((p) => ({
      name: p.metadata?.name ?? '',
      namespace: p.metadata?.namespace ?? namespace,
      phase: p.status?.phase ?? 'Unknown',
      ready: Boolean(p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')),
      terminating: Boolean(p.metadata?.deletionTimestamp),
      labels: p.metadata?.labels ?? {},
      owner: p.metadata?.ownerReferences?.[0] ? `${p.metadata.ownerReferences[0].kind}/${p.metadata.ownerReferences[0].name}` : null,
      node: p.spec?.nodeName ?? null,
    }));
  }

  async deletePod(namespace: string, name: string, gracePeriodSeconds: number): Promise<void> {
    await this.request('DELETE', `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}`, {
      kind: 'DeleteOptions',
      apiVersion: 'v1',
      gracePeriodSeconds,
    });
  }

  async listDeployments(namespace: string, selector: string): Promise<KubeDeployment[]> {
    const q = selector ? `?labelSelector=${encodeURIComponent(selector)}` : '';
    const res = await this.request<{ items?: Array<{ metadata?: RawMeta; spec?: { replicas?: number }; status?: { readyReplicas?: number } }> }>(
      'GET',
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments${q}`,
    );
    return (res?.items ?? []).map((d) => ({
      name: d.metadata?.name ?? '',
      namespace: d.metadata?.namespace ?? namespace,
      replicas: d.spec?.replicas ?? 0,
      ready: d.status?.readyReplicas ?? 0,
      labels: d.metadata?.labels ?? {},
    }));
  }

  async getReplicas(namespace: string, name: string): Promise<number> {
    const res = await this.request<{ spec?: { replicas?: number } }>(
      'GET',
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}/scale`,
    );
    return res?.spec?.replicas ?? 0;
  }

  async scale(namespace: string, name: string, replicas: number): Promise<void> {
    await this.request(
      'PATCH',
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}/scale`,
      { spec: { replicas } },
      'application/merge-patch+json',
    );
  }

  /** What "kubectl rollout restart" does: bump the pod template's restartedAt annotation. */
  async restart(namespace: string, name: string, at = new Date()): Promise<void> {
    await this.request(
      'PATCH',
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`,
      { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': at.toISOString() } } } } },
      'application/strategic-merge-patch+json',
    );
  }
}
