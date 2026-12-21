// The recommender: container requests and limits from usage percentiles with OOM, throttling,
// restart and startup guardrails, plus workload actions, savings, risk and confidence. Pure.
import {
  type ContainerRecommendation,
  type CpuLimitPolicy,
  type CpuPercentile,
  displayCpu,
  displayMemory,
  type Guardrail,
  HOURS_PER_MONTH,
  labelMatches,
  MODE_DEFAULTS,
  type MemoryPercentile,
  type MoneyDelta,
  type OptMode,
  type OptPolicy,
  type OptRisk,
  type OptSettings,
  PERCENTILE_RANK,
  type Resources,
  type ResourceSpec,
  roundCpu,
  roundMemory,
  type ScalingSuggestion,
  type UsageSummary,
  type WorkloadAction,
} from '../../shared/optimization';
import { suggestScaling } from './scaling';
import { clamp01, distinctSteps, hourly, round, type Sample, splitStartup, sumByTime, summarize } from './stats';
import type { ContainerUsage, InvContainer, InvWorkload, WorkloadUsage } from './types';

const DAY = 86_400_000;
const GIB = 2 ** 30;

export interface RecommendConfig {
  mode: OptMode;
  cpuPercentile: CpuPercentile;
  memoryPercentile: MemoryPercentile;
  /** Fractions added on top of the percentile. */
  cpuHeadroom: number;
  memoryHeadroom: number;
  cpuLimitPolicy: CpuLimitPolicy;
  cpuLimitRatio: number;
  memoryLimitSafety: number;
  throttlingThreshold: number;
  startupMs: number;
  minCpu: number;
  minMemory: number;
  minChange: number;
  minDataDays: number;
  windowDays: number;
  latencySensitive: boolean;
}

export interface UnitPrice {
  /** Price of one vCPU-hour and one GiB-hour of requests. */
  cpuHour: number;
  gibHour: number;
  origin: 'bill' | 'list' | 'estimate' | 'custom';
}

const pick = <T extends string>(a: T, b: T) => (PERCENTILE_RANK[a as never] >= PERCENTILE_RANK[b as never] ? a : b);

/** Settings, then the mode, the latency label and the matching policy, in that order. */
export function resolveConfig(settings: OptSettings, policy: OptPolicy | null, labels: Record<string, string>): RecommendConfig {
  const mode = policy?.mode ?? settings.mode;
  const d = MODE_DEFAULTS[mode];
  const latencySensitive = labelMatches(labels, settings.latencyLabel);
  const cpuPercentile = policy?.cpuPercentile ?? (latencySensitive ? pick(d.cpuPercentile, settings.latencyCpuPercentile) : d.cpuPercentile);
  return {
    mode,
    cpuPercentile,
    memoryPercentile: policy?.memoryPercentile ?? d.memoryPercentile,
    cpuHeadroom: policy?.cpuHeadroomPct != null ? policy.cpuHeadroomPct / 100 : d.cpuHeadroom,
    memoryHeadroom: policy?.memoryHeadroomPct != null ? policy.memoryHeadroomPct / 100 : d.memoryHeadroom,
    cpuLimitPolicy: policy?.cpuLimitPolicy ?? settings.cpuLimitPolicy,
    cpuLimitRatio: policy?.cpuLimitRatio ?? settings.cpuLimitRatio,
    memoryLimitSafety: settings.memoryLimitSafetyPct / 100,
    throttlingThreshold: settings.throttlingThresholdPct / 100,
    startupMs: settings.startupMinutes * 60_000,
    minCpu: policy?.minCpu ?? settings.minCpu,
    minMemory: policy?.minMemory ?? settings.minMemory,
    minChange: settings.minChangePct / 100,
    minDataDays: settings.minDataDays,
    windowDays: settings.windowDays,
    latencySensitive,
  };
}

