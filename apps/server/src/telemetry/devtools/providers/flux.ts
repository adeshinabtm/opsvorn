// Flux notification-controller events through a Provider of type generic-hmac
// (https://fluxcd.io/flux/components/notification/providers/): the event JSON of the
// kustomize-controller and helm-controller, signed with X-Signature: <algo>=<hex HMAC(token, body)>.
import { createHmac } from 'node:crypto';
import type { DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent } from '../model';
import { bodyHash, header, reject, safeEqual, VERIFIED, type VerifyResult } from '../signatures';
import { firstLine, isObj, obj, str, toMs, type Obj } from '../util';
import { envInName, fakeHex, fullSha, nameHint, parseJson, requireObject, versionLike, type ProviderAdapter, type Sample, type SampleOptions, type WebhookRequest } from './common';

const ALGOS = new Set(['sha1', 'sha224', 'sha256', 'sha384', 'sha512']);
const KINDS = new Set(['Kustomization', 'HelmRelease']);
const IGNORED_ERRORS = new Set(['ArtifactFailed', 'DependencyNotReady']);

function verify(req: WebhookRequest, secret: string): VerifyResult {
  const value = header(req.headers, 'x-signature');
  if (!value) return reject('Missing X-Signature header: use a Provider of type generic-hmac');
  const i = value.indexOf('=');
  const algo = (i > 0 ? value.slice(0, i) : 'sha256').toLowerCase();
  const given = (i > 0 ? value.slice(i + 1) : value).toLowerCase();
  if (!ALGOS.has(algo)) return reject(`Unsupported X-Signature algorithm ${algo}`);
  const expected = createHmac(algo, secret).update(req.body).digest('hex');
  return safeEqual(given, expected) ? VERIFIED : reject('Signature mismatch: check the token in the Provider secret');
}

/** Metadata value by base key, with or without the controller group prefix (helm.toolkit.fluxcd.io/revision). */
function meta(m: Obj, ...keys: string[]): string | null {
  for (const key of keys) {
    const direct = str(m[key], 500);
    if (direct) return direct;
    for (const [k, v] of Object.entries(m)) {
      if (k.endsWith(`.fluxcd.io/${key}`)) {
        const s = str(v, 500);
        if (s) return s;
      }
    }
  }
  return null;
}

interface Revision {
  ref: string | null;
  sha: string | null;
  /** OCI tags and chart versions. */
  version: string | null;
}

