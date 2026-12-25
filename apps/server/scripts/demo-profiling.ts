/**
 * Continuous profiles for the demo: three of Acme Shop's services run the profiler simulator's
 * programs (profiling-sim.ts) on their own pods, versions and deploys, and send what their
 * profilers send:
 *
 *   web-frontend  Node    pprof (POST /v1/profiles)      1.42.1 → 1.43.0 (the shop's frontend deploy)
 *   order-worker  Java    pprof (POST /v1/profiles)      2.14.3 → 2.15.0 (deployed with checkout)
 *   search        Python  Pyroscope (POST /ingest)       0.19.4, no deploy
 *
 * The new versions change the code the profiles see (more CPU, allocations and heap), so version
 * compare, the timeline and the diff flame graph have something to find. Every profile carries the
 * pod's Kubernetes tags. The history is decoded the way the intake decodes it and written to the
 * store; live minutes go through the HTTP intake.
 */
import type { Ctx } from '../src/engine/context';
import { CLUSTER, createShop, type Service } from './demo-shop';
import { createProfilingSim, type ProfilingSim, type SimHostOption, type SimModel, type SimPost } from './profiling-sim';

export interface DemoProfilesOptions {
  ctx: Ctx;
  /** Demo start: the shop's deploys are relative to it. */
  start: number;
  /** Ingest key the live uploads authenticate with. */
  token: string;
  /** POSTs an upload to Opsvorn. */
  post: SimPost;
  /** Hours of history (default 6: both deploys fall inside it). */
  hours?: number;
  /** Problems with live uploads. */
  log?: (message: string) => void;
}

export interface DemoProfiles {
  /** Builds the history (ending now) and resolves with a summary line. */
  backfill(): Promise<string>;
  /** Uploads each finished minute through the intake until stop(). */
  startLive(): void;
  stop(): void;
}

export function createDemoProfiles(opts: DemoProfilesOptions): DemoProfiles {
  const shop = createShop(opts.start);
  const hours = opts.hours ?? 6;
  const hostsOf = (s: Service): SimHostOption[] => {
    // The shop deploys a service on all its pods at once (see Shop.versionAt).
    const deployAt = s.versions[1]?.[0] ?? Infinity;
    return s.pods.map((p) => ({
      name: p.host.name,
      az: p.host.zone,
      deployAt,
      tags: { pod_name: p.name, kube_cluster_name: CLUSTER, kube_namespace: 'shop' },
    }));
  };
  const versionsOf = (s: Service): [string, string] => [s.versions[0]![1], (s.versions[1] ?? s.versions[0]!)[1]];
  const programs: Array<[SimModel, Service]> = [
    ['frontend', shop.services.frontend],
    ['order-worker', shop.services.worker],
    ['search', shop.services.search],
  ];
  let sim: ProfilingSim | null = null;
  let stopped = false;

  return {
    async backfill() {
      // Created now rather than at the demo start: the history ends where the live feed begins.
      sim = createProfilingSim({
        hours: Math.min(24, Math.max(1, hours)),
        seed: 42,
        traces: false,
        services: programs.map(([model, s]) => ({ model, name: s.name, versions: versionsOf(s), hosts: hostsOf(s) })),
      });
      const stats = await sim.seedHistory(opts.ctx);
      const names = sim.services.map((s) => s.name);
      return `Continuous profiles: ${sim.hours} h from ${names.slice(0, -1).join(', ')} and ${names.at(-1)} (${stats.uploads.toLocaleString('en-US')} uploads, ${stats.profiles.toLocaleString('en-US')} profiles) in ${(stats.ms / 1000).toFixed(1)} s`;
    },
    startLive() {
      if (!sim || stopped) return;
      sim.startLive({ ctx: opts.ctx, token: opts.token, post: opts.post, warn: opts.log });
    },
    stop() {
      stopped = true;
      sim?.stop();
    },
  };
}