export interface WindowInfo {
  from: number;
  to: number;
  stepMs: number;
  /** Batch kinds only have pods while they run, so coverage is the share of the window spanned. */
  batch: boolean;
}

export interface ContainerResult {
  rec: ContainerRecommendation;
  dataDays: number;
  coverage: number;
  insufficient: boolean;
  /** Changes forced by OOM kills, restarts or throttling (made even with little data). */
  forced: boolean;
  /** Pooled steady-state CPU samples per time (sum over pods), for workload views. */
  cpuByTime: Sample[];
  memPeak: number | null;
}

const statOf = (s: UsageSummary, p: CpuPercentile | MemoryPercentile): number | null =>
  p === 'max' ? s.max : p === 'p90' ? s.p90 : p === 'p95' ? s.p95 : s.p99;

const changed = (cur: number | null, next: number | null, minChange: number) => {
  if (cur === next) return false;
  if (cur === null || next === null) return true;
  if (cur === 0) return next !== 0;
  return Math.abs(next - cur) / cur >= minChange;
};

const pct = (v: number) => `${Math.round(v * 100)}%`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One container: requests and limits from its usage, with every guardrail that applied. */
export function recommendContainer(container: InvContainer, usage: ContainerUsage | null, cfg: RecommendConfig, win: WindowInfo): ContainerResult {
  const current: ResourceSpec = { requests: { ...container.requests }, limits: { ...container.limits } };
  const guardrails: Guardrail[] = [];
  const pods = usage?.pods ?? [];
  const cpuSteady: Sample[] = [];
  const cpuStartup: Sample[] = [];
  const memSteady: Sample[] = [];
  const memAll: Sample[] = [];
  let startupExcluded = 0;
  let minT = Infinity;
  let maxT = -Infinity;
  for (const pod of pods) {
    const cpu = splitStartup(pod.cpu, pod.starts, cfg.startupMs, win.stepMs);
    const mem = splitStartup(pod.memory, pod.starts, cfg.startupMs, win.stepMs);
    cpuSteady.push(...cpu.steady);
    cpuStartup.push(...cpu.startup);
    memSteady.push(...mem.steady);
    memAll.push(...pod.memory);
    startupExcluded += cpu.startup.length;
    for (const [t] of pod.cpu) {
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
    }
    for (const [t] of pod.memory) {
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
    }
  }
  const windowMs = Math.max(win.stepMs, win.to - win.from);
  const dataDays = Number.isFinite(minT) ? round((maxT - minT + win.stepMs) / DAY, 1) : 0;
  const coverage = win.batch
    ? clamp01(dataDays / Math.max(1, windowMs / DAY))
    : clamp01(distinctSteps(pods.flatMap((p) => p.cpu), win.stepMs) / Math.max(1, Math.round(windowMs / win.stepMs)));
  const cpu = summarize(cpuSteady.map((s) => s[1]), coverage);
  const memory = summarize(memSteady.map((s) => s[1]), coverage);
  const memPeak = memAll.length ? Math.max(...memAll.map((s) => s[1])) : null;
  const startupPeak = cpuStartup.length ? Math.max(...cpuStartup.map((s) => s[1])) : null;
  if (startupExcluded && startupPeak !== null && cpu.p95 !== null && startupPeak > cpu.p95 * 1.5) {
    guardrails.push({
      kind: 'startup',
      resource: 'cpu',
      message: `Left out ${plural(startupExcluded, 'sample')} from the first ${Math.round(cfg.startupMs / 60_000)} minutes after starts (bursts up to ${displayCpu(startupPeak)}).`,
    });
  }

  const ooms = usage?.oomTimes.length ?? 0;
  const restarts = Math.max(0, (usage?.restartTimes.length ?? 0) - ooms);
  const throttling = usage?.throttling ?? null;
  const throttled = throttling !== null && throttling > cfg.throttlingThreshold;
  const insufficient = dataDays < cfg.minDataDays || cpu.samples === 0;
  if (insufficient) {
    guardrails.push({
      kind: 'data',
      resource: null,
      message: `Only ${dataDays} days of usage data; ${cfg.minDataDays} are needed before requests are lowered.`,
    });
  }

  // CPU request
  let cpuReq = current.requests.cpu;
  let cpuLim = current.limits.cpu;
  let cpuForced = false;
  const cpuBase = statOf(cpu, cfg.cpuPercentile);
  if (cpuBase !== null) {
    let next = cpuBase * (1 + cfg.cpuHeadroom);
    if (throttled) {
      const bump = (current.requests.cpu ?? 0) * (1 + Math.min(0.5, throttling!));
      const clipped = (cpu.p99 ?? cpuBase) * (1 + cfg.cpuHeadroom);
      next = Math.max(next, clipped, bump);
      cpuForced = true;
      guardrails.push({
        kind: 'throttling',
        resource: 'cpu',
        message: `Throttled in ${pct(throttling!)} of CPU periods (threshold ${pct(cfg.throttlingThreshold)}): CPU is not lowered and the limit is raised.`,
      });
    }
    if (next < cfg.minCpu) {
      next = cfg.minCpu;
      guardrails.push({ kind: 'minimum', resource: 'cpu', message: `Raised to the ${displayCpu(cfg.minCpu)} CPU minimum.` });
    }
    cpuReq = roundCpu(next);
  }

  // CPU limit
  if (cpuReq !== null) {
    if (cfg.cpuLimitPolicy === 'none') cpuLim = null;
    else if (cfg.cpuLimitPolicy === 'ratio') {
      let lim = cpuReq * cfg.cpuLimitRatio;
      if (startupPeak !== null && startupPeak > lim) {
        lim = Math.min(startupPeak, cpuReq * 4);
        guardrails.push({ kind: 'startup', resource: 'cpu', message: `CPU limit leaves room for the ${displayCpu(startupPeak)} startup burst.` });
      }
      if (throttled && current.limits.cpu !== null) lim = Math.max(lim, current.limits.cpu * (1 + Math.min(1, throttling! * 2)));
      cpuLim = roundCpu(lim);
    } else if (current.limits.cpu !== null) {
      let lim = current.limits.cpu;
      if (throttled) lim = lim * (1 + Math.min(1, throttling! * 2));
      if (lim < cpuReq) {
        lim = cpuReq;
        guardrails.push({ kind: 'limit', resource: 'cpu', message: 'CPU limit raised to the new request.' });
      }
      cpuLim = roundCpu(lim);
    }
  }

  // Memory request and limit
  let memReq = current.requests.memory;
  let memLim = current.limits.memory;
  let memForced = false;
  const memBase = statOf(memory, cfg.memoryPercentile);
  if (memBase !== null) {
    let next = memBase * (1 + cfg.memoryHeadroom);
    if (ooms > 0) {
      const ceiling = Math.max(current.limits.memory ?? 0, memPeak ?? 0, current.requests.memory ?? 0);
      const bump = 1.2 + 0.1 * Math.min(ooms - 1, 3);
      next = Math.max(next, ceiling * bump);
      memForced = true;
      guardrails.push({
        kind: 'oom',
        resource: 'memory',
        message: `${plural(ooms, 'OOM kill')} at ${displayMemory(ceiling)}: memory raised ${Math.round((bump - 1) * 100)}% above the level where it was killed.`,
      });
    } else if (restarts >= 3 && current.requests.memory !== null && next < current.requests.memory) {
      next = current.requests.memory;
      memForced = true;
      guardrails.push({ kind: 'restarts', resource: 'memory', message: `${plural(restarts, 'restart')} in the window: memory is not lowered.` });
    }
    if (next < cfg.minMemory) {
      next = cfg.minMemory;
      guardrails.push({ kind: 'minimum', resource: 'memory', message: `Raised to the ${displayMemory(cfg.minMemory)} memory minimum.` });
    }
    memReq = roundMemory(next);
    const peak = memPeak ?? 0;
    // The limit only needs room above the observed peak; a container killed at its limit also gets room above the request.
    let lim = Math.max(peak * (1 + cfg.memoryLimitSafety), memReq);
    if (ooms > 0) lim = Math.max(lim, memReq * (1 + cfg.memoryLimitSafety));
    if (peak * (1 + cfg.memoryLimitSafety) > memReq) {
      guardrails.push({
        kind: 'peak',
        resource: 'memory',
        message: `Memory limit kept ${pct(cfg.memoryLimitSafety)} above the observed peak of ${displayMemory(peak)}.`,
      });
    }
    memLim = roundMemory(lim);
  }

  // Insufficient data: only the changes the guardrails force.
  if (insufficient) {
    if (!cpuForced) {
      cpuReq = current.requests.cpu;
      cpuLim = current.limits.cpu;
    }
    if (!memForced) {
      memReq = current.requests.memory;
      memLim = current.limits.memory;
    }
  }

  // Skip small changes so recommendations don't churn.
  if (!cpuForced && !changed(current.requests.cpu, cpuReq, cfg.minChange) && !changed(current.limits.cpu, cpuLim, cfg.minChange)) {
    cpuReq = current.requests.cpu;
    cpuLim = current.limits.cpu;
  }
  if (!memForced && !changed(current.requests.memory, memReq, cfg.minChange) && !changed(current.limits.memory, memLim, cfg.minChange)) {
    memReq = current.requests.memory;
    memLim = current.limits.memory;
  }
  // Never recommend a request above its limit.
  if (cpuReq !== null && cpuLim !== null && cpuLim < cpuReq) cpuLim = cpuReq;
  if (memReq !== null && memLim !== null && memLim < memReq) memLim = memReq;

  const rec: ContainerRecommendation = {
    name: container.name,
    image: container.image,
    current,
    recommended: { requests: { cpu: cpuReq, memory: memReq }, limits: { cpu: cpuLim, memory: memLim } },
    usage: { cpu, memory },
    throttling,
    ooms,
    restarts,
    startupExcluded,
    guardrails,
  };
  return {
    rec,
    dataDays,
    coverage,
    insufficient,
    forced: cpuForced || memForced,
    cpuByTime: sumByTime(pods.map((p) => p.cpu)),
    memPeak,
  };
}

