// Demo data for rightsizing: the Acme shop's prod cluster (synthetic, see
// src/telemetry/optimization/synthetic.ts), 14 workloads and 14 nodes with 14 days of usage:
//   - checkout requests 4x the CPU it uses: the top saving (about $1,840/mo at the billed price);
//   - payments was OOM-killed 3 times in 7 days: raise its memory (high risk), with a draft PR;
//   - search was right-sized 3 days ago (kubectl) and verified ok 24 hours later;
//   - the storefront runs 12 replicas where 7 hold its peak, and cart's HPA targets 50% CPU;
//   - the ledger export worker has idled for 9 days, and the nightly reindex over-asks memory;
//   - the spot batch pool is 31% packed with two idle nodes;
//   - the agent DaemonSet was right-sized 2 hours ago and is being watched;
//   - policies: data stores are left alone, search batch jobs use cost mode, shop has an auto-apply dry run;
//   - a repository snapshot (acme/deploy) so pull requests edit real manifests and Helm values.
// The synthetic fleet stays installed while the demo runs: scheduled runs and verification read it.
import type { Ctx } from '../src/engine/context';
import { eq } from 'drizzle-orm';
import { formatCost } from '../src/shared/cost';
import type { OptPolicyInput, OptRun } from '../src/shared/optimization';
import { rightsizingPolicies, rightsizingRecommendations } from '../src/db/schema';
import { applyRecommendation, pullRequestFor } from '../src/telemetry/optimization/apply';
import { runRightsizing } from '../src/telemetry/optimization/engine';
import { installSyntheticFleets } from '../src/telemetry/optimization/overlay';
import { policyValues } from '../src/telemetry/optimization/policies';
import { createSnapshot } from '../src/telemetry/optimization/snapshots';
import { overview, saveSettings } from '../src/telemetry/optimization/store';
import { SHOP_CLUSTER, shopFleet } from '../src/telemetry/optimization/synthetic';
import { verifyChange } from '../src/telemetry/optimization/verify';
import type { DemoSeed } from './demo-kit';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface RightsizingSeedOptions {
  ctx: Ctx;
  /** Who applied the changes (a user id); null leaves them unattributed. */
  userId?: string | null;
  userName?: string | null;
  /** Channels told about regressions of applied changes. */
  channelIds?: string[];
  now?: number;
  log?: (message: string) => void;
}

export interface RightsizingSeedResult {
  workloads: number;
  nodes: number;
  /** Open recommendations' monthly savings. */
  savings: number;
  /** Monthly savings of idle and consolidatable nodes. */
  nodeSavings: number;
  currency: string;
  idleNodes: number;
  run: OptRun;
  /** Puts the sources back as they were before the fleet was installed. */
  restore: () => void;
  ms: number;
}

