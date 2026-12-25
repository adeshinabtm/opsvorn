// Argo CD notifications (argocd-notifications) through a webhook service. The JSON body comes from
// the opsvorn-app template in deploy/argocd/opsvorn-notifications.yaml; the service sends
// Authorization: Bearer <token> with the token kept in argocd-notifications-secret.
import type { DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent } from '../model';
import { bodyHash, header, verifyToken } from '../signatures';
import { arr, bool, isObj, obj, str, toMs } from '../util';
import { envInName, fakeHex, fullSha, nameHint, parseJson, requireObject, type ProviderAdapter, type Sample, type SampleOptions } from './common';

/** A health degradation this long after a sync is not attributed to that sync. */
export const DEGRADED_WINDOW_MS = 60 * 60_000;

interface ArgoStatus {
  status: DeploymentStatus | null;
  event: string;
}

/** Operation phase (Running, Terminating, Failed, Error, Succeeded) and health → deployment status. */
export function argoStatus(phase: string | null, health: string | null): ArgoStatus {
  if (phase === 'Running') return { status: 'running', event: 'sync-running' };
  if (phase === 'Terminating') return { status: 'canceled', event: 'sync-terminating' };
  if (phase === 'Failed' || phase === 'Error') return { status: 'failed', event: 'sync-failed' };
  if (health === 'Degraded') return { status: 'failed', event: 'health-degraded' };
  if (phase === 'Succeeded') return health === 'Healthy' ? { status: 'success', event: 'deployed' } : { status: 'running', event: 'sync-succeeded' };
  return { status: null, event: 'app-updated' };
}

/** "ghcr.io/acme/checkout:1.4.2" → { name: "checkout", tag: "1.4.2" } (digests carry no tag). */
function imageRef(image: string): { name: string; tag: string | null } {
  const noDigest = image.split('@')[0]!;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  const tag = colon > slash ? noDigest.slice(colon + 1) : null;
  const path = colon > slash ? noDigest.slice(0, colon) : noDigest;
  return { name: path.slice(path.lastIndexOf('/') + 1).toLowerCase(), tag: tag && tag !== 'latest' ? tag : null };
}

function imageVersion(images: string[], names: string[]): string | null {
  const refs = images.map(imageRef);
  const wanted = names.map((n) => n.toLowerCase());
  const match = refs.find((r) => r.tag && wanted.includes(r.name));
  if (match) return match.tag;
  return refs.length === 1 ? refs[0]!.tag : null;
}