/** Monthly price of one pod's requests. */
export function podMonthly(requests: Resources[], price: UnitPrice): number {
  let hourlyCost = 0;
  for (const r of requests) hourlyCost += (r.cpu ?? 0) * price.cpuHour + ((r.memory ?? 0) / GIB) * price.gibHour;
  return hourlyCost * HOURS_PER_MONTH;
}

export interface WorkloadDraft {
  action: WorkloadAction;
  containers: ContainerRecommendation[];
  scaling: ScalingSuggestion | null;
  idle: { days: number; message: string } | null;
  cost: MoneyDelta;
  risk: OptRisk;
  riskReasons: string[];
  confidence: number;
  summary: string;
  dataDays: number;
  efficiency: number | null;
  sparkline: number[];
  replicas: { current: number | null; recommended: number | null };
}

export interface IdleConfig {
  idleCpuCores: number;
  idleDays: number;
}

const RISK_ORDER: OptRisk[] = ['low', 'medium', 'high'];
const maxRisk = (a: OptRisk, b: OptRisk) => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

const isBatch = (kind: string) => kind === 'CronJob' || kind === 'Job';

/** Days at the end of the window in which per-pod CPU stayed under the idle threshold. */
export function trailingIdleDays(cpuByTime: Sample[], replicas: Sample[], threshold: number, to: number, stepMs: number): number {
  if (!cpuByTime.length) return 0;
  const pods = new Map(replicas.map(([t, v]) => [t, v]));
  const last = cpuByTime[cpuByTime.length - 1]![0];
  // Data that stops well before the end of the window says nothing about the recent days.
  if (to - (last + stepMs) > 2 * stepMs + 3_600_000) return 0;
  let since = last + stepMs;
  for (let i = cpuByTime.length - 1; i >= 0; i--) {
    const [t, v] = cpuByTime[i]!;
    const n = Math.max(1, pods.get(t) ?? 1);
    if (v / n >= threshold) break;
    since = t;
  }
  return round((last + stepMs - since) / DAY, 1);
}

