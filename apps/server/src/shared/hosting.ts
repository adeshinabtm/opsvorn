export type BillingCycle = 'annual' | 'monthly';

// Internal reference cents per month, checked 2026-12-21. See deploy/hosted/README.md for sources.
export const hostedRates = [
  { id: 'seats', name: 'On-call & incidents', unit: 'user', annual: 2100, monthly: 2500 },
  { id: 'hosts', name: 'Infrastructure', unit: 'host', annual: 1500, monthly: 1800 },
  { id: 'logs', name: 'Log ingestion', unit: 'GB', annual: 10, monthly: 10 },
  { id: 'apm', name: 'APM & traces', unit: 'APM host', annual: 3100, monthly: 3600 },
  { id: 'metrics', name: 'Custom metrics', unit: '100 metrics', annual: 500, monthly: 500 },
  { id: 'api', name: 'Synthetic API tests', unit: '10,000 runs', annual: 500, monthly: 600 },
  { id: 'browser', name: 'Browser tests', unit: '1,000 runs', annual: 1200, monthly: 1500 },
] as const;
export type RateId = (typeof hostedRates)[number]['id'];
export type Quantities = Record<RateId, number>;
export const starterQuantities: Quantities = { seats: 1, hosts: 0, logs: 0, apm: 0, metrics: 0, api: 0, browser: 0 };
export const discountPercent = 39;

export interface HostedPlan {
  tier: 'free' | 'team';
  cycle: BillingCycle;
  quantities: Quantities;
}

export const freePlan: HostedPlan = { tier: 'free', cycle: 'monthly', quantities: { ...starterQuantities, hosts: 1, logs: 1 } };

// Calculate in hundredths of a cent, rounding only the final estimate. Ingestion is sub-cent.
export function priceEstimate({ tier, cycle, quantities }: HostedPlan) {
  if (tier === 'free') return { referenceCents: 0, monthlyCents: 0, termCents: 0 };
  const reference = hostedRates.reduce((sum, rate) => sum + rate[cycle] * quantities[rate.id], 0);
  const net = reference * (100 - discountPercent);
  return {
    referenceCents: reference,
    monthlyCents: Math.round(net / 100),
    termCents: Math.round(net * (cycle === 'annual' ? 12 : 1) / 100),
  };
}

export interface Organization extends HostedPlan {
  slug: string;
  estimate: ReturnType<typeof priceEstimate>;
  createdAt: string;
}

const reserved = new Set([
  'www', 'admin', 'administrator', 'accounts', 'app', 'api', 'auth', 'billing', 'assets', 'blog', 'cdn', 'cloud',
  'dashboard', 'demo', 'dev', 'docs', 'email', 'ftp', 'help', 'home', 'imap', 'ingest', 'internal', 'localhost',
  'login', 'mail', 'mx', 'opsvorn', 'portal', 'pricing', 'register', 'root', 'security', 'signup', 'smtp', 'sso',
  'staging', 'static', 'status', 'support', 'test', 'web', 'webmail', 'wildcard',
]);

export function slugError(slug: string): string | null {
  if (slug.length < 3 || slug.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug)) {
    return 'Use 3–48 lowercase letters, numbers or single hyphens. Start with a letter and end with a letter or number.';
  }
  return reserved.has(slug) ? 'That address is reserved. Choose another name.' : null;
}

export function workspaceOrigin(base: string, slug: string): string {
  const error = slugError(slug);
  if (error) throw new Error(error);
  const url = new URL(base);
  url.hostname = `${slug}.${url.hostname}`;
  return url.origin;
}
