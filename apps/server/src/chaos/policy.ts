import { DEFAULT_CHAOS_POLICY, type ChaosPolicy } from '../shared/chaos';
import { getSetting, setSetting, type Ctx } from '../engine/context';

const POLICY_KEY = 'chaos_policy';

export async function getChaosPolicy(ctx: Ctx): Promise<ChaosPolicy> {
  const s = await getSetting<Partial<ChaosPolicy> | null>(ctx.db, POLICY_KEY, null);
  return { ...DEFAULT_CHAOS_POLICY, ...(s ?? {}) };
}

export async function setChaosPolicy(ctx: Ctx, policy: ChaosPolicy): Promise<ChaosPolicy> {
  await setSetting(ctx.db, POLICY_KEY, policy);
  return getChaosPolicy(ctx);
}

/** A terminated instance never comes back, so the policy (or the server's operator) has to allow it first. */
export function terminateAllowed(policy: ChaosPolicy): boolean {
  return policy.allowTerminate || ['1', 'true', 'yes'].includes((process.env.OPSVORN_CHAOS_ALLOW_TERMINATE ?? '').trim().toLowerCase());
}
