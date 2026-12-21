// Demo data for Cloud Security (CSPM). Four fixture clouds (AWS acme-prod, GCP acme-analytics, Azure
// acme-corp and the prod-eks cluster) go through the real collectors and rules over the fake cloud
// transport, twice: eight days ago as the clouds looked then, and now. In between a dozen findings
// were fixed, while the customer PII exports bucket went public (it pages Checkout) and the bastion's
// SSH opened to the world. Also: a month of score history, an accepted risk and a failed IaC gate.
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { postureAccounts, postureFindingEvents, postureFindings, postureIacScans, postureResources, postureTrend, services } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { applyPatch } from '../src/security/posture/baselines';
import { muteFindings } from '../src/security/posture/findings';
import { POSTURE_FIXTURES } from '../src/security/posture/fixtures';
import { DEMO_IAC_SOURCE, demoTerraformPlan } from '../src/security/posture/fixtures/iac';
import { runIacScan } from '../src/security/posture/iac';
import { postureOverview } from '../src/security/posture/inventory';
import { BUILTIN_BY_ID, loadCatalog } from '../src/security/posture/rules';
import { collectAccount, refreshScores, runScan } from '../src/security/posture/scan';
import { saveSettings } from '../src/security/posture/settings';
import type { CollectedResource } from '../src/security/posture/types';
import { utcDay } from '../src/security/posture/util';
import type { DemoSeed } from './demo-kit';

const DAY = 86_400_000;
/** The first scan ran this many days before the demo. */
const HISTORY_DAYS = 8;
/** Days of score history on the overview and compliance pages. */
const TREND_DAYS = 30;
const IAC_SCAN_NAME = 'acme/infrastructure#482';

type Config = Record<string, unknown>;
const list = (v: unknown): Config[] => (Array.isArray(v) ? (v as Config[]) : []);

const PAB_ON = { blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true };

interface Change {
  /** Resource name; security groups are listed as "name (sg-…)". */
  name: string;
  /** A rule that failed then: its failing patch applies unless `patch` is given; its resource type is matched. */
  rule?: string;
  type?: string;
  patch?: (config: Config, at: number) => Config;
}

/** How each fixture cloud differed at the first scan. */
const THEN: Record<string, Change[]> = {
  'aws:acme-prod': [
    // Fixed since.
    { name: 'db-sg', rule: 'aws-sg-db-ports-world', patch: (c) => ({ ingress: [...list(c.ingress), { protocol: 'tcp', fromPort: 5432, toPort: 5432, source: '0.0.0.0/0', world: true }] }) },
    { name: 'org-trail', rule: 'aws-cloudtrail-log-validation' },
    { name: 'orders-db', rule: 'aws-rds-backups' },
    { name: 'acme-checkout-receipts', rule: 'aws-s3-ssl-only' },
    { name: 'amelia.chen', rule: 'aws-iam-user-console-mfa' },
    { name: 'checkout-api-1', rule: 'aws-ec2-imdsv2' },
    // Broke since: the PII exports bucket was private and the bastion only took SSH from the VPN.
    {
      name: 'acme-customer-pii-exports',
      type: 'aws.s3.bucket',
      patch: () => ({ public: false, policyPublic: false, publicActions: [], publicAccessBlock: PAB_ON, effectivePublicAccessBlock: PAB_ON }),
    },
    { name: 'bastion-sg', type: 'aws.ec2.security-group', patch: () => ({ ingress: [{ protocol: 'tcp', fromPort: 22, toPort: 22, source: '10.0.0.0/8', world: false }] }) },
  ],
  'gcp:acme-analytics': [
    { name: 'acme-analytics-curated', rule: 'gcp-storage-public-access-prevention' },
    { name: 'allow-iap-ssh', rule: 'gcp-firewall-ssh-world' },
  ],
  'azure:acme-corp': [
    { name: 'acmecorpappdata', rule: 'az-storage-public-blob' },
    { name: 'nsg-app', rule: 'az-nsg-ssh-world' },
  ],
  'k8s:prod-eks': [
    {
      name: 'checkout/checkout-api',
      rule: 'k8s-privilege-escalation',
      patch: (c) => ({ containers: list(c.containers).map((x, i) => (i === 0 ? { ...x, allowPrivilegeEscalation: true } : x)) }),
    },
    { name: 'payments', rule: 'k8s-namespace-psa' },
  ],
};