function averageReplicas(kind: string, replicas: Sample[], declared: number | null, win: WindowInfo): number | null {
  if (!replicas.length) return declared;
  if (isBatch(kind)) {
    const podMs = replicas.reduce((s, [, v]) => s + v * win.stepMs, 0);
    return podMs / Math.max(win.stepMs, win.to - win.from);
  }
  return replicas.reduce((s, [, v]) => s + v, 0) / replicas.length;
}

/** A whole workload: its containers, replicas or HPA, idle state, savings, risk and summary. */
export function recommendWorkload(
  workload: InvWorkload,
  usage: WorkloadUsage | null,
  cfg: RecommendConfig,
  win: WindowInfo,
  price: UnitPrice,
  idleCfg: IdleConfig,
): WorkloadDraft {
  const results = workload.containers.map((c) =>
    recommendContainer(
      c,
      usage?.containers.find((u) => u.name === c.name) ?? null,
      cfg,
      win,
    ),
  );
  const containers = results.map((r) => r.rec);
  const dataDays = results.length ? Math.max(...results.map((r) => r.dataDays)) : 0;
  const coverage = results.length ? results.reduce((s, r) => s + r.coverage, 0) / results.length : 0;
  const insufficient = results.every((r) => r.insufficient);
  const forced = results.some((r) => r.forced);
  const replicaSeries = usage?.replicas ?? [];
  const replicasNow = averageReplicas(workload.kind, replicaSeries, workload.replicas, win);
  const cpuByTime = sumByTime(results.map((r) => r.cpuByTime));
  const podsAt = new Map(replicaSeries);
  const perPodCpu = cpuByTime.map(([t, v]): Sample => [t, v / Math.max(1, podsAt.get(t) ?? replicasNow ?? 1)]);
  const podSummary = summarize(perPodCpu.map((s) => s[1]), coverage);
  const totalSummary = summarize(cpuByTime.map((s) => s[1]), coverage);

  const curReq = containers.map((c) => c.current.requests);
  const recReq = containers.map((c) => c.recommended.requests);
  const perPodCpuReq = (rs: Resources[]) => (rs.some((r) => r.cpu !== null) ? rs.reduce((s, r) => s + (r.cpu ?? 0), 0) : null);

  const riskReasons: string[] = [];
  let risk: OptRisk = 'low';
  const addRisk = (level: OptRisk, reason: string) => {
    risk = maxRisk(risk, level);
    riskReasons.push(reason);
  };

  // Idle: near-zero CPU and no traffic for N days.
  let idle: WorkloadDraft['idle'] = null;
  if (!isBatch(workload.kind) && workload.kind !== 'DaemonSet' && !insufficient) {
    const days = trailingIdleDays(cpuByTime, replicaSeries, idleCfg.idleCpuCores, win.to, win.stepMs);
    const traffic = usage?.traffic ?? null;
    if (days >= idleCfg.idleDays && (traffic === null || traffic === 0)) {
      idle = {
        days,
        message: `Idle for ${days} days: CPU under ${displayCpu(idleCfg.idleCpuCores)} per pod${traffic === 0 ? ' and no requests' : ''}. Scale it to zero or delete it.`,
      };
    }
  }

  const scaling =
    idle || insufficient
      ? null
      : suggestScaling({
          kind: workload.kind,
          replicas: replicaSeries.map((s) => s[1]),
          replicasAvg: replicasNow,
          desiredReplicas: workload.replicas,
          hpa: workload.hpa,
          podCpuAvg: podSummary.avg,
          podCpuP95: podSummary.p95,
          totalCpuP95: totalSummary.p95,
          currentRequest: perPodCpuReq(curReq),
          recommendedRequest: perPodCpuReq(recReq),
        });

  const recReplicas = idle ? 0 : (scaling?.recommendedReplicas ?? replicasNow);
  const current = (replicasNow ?? 0) * podMonthly(curReq, price);
  const recommended = (recReplicas ?? 0) * podMonthly(idle ? curReq : recReq, price);
  const cost: MoneyDelta = { current: round(current), recommended: round(recommended), savings: round(current - recommended) };

  // Direction of each change
  let up = false;
  let down = false;
  for (const c of containers) {
    for (const k of ['cpu', 'memory'] as const) {
      const a = c.current.requests[k];
      const b = c.recommended.requests[k];
      if (a === b) continue;
      if (a === null || (b !== null && b > a)) up = true;
      else down = true;
    }
    for (const k of ['cpu', 'memory'] as const) {
      const a = c.current.limits[k];
      const b = c.recommended.limits[k];
      if (a === b) continue;
      if (a !== null && b !== null && b > a) up = true;
      else if (a !== null && b !== null && b < a) down = true;
    }
  }
  const replicaDown = scaling?.recommendedReplicas != null && replicasNow !== null && scaling.recommendedReplicas < replicasNow;
  let action: WorkloadAction;
  if (idle) action = 'idle';
  else if (insufficient && !forced) action = 'insufficient_data';
  else if (up && (down || replicaDown)) action = 'resize';
  else if (up) action = 'upsize';
  else if (down || replicaDown) action = 'downsize';
  else action = 'none';

  // Risk: for upsizes the danger of the current settings, for downsizes the danger of applying.
  for (const c of containers) {
    const tag = workload.containers.length > 1 ? `${c.name}: ` : '';
    if (c.ooms > 0) addRisk('high', `${tag}${plural(c.ooms, 'OOM kill')} in ${Math.max(1, Math.round(dataDays))} days`);
    if (c.throttling !== null && c.throttling > cfg.throttlingThreshold) {
      addRisk(c.throttling > cfg.throttlingThreshold * 2 ? 'high' : 'medium', `${tag}CPU throttled in ${pct(c.throttling)} of periods`);
    }
    if (c.restarts >= 3) addRisk('medium', `${tag}${plural(c.restarts, 'restart')} in the window`);
    const peak = c.usage.memory.max;
    if (!c.ooms && peak !== null && c.current.limits.memory && peak >= c.current.limits.memory * 0.9) {
      addRisk('medium', `${tag}memory peaked at ${pct(peak / c.current.limits.memory)} of its limit`);
    }
    if (c.current.requests.cpu === null && c.current.requests.memory === null && c.recommended.requests.cpu !== null) {
      addRisk('medium', `${tag}no requests set: scheduled blindly and evicted first`);
    }
    const memCut = c.current.requests.memory && c.recommended.requests.memory !== null ? 1 - c.recommended.requests.memory / c.current.requests.memory : 0;
    if (memCut > 0.5) addRisk(coverage < 0.6 ? 'high' : 'medium', `${tag}memory request cut by ${pct(memCut)}`);
    const cpuCut = c.current.requests.cpu && c.recommended.requests.cpu !== null ? 1 - c.recommended.requests.cpu / c.current.requests.cpu : 0;
    if (cpuCut > 0.75 && cfg.latencySensitive) addRisk('medium', `${tag}latency-sensitive and CPU cut by ${pct(cpuCut)}`);
  }
  if (replicaDown && (scaling?.recommendedReplicas ?? 0) < 3) addRisk('medium', `only ${scaling!.recommendedReplicas} replicas left`);
  if ((action === 'downsize' || action === 'resize') && coverage < 0.5) addRisk('medium', `usage data covers ${pct(coverage)} of the window`);

  const confidence = round(clamp01(0.6 * coverage + 0.4 * Math.min(1, dataDays / Math.max(1, cfg.windowDays))));

  // Efficiency: usage over requests, price weighted.
  let usedCost = 0;
  let reqCost = 0;
  for (const c of containers) {
    if (c.current.requests.cpu !== null && c.usage.cpu.avg !== null) {
      usedCost += c.usage.cpu.avg * price.cpuHour;
      reqCost += c.current.requests.cpu * price.cpuHour;
    }
    if (c.current.requests.memory !== null && c.usage.memory.avg !== null) {
      usedCost += (c.usage.memory.avg / GIB) * price.gibHour;
      reqCost += (c.current.requests.memory / GIB) * price.gibHour;
    }
  }
  const efficiency = reqCost > 0 ? round(usedCost / reqCost, 3) : null;

  const sparkline = hourly(perPodCpu, win.from, win.to, 4 * 3_600_000).map(([, avg]) => (avg === null ? 0 : round(avg, 4)));

  return {
    action,
    containers,
    scaling,
    idle,
    cost,
    risk,
    riskReasons,
    confidence,
    summary: summarize_(action, containers, cost, idle, scaling, replicasNow, dataDays, cfg),
    dataDays,
    efficiency,
    sparkline,
    replicas: { current: replicasNow === null ? null : round(replicasNow, 2), recommended: recReplicas === null ? null : round(recReplicas, 2) },
  };
}