const DEPLOY_REPO = [
  {
    path: 'k8s/shop/payments.yaml',
    content: `# Payments API: PCI scope, keep two pods per zone.
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payments
  namespace: shop
  labels:
    app: payments
    latency-sensitive: "true"
spec:
  replicas: 4
  selector:
    matchLabels:
      app: payments
  template:
    metadata:
      labels:
        app: payments
    spec:
      containers:
        - name: payments
          image: ghcr.io/acme/payments:5.2.0
          ports:
            - containerPort: 8080
          resources:
            requests:
              cpu: 500m
              memory: 512Mi # sized before the card vault moved in-process
            limits:
              cpu: "1"
              memory: 512Mi
`,
  },
  {
    path: 'k8s/shop/checkout.yaml',
    content: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  namespace: shop
spec:
  replicas: 16
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      containers:
        - name: checkout
          image: ghcr.io/acme/checkout:2.14.1
          resources:
            requests:
              cpu: "8"
              memory: 8Gi
            limits:
              cpu: "8"
              memory: 8Gi
`,
  },
  {
    path: 'charts/web-frontend/values.yaml',
    content: `# Storefront (Next.js SSR)
replicaCount: 12

image:
  repository: ghcr.io/acme/web-frontend
  tag: 9.31.0

resources:
  requests:
    cpu: "1"
    memory: 1Gi
  limits:
    cpu: "2"
    memory: 1Gi

ingress:
  enabled: true
  host: shop.acme.test
`,
  },
  { path: 'README.md', content: '# acme/deploy\n\nKubernetes manifests and Helm values for the Acme shop.\n' },
];

async function recId(ctx: Ctx, namespace: string, name: string): Promise<string | null> {
  const rows = await ctx.db
    .select({ id: rightsizingRecommendations.id, namespace: rightsizingRecommendations.namespace, cluster: rightsizingRecommendations.cluster })
    .from(rightsizingRecommendations)
    .where(eq(rightsizingRecommendations.name, name));
  return rows.find((r) => r.namespace === namespace && r.cluster === SHOP_CLUSTER)?.id ?? null;
}

const NO_OVERRIDES = {
  mode: null,
  cpuPercentile: null,
  memoryPercentile: null,
  cpuHeadroomPct: null,
  memoryHeadroomPct: null,
  minCpu: null,
  minMemory: null,
  cpuLimitPolicy: null,
  cpuLimitRatio: null,
} as const;

const policy = (input: Partial<OptPolicyInput> & Pick<OptPolicyInput, 'name' | 'priority' | 'match'>, userId: string | null) => ({
  ...policyValues({ ...NO_OVERRIDES, enabled: true, exclude: false, autoApply: 'off', ...input }),
  createdBy: userId,
});

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Seeds the fleet, policies, a repository snapshot, three runs and the changes. */
export async function seedRightsizing(opts: RightsizingSeedOptions): Promise<RightsizingSeedResult> {
  const { ctx } = opts;
  const started = Date.now();
  const now = opts.now ?? started;
  const log = opts.log ?? (() => {});
  const userId = opts.userId ?? null;
  const userName = opts.userName ?? null;
  const fleet = shopFleet({ now });
  const restore = installSyntheticFleets([fleet]);
  try {
    if (opts.channelIds?.length) await saveSettings(ctx, { channelIds: opts.channelIds }, undefined, userId);
    await ctx.db.insert(rightsizingPolicies).values([
      policy({ name: 'Stateful data stores: hands off', priority: 10, match: { workloads: ['kafka', 'redis-*'] }, exclude: true }, userId),
      policy({ name: 'Search batch jobs: cost mode', priority: 40, match: { namespaces: ['search'] }, mode: 'cost' }, userId),
    ]);
    await createSnapshot(ctx, { kind: 'repo', name: 'acme/deploy@main', files: DEPLOY_REPO }, userId);

    // History: a run 6 days ago and one 3 days ago, when search was right-sized.
    await runRightsizing(ctx, { trigger: 'demo', now: now - 6 * DAY });
    const earlier = now - 3 * DAY;
    await runRightsizing(ctx, { trigger: 'demo', now: earlier });
    const search = await recId(ctx, 'shop', 'search');
    if (search) {
      try {
        const change = await applyRecommendation(ctx, search, { method: 'kubectl', note: 'Rolled out with search 7.0.3.', userId, userName, now: earlier + 20 * MINUTE });
        // From then on the fleet runs the new requests, and a day later the change verifies clean.
        const sw = fleet.workloads.find((w) => w.namespace === 'shop' && w.name === 'search');
        const after = change.containers[0]?.after;
        if (sw?.containers[0] && after) {
          sw.containers[0].requests = { ...after.requests };
          sw.containers[0].limits = { ...after.limits };
        }
        await verifyChange(ctx, change.id, Date.parse(change.appliedAt) + 24 * HOUR + MINUTE);
      } catch (err) {
        log(`Rightsizing demo: search change not applied: ${errText(err)}`);
      }
    }

    // Since yesterday the shop namespace records what auto-apply would do (a dry run).
    await ctx.db.insert(rightsizingPolicies).values(policy({ name: 'Shop: auto-apply dry run', priority: 50, match: { namespaces: ['shop'] }, autoApply: 'dry_run' }, userId));
    const run = await runRightsizing(ctx, { trigger: 'demo', now });

    // Today: the agent DaemonSet was right-sized 2 hours ago (being watched) and payments has a draft pull request.
    const agent = await recId(ctx, 'opsvorn', 'opsvorn-k8s-node');
    if (agent) {
      try {
        await applyRecommendation(ctx, agent, { method: 'helm', note: 'opsvorn-k8s chart values updated.', userId, userName, now: now - 2 * HOUR });
      } catch (err) {
        log(`Rightsizing demo: agent change not applied: ${errText(err)}`);
      }
    }
    const payments = await recId(ctx, 'shop', 'payments');
    if (payments) {
      try {
        await pullRequestFor(ctx, payments, { open: true, userId, now: now - 40 * MINUTE });
      } catch (err) {
        log(`Rightsizing demo: payments pull request not drafted: ${errText(err)}`);
      }
    }

    const ov = await overview(ctx);
    return {
      workloads: run.workloads,
      nodes: run.nodes,
      savings: ov.potentialSavings,
      nodeSavings: ov.nodeSavings,
      currency: ov.currency,
      idleNodes: ov.idleNodes,
      run,
      restore,
      ms: Date.now() - started,
    };
  } catch (err) {
    restore();
    throw err;
  }
}

/** Two banner lines (the caller indents the second one). */
export function describeRightsizingSeed(r: RightsizingSeedResult, url: string): [string, string] {
  return [
    `${formatCost(r.savings, r.currency)}/mo to save across ${r.workloads} workloads in ${SHOP_CLUSTER}, ${r.idleNodes} idle nodes (${url})`,
    'checkout over-requests CPU 4x, payments needs memory after 3 OOM kills, search verified after its resize',
  ];
}

export const seed: DemoSeed = async (kit) => {
  const ada = kit.story.people.ada;
  const result = await seedRightsizing({ ctx: kit.ctx, userId: ada.id, userName: ada.name ?? 'Ada', channelIds: [kit.story.opsChannelId], log: kit.log });
  const [first, second] = describeRightsizingSeed(result, `${kit.baseUrl}/optimization`);
  return { lines: [`Rightsizing:  ${first}`, `              ${second}`], stop: () => result.restore() };
};
