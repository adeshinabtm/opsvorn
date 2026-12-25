// Config as code in the demo: the example repository (examples/opsvorn-config) is a directory source
// that Opsvorn syncs like a Git repository. Its history tells a short story:
//   3 days ago   the first sync fails: nobody set the CHECKOUT_API_URL variable yet;
//   6 min later  the variable is set and every resource is created (people, on-call, monitors, an SLO…);
//   yesterday    the health check moves to /api/health?deep=1, so one monitor is updated;
//   2 hours ago  a forced re-sync finds nothing to change.
// Just before the demo starts someone raises the latency monitor's critical threshold in the UI, so
// the Drift tab shows that monitor out of step with Git, field by field.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { gitopsBindings, gitopsPlans, gitopsSecrets, gitopsSources } from '../src/db/schema';
import type { DemoKit, DemoSeed } from './demo-kit';

type Json = Record<string, any>;

const EXAMPLES = fileURLToPath(new URL('../../../examples/opsvorn-config', import.meta.url));
const SOURCE_NAME = 'checkout-team';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface SyncResult {
  status: string;
  planId?: string;
  error?: string | null;
  summary?: Record<string, number>;
}

/** When each step of the story happened (ms). */
interface Story {
  secret: number;
  created: number;
  failed: number;
  applied: number;
  updated: number;
  noop: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const seed: DemoSeed = async (kit) => {
  if (!existsSync(EXAMPLES)) {
    kit.log(`Config as code demo skipped: ${EXAMPLES} does not exist`);
    return undefined;
  }
  const { api, ctx, shopUrl, story } = kit;
  const now = Date.now();
  const at: Story = {
    secret: now - 3 * DAY - 20 * MINUTE,
    created: now - 3 * DAY - 12 * MINUTE,
    failed: now - 3 * DAY - 6 * MINUTE,
    applied: now - 3 * DAY,
    updated: now - 26 * HOUR,
    noop: now - 2 * HOUR,
  };

  // The Slack webhook of the example channel is a stored secret; in the demo it posts to the fake shop.
  await api('POST', '/gitops/secrets', {
    name: 'slack',
    description: 'Incoming webhook of #checkout-alerts (the demo delivers it to the fake shop)',
    data: { webhookUrl: `${shopUrl}/hooks/gitops-slack` },
  });
  const config = (variables?: Record<string, string>) => ({ dir: EXAMPLES, ...(variables ? { variables } : {}) });
  const { source } = await api<{ source: Json }>('POST', '/gitops/sources', {
    name: SOURCE_NAME,
    type: 'directory',
    config: config(),
    autoApply: true,
    prune: true,
    pollMinutes: 5,
    notifyOnDrift: true,
    notifyChannelIds: [story.opsChannelId],
  });
  const sourceId = String(source.id);
  const sync = async () => (await api<{ result: SyncResult }>('POST', `/gitops/sources/${sourceId}/sync`, { force: true })).result;
  const history: Array<[SyncResult, number]> = [];
  history.push([await sync(), at.failed]);
  await api('PATCH', `/gitops/sources/${sourceId}`, { config: config({ CHECKOUT_API_URL: `${shopUrl}/api/health` }) });
  history.push([await sync(), at.applied]);
  await api('PATCH', `/gitops/sources/${sourceId}`, { config: config({ CHECKOUT_API_URL: `${shopUrl}/api/health?deep=1` }) });
  const update = await sync();
  history.push([update, at.updated]);
  history.push([await sync(), at.noop]);
  for (const [r] of history.slice(1)) {
    if (r.status !== 'applied' && r.status !== 'noop') kit.log(`Config as code demo: a sync of ${SOURCE_NAME} ended "${r.status}": ${r.error ?? ''}`);
  }

  try {
    await backdate(kit, sourceId, history, update.planId, at);
  } catch (err) {
    kit.log(`Config as code demo: could not backdate the sync history: ${message(err)}`);
  }
  try {
    await pageByWebhook(kit, sourceId);
  } catch (err) {
    kit.log(`Config as code demo: could not give the example people a pager webhook: ${message(err)}`);
  }
  let drifted: string | null = null;
  try {
    drifted = await editInUi(kit);
    if (drifted) await api('POST', '/gitops/drift/check', { sourceId });
  } catch (err) {
    kit.log(`Config as code demo: could not set up the drifted monitor: ${message(err)}`);
  }

  // The nightly export has already checked in today.
  for (const m of await api<Json[]>('GET', '/monitors')) {
    if (m.name !== 'Nightly order export' || typeof m.pushUrl !== 'string') continue;
    await kit.app?.inject({ method: 'GET', url: `${new URL(m.pushUrl).pathname}?msg=1,842+orders+exported&ms=41800` });
  }

  const managed = await ctx.db.select({ kind: gitopsBindings.kind }).from(gitopsBindings).where(eq(gitopsBindings.sourceId, sourceId));
  const lines = [`GitOps:       ${managed.length} resources from examples/opsvorn-config are managed as code (/config-as-code)`];
  if (drifted) lines.push(`              "${drifted}" has drifted from Git: its threshold was raised in the UI`);
  return { lines };
};

/** Moves the sync history, the bindings and the source back to when the story says they happened. */
async function backdate(kit: DemoKit, sourceId: string, history: Array<[SyncResult, number]>, updatePlanId: string | undefined, at: Story) {
  const { ctx } = kit;
  for (const [r, when] of history) {
    if (!r.planId) continue;
    const [plan] = await ctx.db.select({ createdAt: gitopsPlans.createdAt, appliedAt: gitopsPlans.appliedAt }).from(gitopsPlans).where(eq(gitopsPlans.id, r.planId));
    if (!plan) continue;
    // Keeps the real time the apply took.
    const appliedAt = plan.appliedAt ? new Date(when + Math.max(0, plan.appliedAt.getTime() - plan.createdAt.getTime())) : null;
    await ctx.db.update(gitopsPlans).set({ createdAt: new Date(when), appliedAt }).where(eq(gitopsPlans.id, r.planId));
  }
  await ctx.db.update(gitopsBindings).set({ createdAt: new Date(at.applied), appliedAt: new Date(at.applied) }).where(eq(gitopsBindings.sourceId, sourceId));
  if (updatePlanId) {
    const [plan] = await ctx.db.select({ changes: gitopsPlans.changes }).from(gitopsPlans).where(eq(gitopsPlans.id, updatePlanId));
    for (const c of plan?.changes ?? []) {
      if (c.action === 'noop' || typeof c.kind !== 'string' || typeof c.name !== 'string') continue;
      await ctx.db
        .update(gitopsBindings)
        .set({ appliedAt: new Date(at.updated) })
        .where(and(eq(gitopsBindings.kind, c.kind), eq(gitopsBindings.name, c.name)));
    }
  }
  await ctx.db
    .update(gitopsSources)
    .set({ createdAt: new Date(at.created), updatedAt: new Date(at.updated), lastSyncAt: new Date(at.noop) })
    .where(eq(gitopsSources.id, sourceId));
  await ctx.db.update(gitopsSecrets).set({ createdAt: new Date(at.secret), updatedAt: new Date(at.secret) }).where(eq(gitopsSecrets.name, 'slack'));
}

/** The example people are paged like the rest of the demo: by webhook to the fake shop, not by email. */
async function pageByWebhook(kit: DemoKit, sourceId: string) {
  const { api, ctx, shopUrl } = kit;
  const people = await ctx.db
    .select({ email: gitopsBindings.name, id: gitopsBindings.resourceId })
    .from(gitopsBindings)
    .where(and(eq(gitopsBindings.sourceId, sourceId), eq(gitopsBindings.kind, 'User')));
  for (const p of people) {
    for (const cm of await api<Json[]>('GET', `/users/${p.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const slug = p.email.split('@')[0]!.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const pager = await api<Json>('POST', `/users/${p.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${p.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
}

/** Someone edits a monitor that Git manages, outside of Git. Returns the monitor's name. */
async function editInUi(kit: DemoKit): Promise<string | null> {
  const { api, ctx } = kit;
  const monitorId = async (name: string) =>
    (await ctx.db.select({ id: gitopsBindings.resourceId }).from(gitopsBindings).where(and(eq(gitopsBindings.kind, 'Monitor'), eq(gitopsBindings.name, name))))[0]?.id;
  const latency = await monitorId('checkout-api-latency');
  if (latency) {
    const m = await api<Json>('GET', `/monitors/${latency}`);
    const thresholds = { ...(m.config?.thresholds ?? {}), critical: 3000 };
    await api('PATCH', `/monitors/${latency}`, { config: { ...m.config, thresholds } });
    return String(m.name);
  }
  // The APM monitor type may be missing from a trimmed-down build: drift the uptime check instead.
  const uptime = await monitorId('checkout-api-uptime');
  if (!uptime) return null;
  const m = await api<Json>('PATCH', `/monitors/${uptime}`, { failureThreshold: 3 });
  return String(m.name);
}
