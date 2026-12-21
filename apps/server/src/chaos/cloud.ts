// The cloud seam for chaos faults. Vigil binds a real implementation at startup (see docs/chaos.md);
// tests bind a fake. Until something is bound, cloud faults fail with a clear message.
import type { Ctx } from '../engine/context';
import type { OpenCloudAccount } from '../telemetry/cloud/registry';

export interface Ec2Instance {
  instanceId: string;
  name?: string | null;
  /** pending | running | stopping | stopped | shutting-down | terminated */
  state: string;
  tags: Record<string, string>;
  az?: string | null;
}

export interface FisExperiment {
  experimentId: string;
  /** pending | initiating | running | completed | stopping | stopped | failed | cancelled */
  state: string;
  reason?: string | null;
}

export interface ChaosCloudApi {
  aws: {
    describeInstances(ctx: Ctx, account: OpenCloudAccount, region: string, tags: Record<string, string>): Promise<Ec2Instance[]>;
    stopInstances(ctx: Ctx, account: OpenCloudAccount, region: string, instanceIds: string[]): Promise<void>;
    startInstances(ctx: Ctx, account: OpenCloudAccount, region: string, instanceIds: string[]): Promise<void>;
    rebootInstances(ctx: Ctx, account: OpenCloudAccount, region: string, instanceIds: string[]): Promise<void>;
    terminateInstances(ctx: Ctx, account: OpenCloudAccount, region: string, instanceIds: string[]): Promise<void>;
    startFisExperiment(ctx: Ctx, account: OpenCloudAccount, region: string, templateId: string, clientToken: string): Promise<FisExperiment>;
    getFisExperiment(ctx: Ctx, account: OpenCloudAccount, region: string, experimentId: string): Promise<FisExperiment>;
    stopFisExperiment(ctx: Ctx, account: OpenCloudAccount, region: string, experimentId: string): Promise<FisExperiment>;
  };
}

let bound: ChaosCloudApi | null = null;

export function setChaosCloudApi(api: ChaosCloudApi | null): void {
  bound = api;
}

export function chaosCloudBound(): boolean {
  return bound !== null;
}

export function chaosCloudApi(): ChaosCloudApi {
  if (!bound) throw new Error('No cloud API is bound for chaos faults on this server, so AWS faults cannot run (see docs/chaos.md, "Cloud faults")');
  return bound;
}

/** EC2 terminate is off unless the server sets VIGIL_CHAOS_ALLOW_TERMINATE=1. */
export function terminateAllowed(): boolean {
  return ['1', 'true', 'yes'].includes((process.env.VIGIL_CHAOS_ALLOW_TERMINATE ?? '').trim().toLowerCase());
}

export const FIS_DONE_STATES = ['completed', 'stopped', 'failed', 'cancelled'];
