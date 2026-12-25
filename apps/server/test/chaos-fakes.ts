// Local fakes for the chaos tests: tiny HTTP/TCP servers on 127.0.0.1 and an in-memory Kubernetes API.
// Nothing here talks to a real cluster, cloud or process that the tests didn't start.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

export function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** A port nothing listens on (bound once, then released). */
export async function freePort(): Promise<number> {
  const s = net.createServer();
  const port = await listen(s);
  await closeServer(s);
  return port;
}

export async function waitFor<T>(fn: () => T | Promise<T>, ms = 5000, what = 'condition'): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export interface FakePod {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  phase?: string;
  terminating?: boolean;
}

export interface FakeDeployment {
  replicas: number;
  labels: Record<string, string>;
  restartedAt?: string;
}

export interface FakeKube {
  url: string;
  token: string;
  pods: FakePod[];
  /** Keyed "namespace/name". */
  deployments: Map<string, FakeDeployment>;
  deleted: Array<{ namespace: string; name: string; gracePeriodSeconds: unknown }>;
  requests: Array<{ method: string; path: string; contentType: string | undefined }>;
  /** Refused by the access rules, as "<verb> <resource> <namespace>". */
  denied: Set<string>;
  close(): Promise<void>;
}

const selectorMatches = (labels: Record<string, string>, selector: string) =>
  selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .every((part) => {
      const [k, v] = part.split('=');
      return labels[k!.trim()] === (v ?? '').trim();
    });

/** Just enough of the Kubernetes API for the chaos faults: pods, deployments, scale and restarts. */
export async function startFakeKube(token = 'kube-test-token'): Promise<FakeKube> {
  const fake: FakeKube = { url: '', token, pods: [], deployments: new Map(), deleted: [], requests: [], denied: new Set(), close: async () => undefined };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://kube.local');
      const text = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      fake.requests.push({ method: req.method ?? 'GET', path: url.pathname, contentType: req.headers['content-type'] });
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { kind: 'Status', message: 'Unauthorized' });
      if (url.pathname === '/version') return send(200, { gitVersion: 'v1.31.0-fake' });
      if (url.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
        const a = body.spec.resourceAttributes;
        return send(201, { ...body, status: { allowed: !fake.denied.has(`${a.verb} ${a.resource} ${a.namespace}`) } });
      }

      let m = /^\/api\/v1\/namespaces\/([^/]+)\/pods(?:\/([^/]+))?$/.exec(url.pathname);
      if (m) {
        const ns = decodeURIComponent(m[1]!);
        const name = m[2] ? decodeURIComponent(m[2]) : null;
        if (!name && req.method === 'GET') {
          const sel = url.searchParams.get('labelSelector') ?? '';
          const items = fake.pods
            .filter((p) => p.namespace === ns && selectorMatches(p.labels, sel))
            .map((p) => ({
              metadata: { name: p.name, namespace: p.namespace, labels: p.labels, ...(p.terminating ? { deletionTimestamp: new Date().toISOString() } : {}) },
              status: { phase: p.phase ?? 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
            }));
          return send(200, { kind: 'PodList', items });
        }
        if (name && req.method === 'DELETE') {
          const i = fake.pods.findIndex((p) => p.namespace === ns && p.name === name);
          if (i < 0) return send(404, { message: `pods "${name}" not found` });
          fake.pods.splice(i, 1);
          fake.deleted.push({ namespace: ns, name, gracePeriodSeconds: body?.gracePeriodSeconds });
          return send(200, { kind: 'Pod', metadata: { name } });
        }
      }

      m = /^\/apis\/apps\/v1\/namespaces\/([^/]+)\/deployments(?:\/([^/]+))?(\/scale)?$/.exec(url.pathname);
      if (m) {
        const ns = decodeURIComponent(m[1]!);
        const name = m[2] ? decodeURIComponent(m[2]) : null;
        const scale = Boolean(m[3]);
        if (!name && req.method === 'GET') {
          const sel = url.searchParams.get('labelSelector') ?? '';
          const items = [...fake.deployments.entries()]
            .filter(([key, d]) => key.startsWith(`${ns}/`) && selectorMatches(d.labels, sel))
            .map(([key, d]) => ({ metadata: { name: key.slice(ns.length + 1), namespace: ns, labels: d.labels }, spec: { replicas: d.replicas }, status: { readyReplicas: d.replicas } }));
          return send(200, { kind: 'DeploymentList', items });
        }
        const d = name ? fake.deployments.get(`${ns}/${name}`) : undefined;
        if (!d) return send(404, { message: `deployments.apps "${name}" not found` });
        if (scale && req.method === 'GET') return send(200, { kind: 'Scale', spec: { replicas: d.replicas } });
        if (scale && req.method === 'PATCH') {
          d.replicas = Number(body?.spec?.replicas);
          return send(200, { kind: 'Scale', spec: { replicas: d.replicas } });
        }
        if (!scale && req.method === 'PATCH') {
          d.restartedAt = body?.spec?.template?.metadata?.annotations?.['kubectl.kubernetes.io/restartedAt'];
          return send(200, { kind: 'Deployment', metadata: { name } });
        }
      }
      send(404, { message: `no route for ${req.method} ${url.pathname}` });
    });
  });
  const port = await listen(server);
  fake.url = `http://127.0.0.1:${port}`;
  fake.close = () => closeServer(server);
  return fake;
}
