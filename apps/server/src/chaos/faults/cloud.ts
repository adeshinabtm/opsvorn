// Kubernetes and AWS faults. Both need server-side credentials, so they only run inside the server
// (the bridge hands them the decrypted cluster token or cloud account).
import type { FaultType } from '../../shared/chaos';
import { chaosCloudApi, FIS_DONE_STATES, terminateAllowed } from '../cloud';
import { KubeClient, namespaceError } from '../k8s';
import { type ActiveFault, type FaultEnv, FaultError, num } from './types';

export interface K8sSpec {
  clusterId: string;
  namespace: string;
  selector: string;
  /** Pods or deployments picked by the plan (the blast radius). */
  names: string[];
}

export interface AwsSpec {
  accountId: string;
  region: string;
  instanceIds?: string[];
  templateId?: string;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const now = () => new Date().toISOString();

function serverOnly(env: FaultEnv): NonNullable<FaultEnv['bridge']> {
  if (!env.bridge) throw new FaultError('This fault needs server-side credentials and only runs inside the Vigil server');
  return env.bridge;
}

export async function k8sFault(env: FaultEnv, fault: FaultType, params: Record<string, unknown>, spec: K8sSpec): Promise<ActiveFault> {
  const bridge = serverOnly(env);
  const cluster = await bridge.cluster(spec.clusterId);
  const problem = namespaceError(spec.namespace, cluster.namespaces);
  if (problem) throw new FaultError(problem);
  const kube = new KubeClient(cluster);
  const ns = spec.namespace;
  const undoBase = { clusterId: spec.clusterId, namespace: ns };

  if (fault === 'k8s_pod_delete') {
    const limit = Math.min(clamp(Math.round(num(params, 'maxPods', 1)), 1, 50), spec.names.length || 1);
    const grace = clamp(Math.round(num(params, 'gracePeriodSec', 30)), 0, 600);
    const pods = (await kube.listPods(ns, spec.selector)).filter((p) => !p.terminating && p.phase === 'Running');
    // Prefer the pods the plan picked; replacements of earlier victims stand in for vanished ones.
    const ordered = [...pods.filter((p) => spec.names.includes(p.name)), ...pods.filter((p) => !spec.names.includes(p.name))];
    const victims = ordered.slice(0, limit);
    if (!victims.length) throw new FaultError(`No running pods match "${spec.selector}" in ${ns}`);
    const deleted: string[] = [];
    for (const p of victims) {
      await kube.deletePod(ns, p.name, grace);
      deleted.push(p.name);
      env.journal({
        id: `${env.stepId}:k8s:pods`,
        kind: 'k8s_pods_deleted',
        description: `Deleted pod${deleted.length > 1 ? 's' : ''} ${deleted.join(', ')} in ${ns}`,
        undo: { ...undoBase, pods: [...deleted] },
        status: 'irreversible',
      });
    }
    return { stats: () => ({ deleted: deleted.length, pods: deleted }), revert: async () => undefined };
  }

  if (fault === 'k8s_scale') {
    const replicas = clamp(Math.round(num(params, 'replicas', 1)), 0, 1000);
    if (!spec.names.length) throw new FaultError(`No deployments match "${spec.selector}" in ${ns}`);
    const scaled: Array<{ name: string; from: number; id: string; description: string }> = [];
    for (const name of spec.names) {
      const from = await kube.getReplicas(ns, name);
      const id = `${env.stepId}:k8s:scale:${name}`;
      const description = `Scaled deployment ${ns}/${name} from ${from} to ${replicas} replica${replicas === 1 ? '' : 's'}`;
      // Journal before the change so a crash right after it can still restore the old count.
      env.journal({ id, kind: 'k8s_scale', description, undo: { ...undoBase, name, replicas: from }, status: 'applied' });
      scaled.push({ name, from, id, description });
      await kube.scale(ns, name, replicas);
    }
    let reverted = false;
    return {
      stats: () => ({ deployments: scaled.length, replicas }),
      async revert() {
        if (reverted) return;
        const errors: string[] = [];
        for (const s of scaled) {
          try {
            await kube.scale(ns, s.name, s.from);
            env.journal({ id: s.id, kind: 'k8s_scale', description: s.description, undo: { ...undoBase, name: s.name, replicas: s.from }, status: 'reverted', revertedAt: now() });
          } catch (err) {
            const error = (err as Error).message;
            errors.push(error);
            env.journal({ id: s.id, kind: 'k8s_scale', description: s.description, undo: { ...undoBase, name: s.name, replicas: s.from }, status: 'revert_failed', error });
          }
        }
        if (errors.length) throw new Error(`Could not restore replicas: ${errors.join('; ')}`);
        reverted = true;
      },
    };
  }

  if (fault === 'k8s_rollout_restart') {
    if (!spec.names.length) throw new FaultError(`No deployments match "${spec.selector}" in ${ns}`);
    const restarted: string[] = [];
    for (const name of spec.names) {
      await kube.restart(ns, name);
      restarted.push(name);
    }
    env.journal({
      id: `${env.stepId}:k8s:restart`,
      kind: 'k8s_restart',
      description: `Restarted rollout of ${restarted.map((n) => `${ns}/${n}`).join(', ')}`,
      undo: { ...undoBase, deployments: restarted },
      status: 'irreversible',
    });
    return { stats: () => ({ restarted: restarted.length }), revert: async () => undefined };
  }
  throw new FaultError(`${fault} is not a Kubernetes fault`);
}

export async function awsFault(env: FaultEnv, fault: FaultType, spec: AwsSpec): Promise<ActiveFault> {
  const bridge = serverOnly(env);
  const api = chaosCloudApi().aws;
  const account = await bridge.awsAccount(spec.accountId);
  const { ctx } = bridge;
  const region = spec.region;
  const ids = spec.instanceIds ?? [];
  const undoBase = { accountId: spec.accountId, region };

  if (fault === 'aws_ec2_stop') {
    if (!ids.length) throw new FaultError('No instances match the target tags');
    const id = `${env.stepId}:aws:stop`;
    const description = `Stopped EC2 instance${ids.length > 1 ? 's' : ''} ${ids.join(', ')} in ${region}`;
    env.journal({ id, kind: 'aws_stopped', description, undo: { ...undoBase, instanceIds: ids }, status: 'applied' });
    await api.stopInstances(ctx, account, region, ids);
    let reverted = false;
    return {
      stats: () => ({ instances: ids.length }),
      async revert() {
        if (reverted) return;
        try {
          await api.startInstances(ctx, account, region, ids);
        } catch (err) {
          env.journal({ id, kind: 'aws_stopped', description, undo: { ...undoBase, instanceIds: ids }, status: 'revert_failed', error: (err as Error).message });
          throw err;
        }
        reverted = true;
        env.journal({ id, kind: 'aws_stopped', description, undo: { ...undoBase, instanceIds: ids }, status: 'reverted', revertedAt: now() });
      },
    };
  }

  if (fault === 'aws_ec2_reboot' || fault === 'aws_ec2_terminate') {
    if (!ids.length) throw new FaultError('No instances match the target tags');
    const terminate = fault === 'aws_ec2_terminate';
    if (terminate && !terminateAllowed()) throw new FaultError('EC2 terminate is disabled on this server (set VIGIL_CHAOS_ALLOW_TERMINATE=1 to allow it)');
    if (terminate) await api.terminateInstances(ctx, account, region, ids);
    else await api.rebootInstances(ctx, account, region, ids);
    env.journal({
      id: `${env.stepId}:aws:${terminate ? 'terminate' : 'reboot'}`,
      kind: terminate ? 'aws_terminated' : 'aws_rebooted',
      description: `${terminate ? 'Terminated' : 'Rebooted'} EC2 instance${ids.length > 1 ? 's' : ''} ${ids.join(', ')} in ${region}`,
      undo: { ...undoBase, instanceIds: ids },
      status: 'irreversible',
    });
    return { stats: () => ({ instances: ids.length }), revert: async () => undefined };
  }

  if (fault === 'aws_fis_experiment') {
    if (!spec.templateId) throw new FaultError('An FIS experiment template id is required');
    const token = `vigil-${env.runId}-${env.stepId}`.slice(0, 64);
    let exp = await api.startFisExperiment(ctx, account, region, spec.templateId, token);
    const id = `${env.stepId}:aws:fis`;
    const description = `Started AWS FIS experiment ${exp.experimentId} from template ${spec.templateId} in ${region}`;
    const undo = { ...undoBase, experimentId: exp.experimentId, templateId: spec.templateId };
    env.journal({ id, kind: 'aws_fis', description, undo, status: 'applied' });
    let done = false;
    return {
      stats: () => ({ experimentId: exp.experimentId, state: exp.state }),
      async poll() {
        if (done) return;
        exp = await api.getFisExperiment(ctx, account, region, exp.experimentId);
        if (!FIS_DONE_STATES.includes(exp.state)) return;
        done = true;
        env.journal({ id, kind: 'aws_fis', description, undo, status: 'reverted', revertedAt: now() });
        if (exp.state === 'failed') throw new FaultError(`FIS experiment ${exp.experimentId} failed${exp.reason ? `: ${exp.reason}` : ''}`);
      },
      async revert() {
        if (done) return;
        try {
          exp = await api.stopFisExperiment(ctx, account, region, exp.experimentId);
        } catch (err) {
          env.journal({ id, kind: 'aws_fis', description, undo, status: 'revert_failed', error: (err as Error).message });
          throw err;
        }
        done = true;
        env.journal({ id, kind: 'aws_fis', description, undo, status: 'reverted', revertedAt: now() });
      },
    };
  }
  throw new FaultError(`${fault} is not an AWS fault`);
}