const money = (v: number) => `$${Math.abs(v) >= 100 ? Math.round(Math.abs(v)).toLocaleString('en-US') : Math.abs(v).toFixed(2)}`;

function summarize_(
  action: WorkloadAction,
  containers: ContainerRecommendation[],
  cost: MoneyDelta,
  idle: WorkloadDraft['idle'],
  scaling: ScalingSuggestion | null,
  replicas: number | null,
  dataDays: number,
  cfg: RecommendConfig,
): string {
  if (action === 'idle' && idle) return `${idle.message} Saves ${money(cost.savings)}/mo.`;
  if (action === 'insufficient_data') return `Not enough data yet: ${dataDays} of ${cfg.minDataDays} days needed.`;
  if (action === 'none') return 'Requests and limits already match usage.';
  const parts: string[] = [];
  const total = (sel: (c: ContainerRecommendation) => number | null) => containers.reduce((s, c) => s + (sel(c) ?? 0), 0);
  const cpuA = total((c) => c.current.requests.cpu);
  const cpuB = total((c) => c.recommended.requests.cpu);
  const memA = total((c) => c.current.requests.memory);
  const memB = total((c) => c.recommended.requests.memory);
  const verb = (a: number, b: number) => (b > a ? 'raise' : 'lower');
  if (Math.abs(cpuB - cpuA) > 1e-9) parts.push(`${verb(cpuA, cpuB)} CPU from ${displayCpu(cpuA)} to ${displayCpu(cpuB)}`);
  if (Math.abs(memB - memA) > 0.5) parts.push(`${verb(memA, memB)} memory from ${displayMemory(memA)} to ${displayMemory(memB)}`);
  if (scaling?.recommendedReplicas != null && replicas !== null && scaling.recommendedReplicas !== Math.round(replicas)) {
    parts.push(`run ${scaling.recommendedReplicas} replicas instead of ${Math.round(replicas)}`);
  }
  if (!parts.length) parts.push('adjust limits');
  const head = parts.join(', ');
  const per = replicas !== null && replicas >= 1.5 && !scaling?.recommendedReplicas ? ` per pod (${Math.round(replicas)} replicas)` : '';
  const tail = cost.savings >= 0.005 ? `saves ${money(cost.savings)}/mo` : cost.savings <= -0.005 ? `adds ${money(cost.savings)}/mo` : 'no cost change';
  return `${head[0]!.toUpperCase()}${head.slice(1)}${per}: ${tail}.`;
}
