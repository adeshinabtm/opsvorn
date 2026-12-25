// Platform drains (Heroku, Vercel, Netlify, Cloudflare): types shared by the server and the web UI.

export const DRAIN_PLATFORMS = ['heroku', 'vercel', 'netlify', 'cloudflare'] as const;
export type DrainPlatform = (typeof DRAIN_PLATFORMS)[number];

/** pending: nothing received yet; active: the last delivery was accepted; error: it was refused. */
export const DRAIN_STATUSES = ['pending', 'active', 'error'] as const;
export type DrainStatus = (typeof DRAIN_STATUSES)[number];

export interface DrainConfig {
  /** Service for logs, metrics and change events (default: the project/app/script name, else the drain name). */
  service: string | null;
  /** Environment (default: the platform's own, e.g. Vercel production/preview). */
  env: string | null;
  /** Derive request, latency, error and cache metrics from request logs. */
  derivedMetrics: boolean;
  /** Extra tags on everything the drain produces. */
  tags: Record<string, string>;
}

export const DEFAULT_DRAIN_CONFIG: DrainConfig = { service: null, env: null, derivedMetrics: true, tags: {} };

export interface DrainSecretField {
  key: string;
  label: string;
  help: string;
}

/** Optional secrets per platform. Stored sealed; the API only ever returns which ones are set. */
export const DRAIN_SECRET_FIELDS: Record<DrainPlatform, DrainSecretField[]> = {
  heroku: [
    { key: 'webhookSecret', label: 'Webhook secret', help: 'The signing secret `heroku webhooks:add` prints; verifies Heroku-Webhook-Hmac-SHA256 on /webhook deliveries.' },
    { key: 'authorization', label: 'Authorization header', help: 'Require this exact Authorization header (e.g. from https://user:pass@ in the drain URL).' },
  ],
  vercel: [
    { key: 'signingSecret', label: 'Signature verification secret', help: "The drain's secret; verifies the x-vercel-signature HMAC-SHA1 on log deliveries." },
    { key: 'verifyToken', label: 'Verification token', help: 'The x-vercel-verify value Vercel shows when you add the endpoint; returned on every response.' },
    { key: 'webhookSecret', label: 'Webhook secret', help: "The deployment webhook's secret; verifies x-vercel-signature on /webhook deliveries." },
    { key: 'authorization', label: 'Authorization header', help: "Require this exact Authorization header on log deliveries (add it under the drain's Custom Headers)." },
  ],
  netlify: [
    { key: 'jwsSecret', label: 'JWS secret', help: 'The JWS secret of the deploy notification; verifies the X-Webhook-Signature JWT on /webhook deliveries.' },
    { key: 'authorization', label: 'Authorization header', help: 'Require this exact Authorization header (set it in the log drain settings).' },
  ],
  cloudflare: [
    { key: 'authorization', label: 'Authorization header', help: 'Require this exact Authorization header (sent with header_Authorization=… in the destination URL).' },
  ],
};

/** Optional last path segment of a drain URL. Cloudflare uses it for the Logpush dataset. */
export const DRAIN_KINDS: Record<DrainPlatform, readonly string[]> = {
  heroku: ['logs', 'webhook'],
  vercel: ['logs', 'webhook'],
  netlify: ['logs', 'webhook'],
  cloudflare: ['http_requests', 'firewall_events', 'workers_trace_events', 'dns_logs'],
};

export interface DrainEvent {
  /** ISO time the delivery was received. */
  at: string;
  kind: string;
  status: number;
  logs: number;
  metrics: number;
  changes: number;
  rejected: number;
  bytes: number;
  error?: string | null;
}

/** A change event a drain produced (deploy, release, config change), for the drain's page. */
export interface DrainChange {
  /** ISO time of the change. */
  at: string;
  kind: string;
  title: string;
  service: string | null;
  env: string | null;
  version: string | null;
  url: string | null;
  alertType: string | null;
  /** Dedup key of the change event (redeliveries are listed once). */
  key?: string | null;
}

export interface DrainStats {
  deliveries: number;
  logs: number;
  metrics: number;
  changes: number;
  rejected: number;
  bytes: number;
  /** Deliveries refused (bad signature, unreadable payload, store unavailable). */
  failures: number;
  /** Most recent deliveries first (at most 20). */
  recent: DrainEvent[];
  /** Most recent change events first (at most 10). */
  recentChanges: DrainChange[];
}

export const EMPTY_DRAIN_STATS: DrainStats = { deliveries: 0, logs: 0, metrics: 0, changes: 0, rejected: 0, bytes: 0, failures: 0, recent: [], recentChanges: [] };

export interface Drain {
  id: string;
  platform: DrainPlatform;
  name: string;
  /** First characters of the URL token, to tell drains apart (the token itself is never stored). */
  tokenPrefix: string;
  /** The drain URL with the token elided, e.g. https://opsvorn.example.com/drains/heroku/vgd_ab12…. */
  urlHint: string;
  enabled: boolean;
  status: DrainStatus;
  lastError: string | null;
  lastReceivedAt: string | null;
  config: DrainConfig;
  /** Names of the secrets that are set (values are never returned). */
  secretFields: string[];
  stats: DrainStats;
  createdAt: string;
  updatedAt: string;
}

/** Returned once, on create and on token rotation. */
export interface DrainWithToken {
  drain: Drain;
  token: string;
  /** Full drain URL (contains the token). */
  url: string;
}

export interface DrainCreateInput {
  platform: DrainPlatform;
  name: string;
  enabled?: boolean;
  config?: Partial<DrainConfig>;
  /** Secret values; null or "" removes a secret on update. */
  secrets?: Record<string, string | null>;
}

export type DrainUpdateInput = Partial<Omit<DrainCreateInput, 'platform'>>;

export const DRAIN_TOKEN_PREFIX = 'vgd_';

/** Path of a drain endpoint (relative to the Opsvorn base URL). */
export function drainPath(platform: DrainPlatform, token: string, kind?: string | null): string {
  return `/drains/${platform}/${token}${kind ? `/${kind}` : ''}`;
}

/** Joins the base URL and a drain path. */
export function drainUrl(baseUrl: string, platform: DrainPlatform, token: string, kind?: string | null): string {
  return `${baseUrl.replace(/\/+$/, '')}${drainPath(platform, token, kind)}`;
}
