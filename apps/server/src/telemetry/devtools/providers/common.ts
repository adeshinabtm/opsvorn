// Shared building blocks for provider adapters. Adapters turn a signed webhook delivery into
// provider-neutral records (see ../model.ts); they never touch the database.
import { badRequest } from '../../../lib/util';
import type { DevtoolsProvider } from '../../../shared/devtools';
import type { Normalized } from '../model';
import type { VerifyResult } from '../signatures';
import { authorName, isObj, str, type Obj } from '../util';

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface WebhookRequest {
  /** Lowercased header names. */
  headers: HeaderMap;
  /** Raw (decompressed) body bytes, exactly as signed. */
  body: Buffer;
  now: number;
}

export interface SampleOptions {
  now: number;
  /** Repository web URL for source-control and CI samples. */
  repoUrl: string;
  /** Event to simulate (defaults to the adapter's main event). */
  event?: string;
}

export interface Sample {
  event: string;
  payload: unknown;
}

export interface ProviderAdapter {
  provider: DevtoolsProvider;
  /** Events the test button can simulate, the first being the default. */
  sampleEvents: string[];
  /** Checks the delivery's signature or token. Only called when the integration has a secret. */
  verify(req: WebhookRequest, secret: string): VerifyResult;
  parse(req: WebhookRequest): unknown;
  eventName(req: WebhookRequest, payload: unknown): string;
  /** Provider delivery id, used to drop retried deliveries (null: the provider sends none). */
  deliveryId(req: WebhookRequest, payload: unknown): string | null;
  normalize(payload: unknown, event: string, req: WebhookRequest): Normalized;
  /** Headers the provider would send for `body` (used by tests and the "send test event" button). */
  sign(body: Buffer, secret: string | null, opts: { event: string; deliveryId: string; now: number }): Record<string, string>;
  sample(opts: SampleOptions): Sample;
}

export function parseJson(body: Buffer): unknown {
  if (!body.length) throw badRequest('Empty body');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw badRequest('Body is not valid JSON');
  }
}

/** JSON, or a form body with a `payload` field holding JSON (GitHub's form content type). */
export function parseJsonOrForm(req: WebhookRequest): unknown {
  const ct = String(req.headers['content-type'] ?? '').toLowerCase();
  if (ct.startsWith('application/x-www-form-urlencoded')) {
    const payload = new URLSearchParams(req.body.toString('utf8')).get('payload');
    if (!payload) throw badRequest('Form body without a payload field');
    try {
      return JSON.parse(payload);
    } catch {
      throw badRequest('The payload field is not valid JSON');
    }
  }
  return parseJson(req.body);
}

export function requireObject(v: unknown): Obj {
  if (!isObj(v)) throw badRequest('Expected a JSON object');
  return v;
}

/** A person's display name from a string or a user object (name, login, username, email). */
export function personName(v: unknown): string | null {
  if (typeof v === 'string') return authorName(v);
  if (!isObj(v)) return null;
  const first = str(v.firstName, 100);
  const last = str(v.lastName, 100);
  if (first || last) return [first, last].filter(Boolean).join(' ');
  return authorName(v.name) ?? str(v.login, 100) ?? str(v.username, 100) ?? authorName(v.email);
}

/** Markdown and HTML stripped to plain text, clipped. */
export function plainText(v: unknown, max = 300): string | null {
  const s = str(v, 5000);
  if (!s) return null;
  const text = s
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A git object id (7-64 hex chars, lowercased), or null. */
export function sha(v: unknown): string | null {
  const s = str(v, 80);
  return s && /^[0-9a-f]{7,64}$/i.test(s) ? s.toLowerCase() : null;
}

/** A full (40 or 64 char) non-zero object id, or null. */
export function fullSha(v: unknown): string | null {
  const s = sha(v);
  return s && (s.length === 40 || s.length === 64) && !/^0+$/.test(s) ? s : null;
}

const MAX_FILES = 300;

/** The paths a push commit added, modified or removed (GitHub and GitLab list them), deduped and capped. */
export function changedFiles(o: Obj): string[] | undefined {
  const out = new Set<string>();
  for (const key of ['added', 'modified', 'removed']) {
    const list = o[key];
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      const path = str(f, 500);
      if (path) out.add(path);
      if (out.size >= MAX_FILES) return [...out];
    }
  }
  return out.size ? [...out] : undefined;
}