/** "main@sha1:<sha>", "main/<sha>" (Flux < 2.0), "v1.2.0@sha256:<digest>" (OCI), "6.5.4" (Helm chart). */
export function parseFluxRevision(rev: string | null): Revision {
  if (!rev) return { ref: null, sha: null, version: null };
  const at = rev.lastIndexOf('@');
  if (at > 0) {
    const name = rev.slice(0, at).replace(/^refs\/(heads|tags)\//, '');
    const digest = rev.slice(at + 1);
    if (digest.startsWith('sha1:')) return { ref: name, sha: fullSha(digest.slice(5)), version: null };
    // An OCI artifact digest is not a commit.
    if (digest.startsWith('sha256:') || digest.startsWith('blake3:')) return { ref: null, sha: null, version: name === 'latest' ? null : name };
  }
  const legacy = /^(.+)\/([0-9a-f]{40})$/.exec(rev);
  if (legacy) return { ref: legacy[1]!.replace(/^refs\/(heads|tags)\//, ''), sha: legacy[2]!, version: null };
  if (fullSha(rev)) return { ref: null, sha: rev.toLowerCase(), version: null };
  // Helm chart versions may carry the chart digest after a "+".
  return { ref: null, sha: null, version: rev.split('+')[0]!.slice(0, 200) || null };
}

function fluxStatus(severity: string | null, reason: string): DeploymentStatus | null {
  if (severity === 'error') return IGNORED_ERRORS.has(reason) ? null : 'failed';
  if (severity !== 'info') return null;
  if (reason === 'Progressing') return 'running';
  if (reason.endsWith('Succeeded') && reason !== 'UninstallSucceeded') return 'success';
  return null;
}

function sample(opts: SampleOptions): Sample {
  const sha = fakeHex(`${opts.repoUrl}:flux:${opts.now}`);
  return {
    event: 'Kustomization/ReconciliationSucceeded',
    payload: {
      involvedObject: { apiVersion: 'kustomize.toolkit.fluxcd.io/v1', kind: 'Kustomization', name: 'checkout-prod', namespace: 'flux-system', uid: '6f1b4d5e-31a4-4c39-9b0e-1f4f8f7a2c10' },
      severity: 'info',
      timestamp: new Date(opts.now).toISOString().replace(/\.\d+Z$/, 'Z'),
      message: 'Deployment/checkout/checkout configured\nService/checkout/checkout unchanged',
      reason: 'ReconciliationSucceeded',
      metadata: { 'kustomize.toolkit.fluxcd.io/revision': `main@sha1:${sha}`, env: 'production', repository: opts.repoUrl, summary: 'checkout production' },
      reportingController: 'kustomize-controller',
      reportingInstance: 'kustomize-controller-7f5c6d8b9-x2k4q',
    },
  };
}

export const flux: ProviderAdapter = {
  provider: 'flux',
  sampleEvents: ['Kustomization/ReconciliationSucceeded'],
  verify,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (req, payload) => {
    const p = obj(payload);
    const kind = str(obj(p.involvedObject).kind, 100);
    const reason = str(p.reason, 100);
    return kind && reason ? `${kind}/${reason}` : (header(req.headers, 'gotk-component') ?? 'event');
  },
  // Flux retries a failed delivery with the same body.
  deliveryId: (req) => bodyHash(req.body),
  normalize(payload, event, req) {
    const p = obj(payload);
    const o = obj(p.involvedObject);
    const kind = str(o.kind, 100);
    const name = str(o.name, 253);
    if (!kind || !name) return ignoredEvent(event, 'The body is not a Flux event (no involvedObject)');
    if (!KINDS.has(kind)) return ignoredEvent(event, `${kind} events are not deployments: only Kustomization and HelmRelease are tracked`);
    const reason = str(p.reason, 100) ?? '';
    const severity = str(p.severity, 20);
    const status = fluxStatus(severity, reason);
    if (!status) return ignoredEvent(event, `${kind} ${reason || severity || 'event'} is not a deployment status`);
    const m = isObj(p.metadata) ? p.metadata : {};
    const ns = str(o.namespace, 253) ?? 'default';
    const message = str(p.message, 4000) ?? '';
    const helm = kind === 'HelmRelease';
    const rev = parseFluxRevision(meta(m, 'revision'));
    const origin = parseFluxRevision(meta(m, 'originRevision'));
    const sha = fullSha(meta(m, 'commit')) ?? rev.sha ?? origin.sha;
    const chart = helm ? /with chart ([^@\s]+)@(\S+?)(?::|\s|$)/.exec(message) : null;
    const chartVersion = rev.version ?? chart?.[2] ?? null;
    const version = meta(m, 'version', 'app-version') ?? (helm ? chartVersion : rev.version);
    const ts = toMs(p.timestamp) ?? req.now;
    const rollback = reason === 'RollbackSucceeded';
    const token = meta(m, 'token');
    const revisionKey = helm ? `${chartVersion ?? ''}:${token ?? ''}` : (meta(m, 'revision') ?? '');
    const cluster = meta(m, 'cluster');
    const out = emptyNormalized(event);
    out.deployments.push({
      externalId: `flux:${kind}/${ns}/${name}:${revisionKey}${rollback ? `:rollback:${ts}` : ''}`,
      repoUrl: meta(m, 'repository', 'repo'),
      service: meta(m, 'service'),
      serviceHints: [...new Set([name, nameHint(name), chart?.[1] ?? null].filter((x): x is string => Boolean(x)))],
      env: meta(m, 'env', 'environment') ?? envInName(name) ?? envInName(cluster),
      envFallback: ns,
      version: version ?? versionLike(rev.ref ?? origin.ref),
      sha,
      ref: rev.ref ?? origin.ref,
      status,
      startedAt: status === 'running' ? ts : null,
      finishedAt: status === 'running' ? null : ts,
      eventAt: ts,
      url: null,
      author: str(p.reportingController, 100) ?? 'Flux',
      description: `Flux ${kind} ${ns}/${name}: ${firstLine(message || reason, 300)}`,
      labels: cluster ? [`cluster:${cluster}`] : [],
      rollback,
      meta: { kind, name, namespace: ns, reason, severity, ...(helm && chart ? { chart: chart[1], chartVersion } : {}) },
    });
    return out;
  },
  sign(body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'gotk-component': 'kustomize-controller' };
    if (secret) headers['x-signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    return headers;
  },
  sample,
};