function sample(opts: SampleOptions): Sample {
  const started = new Date(opts.now - 95_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const finished = new Date(opts.now).toISOString().replace(/\.\d+Z$/, 'Z');
  const revision = fakeHex(`${opts.repoUrl}:argocd:${opts.now}`);
  return {
    event: 'deployed',
    payload: {
      app: 'checkout-prod',
      namespace: 'argocd',
      project: 'default',
      service: '',
      env: '',
      version: '',
      repository: '',
      sources: [{ repoURL: `${opts.repoUrl}.git`, path: 'deploy/overlays/prod', targetRevision: 'main' }],
      revision,
      revisions: [],
      syncStatus: 'Synced',
      health: 'Healthy',
      phase: 'Succeeded',
      message: 'successfully synced (all tasks run)',
      startedAt: started,
      finishedAt: finished,
      initiatedBy: '',
      automated: true,
      images: ['ghcr.io/acme/checkout:1.4.2', 'docker.io/library/redis:7.2'],
      destination: { server: 'https://kubernetes.default.svc', namespace: 'checkout' },
      argocdUrl: 'https://argocd.example.com',
    },
  };
}

export const argocd: ProviderAdapter = {
  provider: 'argocd',
  sampleEvents: ['deployed'],
  verify: (req, secret) => verifyToken(header(req.headers, 'authorization'), secret, 'Bearer'),
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (_req, payload) => (isObj(payload) ? argoStatus(str(payload.phase, 50), str(payload.health, 50)).event : 'application'),
  // Argo CD retries with the same body; distinct notifications always differ (phase, health, timestamps).
  deliveryId: (req) => bodyHash(req.body),
  normalize(payload, event, req) {
    const p = obj(payload);
    const app = str(p.app, 253);
    if (!app) return ignoredEvent(event, 'The body has no "app" field: use the opsvorn-app template from deploy/argocd/opsvorn-notifications.yaml');
    const phase = str(p.phase, 50);
    const health = str(p.health, 50);
    const { status } = argoStatus(phase, health);
    if (!status) return ignoredEvent(event, `Application ${app} has no sync operation (health ${health ?? 'unknown'})`);
    const startedAt = toMs(p.startedAt);
    const finishedAt = toMs(p.finishedAt);
    if (health === 'Degraded' && phase === 'Succeeded' && finishedAt !== null && req.now - finishedAt > DEGRADED_WINDOW_MS)
      return ignoredEvent(event, `${app} degraded more than an hour after its last sync: not counted against that deployment`);
    const sources = arr(p.sources).filter(isObj);
    const gitIndex = sources.findIndex((s) => !str(s.chart) && str(s.repoURL));
    const chartIndex = sources.findIndex((s) => Boolean(str(s.chart)));
    const revisions = arr(p.revisions).map((r) => str(r, 200));
    const revision = (gitIndex >= 0 ? revisions[gitIndex] : null) ?? str(p.revision, 200) ?? revisions.find(Boolean) ?? null;
    const sha = fullSha(revision);
    const chartVersion = chartIndex >= 0 ? (revisions[chartIndex] ?? (sha ? null : revision) ?? str(sources[chartIndex]!.targetRevision, 100)) : null;
    const repoUrl = str(p.repository) ?? (gitIndex >= 0 ? str(sources[gitIndex]!.repoURL) : null);
    const service = str(p.service, 200);
    const env = str(p.env, 100);
    const dest = obj(p.destination);
    const hints = [...new Set([app, nameHint(app)].filter((x): x is string => Boolean(x)))];
    const version =
      str(p.version, 200) ??
      imageVersion(
        arr(p.images).map((i) => str(i, 500)).filter((i): i is string => Boolean(i)),
        [service, ...hints].filter((x): x is string => Boolean(x)),
      ) ??
      chartVersion ??
      (!sha ? revision : null);
    const base = str(p.argocdUrl, 500)?.replace(/\/+$/, '');
    const automated = bool(p.automated) === true;
    const out = emptyNormalized(event);
    out.deployments.push({
      externalId: `argocd:${str(p.namespace, 253) ?? 'argocd'}/${app}:${revision ?? ''}:${str(p.startedAt, 50) ?? ''}`,
      repoUrl,
      service,
      serviceHints: hints,
      env: env ?? envInName(app) ?? envInName(str(dest.name, 253)),
      envFallback: str(dest.namespace, 253),
      version,
      sha,
      ref: null,
      status,
      startedAt,
      finishedAt: status === 'running' ? null : (finishedAt ?? (health === 'Degraded' ? null : req.now)),
      eventAt: health === 'Degraded' && phase === 'Succeeded' ? req.now : (finishedAt ?? startedAt ?? req.now),
      url: base ? `${base}/applications/${encodeURIComponent(app)}` : null,
      author: str(p.initiatedBy, 200) ?? (automated ? 'Argo CD automated sync' : null),
      description: str(p.message, 300) ? `Argo CD ${app}: ${str(p.message, 300)}` : `Argo CD sync of ${app}`,
      labels: str(p.project, 100) ? [`project:${str(p.project, 100)}`] : [],
      meta: { app, project: str(p.project, 100), destination: dest, syncStatus: str(p.syncStatus, 50), health, phase },
    });
    return out;
  },
  sign(_body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'argocd-notifications' };
    if (secret) headers.authorization = `Bearer ${secret}`;
    return headers;
  },
  sample,
};