/** A ref name that looks like a release version (v1.2.3, 2024.06.1, release-42). */
export function versionLike(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const name = ref.replace(/^refs\/(tags|heads)\//, '');
  if (/^v?\d+(\.\d+)+([-+][\w.-]+)?$/i.test(name)) return name;
  if (/^(release|rel|version)[-/_]?v?\d[\w.-]*$/i.test(name)) return name;
  return null;
}

export function splitRef(ref: unknown): { branch: string | null; tag: string | null } {
  const s = str(ref, 300);
  if (!s) return { branch: null, tag: null };
  if (s.startsWith('refs/tags/')) return { branch: null, tag: s.slice(10) };
  if (s.startsWith('refs/heads/')) return { branch: s.slice(11), tag: null };
  return { branch: s, tag: null };
}

/** Deterministic fake UUID for samples. */
export function fakeUuid(seed: string): string {
  const h = fakeHex(seed, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Deterministic fake hex string for samples. */
export function fakeHex(seed: string, len = 40): string {
  let out = '';
  let h = 2166136261;
  while (out.length < len) {
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
    h = Math.imul(h ^ out.length, 2246822519) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, len);
}

export const lower = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

/** Tags like `service:checkout` → ['checkout'] for the given keys. */
export function tagValues(tags: unknown[], keys = ['service', 'svc', 'app']): string[] {
  const out: string[] = [];
  const fromString = (t: string) => {
    const i = t.indexOf(':');
    if (i > 0 && keys.includes(t.slice(0, i).toLowerCase())) out.push(t.slice(i + 1).trim());
  };
  for (const t of tags) {
    if (typeof t === 'string') fromString(t);
    else if (isObj(t)) {
      const type = lower(t.type ?? t.key ?? t.name);
      const value = str(t.value, 200);
      if (value && keys.includes(type)) out.push(value);
      // Unleash "simple" tags carry the whole `service:checkout` string as their value.
      else if (value) fromString(value);
    }
  }
  return out.filter(Boolean);
}

/** Flattens tags to strings (`key:value` for objects). */
export function tagStrings(tags: unknown[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t === 'string' && t.trim()) out.push(t.trim().slice(0, 200));
    else if (isObj(t)) {
      const k = str(t.type ?? t.key ?? t.name, 100);
      const v = str(t.value, 200);
      if (k && v) out.push(`${k}:${v}`);
      else if (k) out.push(k);
    }
  }
  return out.slice(0, 50);
}

const ENV_WORD = /^(prod|production|prd|live|staging|stage|stg|preprod|uat|dev|development|qa|test|testing|sandbox|demo|canary)$/;

/** Environment word in a job, app or release name ("deploy-production", "checkout-staging"), or null. */
export function envInName(name: string | null | undefined): string | null {
  if (!name) return null;
  return name.toLowerCase().split(/[^a-z0-9]+/).find((w) => ENV_WORD.test(w)) ?? null;
}

/** A service-name hint from a deploy job or app name, without deploy and environment words ("deploy-checkout-prod" → "checkout"). */
export function nameHint(name: string | null | undefined): string | null {
  if (!name) return null;
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !ENV_WORD.test(w) && !/^(deploy|deployment|deploys|to|the|job|app|release)$/.test(w));
  return words.length ? words.join('-').slice(0, 200) : null;
}

/** Whether a CI job or pipeline name looks like a deployment ("deploy", "deploy-prod", "Deploy to staging"). */
export const isDeployName = (name: string | null | undefined): boolean => Boolean(name && /deploy/i.test(name) && !/undeploy/i.test(name));

/** Default-branch guess for providers whose payloads do not name the default branch. */
export const guessDefaultBranch = (branch: string | null): boolean | null => (branch ? ['main', 'master', 'trunk'].includes(branch) : null);

/** The first non-empty value among `keys` of a string map (build parameters, env vars, metadata). */
export function firstOf(map: Obj, keys: string[], max = 200): string | null {
  for (const k of keys) {
    const v = str(map[k], max);
    if (v) return v;
  }
  return null;
}