/** The team that owns each fixture account. */
const OWNERS: Record<string, string> = {
  'aws:acme-prod': 'platform-team',
  'gcp:acme-analytics': 'data-platform',
  'azure:acme-corp': 'it-ops',
  'k8s:prod-eks': 'platform-team',
};

/** Findings accepted as risks (resource name, rule): muted for 90 days. */
const ACCEPTED: Array<{ resource: string; rule: string; reason: string }> = [
  { resource: 'bastion', rule: 'aws-ec2-public-ip', reason: 'The bastion is the SSH entry point; access is limited to the VPN and audited.' },
];

function asThen(fixture: string, r: CollectedResource, at: number): CollectedResource {
  for (const c of THEN[fixture] ?? []) {
    const rule = c.rule ? BUILTIN_BY_ID.get(c.rule) : undefined;
    if (r.type !== (c.type ?? rule?.resourceType) || (r.name !== c.name && !r.name.startsWith(`${c.name} (`))) continue;
    const failing = rule?.failPatch;
    const patch = c.patch ? c.patch(r.config, at) : typeof failing === 'function' ? failing(at) : (failing ?? {});
    return { ...r, config: applyPatch(r.config, patch) };
  }
  return r;
}

/** Deterministic noise in [-1, 1]: the history looks the same on every run. */
function noise(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

type TrendRow = typeof postureTrend.$inferSelect;
interface TrendPoint {
  score: number | null;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
  frameworks: Record<string, number | null>;
}

const clampScore = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;

function mix(a: TrendPoint, b: TrendPoint, f: number, day: string): TrendPoint {
  const count = (k: 'critical' | 'high' | 'medium' | 'low' | 'info') => Math.max(0, Math.round(a[k] + (b[k] - a[k]) * f + noise(`${day}:${k}`) * 1.2));
  const score = (x: number | null, y: number | null, k: string) => (x === null || y === null ? (y ?? x) : clampScore(x + (y - x) * f + noise(`${day}:${k}`) * 0.8));
  const frameworks: Record<string, number | null> = {};
  for (const k of new Set([...Object.keys(a.frameworks), ...Object.keys(b.frameworks)])) frameworks[k] = score(a.frameworks[k] ?? null, b.frameworks[k] ?? null, k);
  return { score: score(a.score, b.score, 'score'), critical: count('critical'), high: count('high'), medium: count('medium'), low: count('low'), info: count('info'), frameworks };
}

/** Fills the days the scans did not: a month ago things were worse, then improving up to the first scan and today. */
async function backfillTrend(ctx: Ctx, then: number, now: number): Promise<number> {
  const rows = await ctx.db.select().from(postureTrend).where(inArray(postureTrend.day, [utcDay(then), utcDay(now)]));
  const today = rows.find((r) => r.day === utcDay(now));
  if (!today) return 0;
  const mid = rows.find((r) => r.day === utcDay(then)) ?? today;
  const point = (r: TrendRow): TrendPoint => ({ score: r.score, critical: r.critical, high: r.high, medium: r.medium, low: r.low, info: r.info, frameworks: r.frameworks ?? {} });
  const b = point(today);
  const m = point(mid);
  const a: TrendPoint = {
    score: m.score === null ? null : clampScore(m.score - 9),
    critical: m.critical + 3,
    high: m.high + 6,
    medium: m.medium + 9,
    low: m.low + 2,
    info: m.info,
    frameworks: Object.fromEntries(Object.entries(m.frameworks).map(([k, v]) => [k, v === null ? null : clampScore(v - 8)])),
  };
  const values: Array<typeof postureTrend.$inferInsert> = [];
  for (let back = TREND_DAYS - 1; back >= 1; back--) {
    const day = utcDay(now - back * DAY);
    if (day === mid.day) continue;
    const p =
      back > HISTORY_DAYS ? mix(a, m, (TREND_DAYS - 1 - back) / (TREND_DAYS - 1 - HISTORY_DAYS), day) : mix(m, b, (HISTORY_DAYS - back) / HISTORY_DAYS, day);
    values.push({ day, ...p, updatedAt: new Date(Date.parse(`${day}T23:00:00Z`)) });
  }
  if (!values.length) return 0;
  return (await ctx.db.insert(postureTrend).values(values).onConflictDoNothing().returning({ day: postureTrend.day })).length;
}

/** The first scan's high and critical findings were handled back then: only what changed since alerts today. */
async function markHandled(ctx: Ctx, accountIds: string[], at: number, channels: number): Promise<void> {
  if (!accountIds.length) return;
  const rows = await ctx.db
    .update(postureFindings)
    .set({ alertedAt: new Date(at), alertKind: channels ? 'notify' : null })
    .where(
      and(
        inArray(postureFindings.accountId, accountIds),
        eq(postureFindings.status, 'fail'),
        isNull(postureFindings.resolvedAt),
        isNull(postureFindings.alertedAt),
        inArray(postureFindings.severity, ['critical', 'high']),
      ),
    )
    .returning({ id: postureFindings.id });
  if (!channels) return;
  const message = `Notified ${channels} channel${channels === 1 ? '' : 's'}`;
  for (let i = 0; i < rows.length; i += 300) {
    await ctx.db.insert(postureFindingEvents).values(rows.slice(i, i + 300).map((r) => ({ findingId: r.id, kind: 'notified', message, at: new Date(at) })));
  }
}

async function acceptRisks(ctx: Ctx, accountIds: string[], userId: string | null, now: number): Promise<number> {
  let muted = 0;
  for (const a of ACCEPTED) {
    const rows = await ctx.db
      .select({ id: postureFindings.id })
      .from(postureFindings)
      .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
      .where(
        and(
          inArray(postureFindings.accountId, accountIds),
          eq(postureResources.name, a.resource),
          eq(postureFindings.ruleId, a.rule),
          eq(postureFindings.status, 'fail'),
          isNull(postureFindings.resolvedAt),
          isNull(postureFindings.mutedAt),
        ),
      );
    if (rows.length) muted += (await muteFindings(ctx, rows.map((r) => r.id), { reason: a.reason, until: new Date(now + 90 * DAY) }, userId)).length;
  }
  return muted;
}

export interface SeedPostureOptions {
  /** Notification channels for new high and critical findings (the demo's ops webhook). */
  channelIds?: string[];
  /** Who ran the IaC scan. */
  userId?: string | null;
  /** Who accepted the muted risk (defaults to `userId`). */
  muteUserId?: string | null;
  now?: number;
  log?: (message: string) => void;
}

export interface PostureSeedSummary {
  accounts: number;
  resources: number;
  open: number;
  critical: number;
  /** Findings of the first scan resolved by today's. */
  fixed: number;
  /** Findings opened by today's scan. */
  opened: number;
  paged: Array<{ resource: string; service: string }>;
  muted: number;
  compliance: { min: number; max: number } | null;
  iac: { id: string; name: string; findings: number; passed: boolean } | null;
  trendDays: number;
  ms: number;
}

/** Adds the fixture accounts and scans them (then and now); safe to run again on the same database. */
export async function seedPosture(ctx: Ctx, opts: SeedPostureOptions = {}): Promise<PostureSeedSummary> {
  const started = Date.now();
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now();
  const then = now - HISTORY_DAYS * DAY;
  const channelIds = [...new Set((opts.channelIds ?? []).filter(Boolean))];

  await ctx.db
    .insert(postureAccounts)
    .values(
      POSTURE_FIXTURES.map((f) => ({
        key: `fixture:${f.name}`,
        kind: f.provider === 'kubernetes' ? 'kubernetes' : 'cloud',
        provider: f.provider,
        name: f.label,
        externalId: f.externalId,
        fixture: f.name,
        owner: OWNERS[f.name] ?? null,
        enabled: true,
      })),
    )
    .onConflictDoNothing();
  const accounts = await ctx.db
    .select()
    .from(postureAccounts)
    .where(inArray(postureAccounts.key, POSTURE_FIXTURES.map((f) => `fixture:${f.name}`)));
  const ids = accounts.map((a) => a.id);
  const fresh = accounts.filter((a) => !a.lastScanAt);
  if (channelIds.length) await saveSettings(ctx, { channelIds });

  // The first scan, as the clouds were then. Nothing pages: that was handled at the time.
  for (const account of fresh) {
    const fixture = account.fixture ?? '';
    const scan = await runScan(ctx, account.id, {
      trigger: 'demo',
      now: then,
      alerts: false,
      collect: async (row, at) => {
        const res = await collectAccount(ctx, row, at);
        return { ...res, resources: res.resources.map((r) => asThen(fixture, r, at)) };
      },
    });
    if (scan.status === 'error') log(`Cloud security demo: the first scan of ${account.name} failed: ${scan.errors[0]?.message ?? 'unknown error'}`);
  }
  await markHandled(
    ctx,
    fresh.map((a) => a.id),
    then,
    channelIds.length,
  );

  // Today's scan: what was fixed resolves, what broke opens and pages or notifies.
  let fixed = 0;
  let opened = 0;
  for (const account of fresh) {
    const scan = await runScan(ctx, account.id, { trigger: 'demo', now });
    if (scan.status === 'error') log(`Cloud security demo: the scan of ${account.name} failed: ${scan.errors[0]?.message ?? 'unknown error'}`);
    fixed += scan.resolvedFindings;
    opened += scan.newFindings;
  }

  const optional = async <T>(what: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      log(`Cloud security demo: ${what} failed: ${errorMessage(err)}`);
      return fallback;
    }
  };
  const muted = await optional('accepting risks', () => acceptRisks(ctx, ids, opts.muteUserId ?? opts.userId ?? null, now), 0);
  // Muted findings stop counting: refresh the cached account totals and today's score before the history is drawn from it.
  if (muted) await optional('refreshing scores', () => refreshScores(ctx), undefined);
  const trendDays = await optional('the score history', () => backfillTrend(ctx, then, now), 0);
  const catalog = await loadCatalog(ctx);
  const iac = await optional(
    'the IaC scan',
    async () => {
      const [existing] = await ctx.db.select().from(postureIacScans).where(eq(postureIacScans.name, IAC_SCAN_NAME)).limit(1);
      if (existing) return { id: existing.id, name: existing.name, findings: existing.findingCount, passed: existing.passed };
      const scan = await runIacScan(
        ctx,
        catalog,
        { name: IAC_SCAN_NAME, files: [{ path: 'plan.json', content: JSON.stringify(demoTerraformPlan()) }], failOn: 'high', source: DEMO_IAC_SOURCE },
        opts.userId ?? null,
      );
      return { id: scan.id, name: scan.name, findings: scan.findingCount, passed: scan.passed };
    },
    null,
  );

  const overview = await postureOverview(ctx, catalog);
  const paged = await ctx.db
    .select({ resource: postureResources.name, service: services.name })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(services, eq(services.id, postureFindings.alertServiceId))
    .where(and(inArray(postureFindings.accountId, ids), eq(postureFindings.alertKind, 'page'), isNull(postureFindings.resolvedAt)));
  const scores = overview.compliance.map((c) => c.score).filter((s): s is number => s !== null);
  return {
    accounts: accounts.length,
    resources: overview.resources,
    open: overview.openTotal,
    critical: overview.open.critical,
    fixed,
    opened,
    paged,
    muted,
    compliance: scores.length ? { min: Math.min(...scores), max: Math.max(...scores) } : null,
    iac,
    trendDays,
    ms: Date.now() - started,
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Startup banner lines (the demo indents them by two spaces). */
export function postureBanner(s: PostureSeedSummary): string[] {
  const owners = [...new Set(s.paged.map((p) => p.service))];
  const paged = s.paged.length ? `; ${s.paged.length} paged ${owners.join(', ')}` : '';
  const lines = [`Posture:      ${plural(s.accounts, 'cloud account')}, ${plural(s.open, 'open finding')} (${s.critical} critical)${paged} (/cloud-security)`];
  if (s.iac) lines.push(`              IaC gate: ${s.iac.name} ${s.iac.passed ? 'passed' : 'failed'} with ${plural(s.iac.findings, 'finding')} (/cloud-security/iac)`);
  return lines;
}

export const seed: DemoSeed = async (kit) => {
  try {
    const summary = await seedPosture(kit.ctx, {
      channelIds: [kit.story.opsChannelId],
      userId: kit.story.people.ada.id,
      muteUserId: kit.story.people.grace.id,
      log: kit.log,
    });
    return { lines: postureBanner(summary) };
  } catch (err) {
    kit.log(`Cloud security demo data failed: ${errorMessage(err)}`);
    return undefined;
  }
};
