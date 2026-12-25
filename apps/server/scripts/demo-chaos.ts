// Chaos engineering demo data, used by `pnpm demo` (through scripts/demo-pillars.ts) and scripts/dev-chaos.ts.
//
// It starts a fake Kubernetes API on 127.0.0.1 (three payments-api pods that come back a few seconds after a
// delete) and adds fault-injection proxy routes in front of the fake shop and its cache. On top of those it
// creates three production experiments with a month of run history, an on-call fire drill, a finished game
// day with its after-action report and an upcoming one. Live runs only reach these local fakes. The history is
// written straight to the database in the same shape the orchestrator records.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { buildAfterActionReport } from '../src/chaos/gamedays';
import { checkLabel, loadCheckNames, newDetection, type CheckNames } from '../src/chaos/signals';
import { channels, chaosDrillRuns, chaosDrills, chaosExperiments, chaosGamedays, chaosRuns, monitors, services, slos } from '../src/db/schema';
import {
  PHASE_LABELS,
  RUN_PHASES,
  faultSpec,
  type ChaosCheck,
  type ChaosDefinition,
  type ChaosFinding,
  type ChaosPhase,
  type ChaosRunStatus,
  type ChaosSample,
  type ChaosVerdict,
  type CheckState,
  type DetectionResult,
  type DrillNotification,
  type DrillReport,
  type DrillResponder,
  type GamedayChecklistItem,
  type GamedayItem,
  type GamedayNote,
  type JournalEntry,
  type PhaseState,
  type ReadinessIssue,
  type RunEvent,
  type StepState,
  type TargetResolution,
} from '../src/shared/chaos';
import { stepPagedText } from '../src/engine/alert-text';
import { recordChangeEvents, type ChangeEventInput } from '../src/telemetry/intake/changes';
import type { DemoKit, DemoSeed } from './demo-kit';

type Json = Record<string, any>;
type Person = { id: string; name: string };
type ExperimentRow = typeof chaosExperiments.$inferSelect;
type FaultStep = Extract<ChaosDefinition['steps'][number], { kind: 'fault' }>;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const iso = (ms: number) => new Date(ms).toISOString();
const round2 = (v: number) => Math.round(v * 100) / 100;

/** The orchestrator's duration format (run events and findings). */
function fmtSec(sec: number): string {
  if (sec < 120) return `${Math.round(sec)} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** `days` from now at hh:mm UTC, moved off the weekend (back in the past, forward in the future). */
function weekdayAt(now: number, days: number, hour: number, minute = 0): number {
  const d = new Date(now + days * DAY);
  d.setUTCHours(hour, minute, 0, 0);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + (days > 0 ? 1 : -1));
  return d.getTime();
}

/** The last Tuesday 15:00 UTC (the experiments' schedule slot) at or before `ms`. */
function tuesdaySlotBefore(ms: number): number {
  const d = new Date(ms);
  d.setUTCHours(15, 0, 0, 0);
  if (d.getTime() > ms) d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() - 1);
  return d.getTime();
}

/** Small deterministic wobble so the guardrail charts don't look ruled. */
const wobble = (t: number, seed: number) => 1 + 0.05 * Math.sin(t / 7 + seed) + 0.03 * Math.sin(t / 2.3 + seed * 3);

// ---------------------------------------------------------------- local fakes

const REPLICA_SET = 'payments-api-7c9d8b6f5';
const POD_LABELS: Record<string, string> = { app: 'payments-api', 'pod-template-hash': '7c9d8b6f5' };
const POD_OWNER = `ReplicaSet/${REPLICA_SET}`;

function podSuffix(): string {
  const chars = 'bcdfghjklmnpqrstvwxz2456789';
  return Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

interface DemoKube {
  url: string;
  token: string;
  close(): Promise<void>;
}

/**
 * Just enough of the Kubernetes API for "Delete pods" on payments/app=payments-api: three running pods, and
 * the ReplicaSet brings a deleted one back about 5 seconds later. Listens on 127.0.0.1 only.
 */
async function startDemoKube(): Promise<DemoKube> {
  const token = `demo-${randomUUID()}`;
  const pods = [
    { name: `${REPLICA_SET}-x2k4p`, node: 'k8s-node-a2' },
    { name: `${REPLICA_SET}-m9q7d`, node: 'k8s-node-b1' },
    { name: `${REPLICA_SET}-t5wzn`, node: 'k8s-node-c1' },
  ];
  const timers = new Set<NodeJS.Timeout>();
  const matches = (selector: string) =>
    selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .every((part) => {
        const [k = '', v = ''] = part.split('=');
        return POD_LABELS[k.trim()] === v.trim();
      });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://kube.local');
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { kind: 'Status', message: 'Unauthorized' });
      if (url.pathname === '/version') return send(200, { major: '1', minor: '31', gitVersion: 'v1.31.0-demo' });
      const m = /^\/api\/v1\/namespaces\/([^/]+)\/pods(?:\/([^/]+))?$/.exec(url.pathname);
      if (m) {
        const ns = decodeURIComponent(m[1]!);
        const name = m[2] ? decodeURIComponent(m[2]) : null;
        if (!name && req.method === 'GET') {
          const items = ns === 'payments' && matches(url.searchParams.get('labelSelector') ?? '') ? pods : [];
          return send(200, {
            kind: 'PodList',
            items: items.map((p) => ({
              metadata: { name: p.name, namespace: ns, labels: POD_LABELS, ownerReferences: [{ kind: 'ReplicaSet', name: REPLICA_SET }] },
              spec: { nodeName: p.node },
              status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
            })),
          });
        }
        if (name && req.method === 'DELETE') {
          const i = ns === 'payments' ? pods.findIndex((p) => p.name === name) : -1;
          if (i < 0) return send(404, { kind: 'Status', message: `pods "${name}" not found` });
          const [gone] = pods.splice(i, 1);
          const timer = setTimeout(() => {
            timers.delete(timer);
            pods.push({ name: `${REPLICA_SET}-${podSuffix()}`, node: gone!.node });
          }, 5 * SEC);
          timer.unref();
          timers.add(timer);
          return send(200, { kind: 'Pod', metadata: { name, namespace: ns } });
        }
      }
      send(404, { kind: 'Status', message: `the demo cluster has no ${req.method} ${url.pathname}` });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A free port on 127.0.0.1 for a proxy route, away from the ports Opsvorn and its dev servers use. */
async function freePort(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const s = net.createServer();
    const port = await new Promise<number>((resolve, reject) => {
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port));
    });
    await new Promise<void>((resolve) => s.close(() => resolve()));
    if (port !== 3000 && (port < 3990 || port > 4070)) return port;
  }
  throw new Error('no free port for the proxy routes');
}

// ---------------------------------------------------------------- run history

interface HistoricRun {
  exp: ExperimentRow;
  /** The definition of the version that ran. */
  def: ChaosDefinition;
  version: number;
  start: number;
  trigger: 'manual' | 'schedule' | 'gameday';
  by: Person | null;
  gamedayId?: string | null;
  target: TargetResolution;
  stats: Record<string, unknown>;
  journal: Pick<JournalEntry, 'id' | 'kind' | 'description' | 'undo' | 'status'>;
  /** Seconds after the first fault (one decimal, like real runs); no `ttd` = nothing fired. */
  detected?: { ttd: number; ttp: number };
  /** Burn rate of the SLO checks by seconds since the first fault. */
  burn: (sec: number) => number;
  /** Halt on the first guardrail sample over its limit (the experiments' stop condition). */
  haltOnBreach?: boolean;
}

interface BuiltRun {
  row: typeof chaosRuns.$inferInsert;
  changes: ChangeEventInput[];
  verdict: ChaosVerdict;
  status: ChaosRunStatus;
  end: number;
}

/** Turns a run outline into the record the orchestrator would have written: phases, events, samples, findings. */
function buildRun(names: CheckNames, baseUrl: string, r: HistoricRun): BuiltRun {
  const id = randomUUID();
  const step = r.def.steps.find((s): s is FaultStep => s.kind === 'fault')!;
  const spec = faultSpec(step.fault)!;
  const targetDef = r.def.targets.find((t) => t.id === step.targetId)!;
  const label = r.target.selected[0]!.label;
  const S = r.start;
  const F = S + 2100;
  const events: RunEvent[] = [];
  const event = (t: number, level: RunEvent['level'], message: string, stepId?: string) => events.push({ t: iso(t), level, message, ...(stepId ? { stepId } : {}) });
  const phases = new Map<ChaosPhase, PhaseState>();
  const phase = (p: ChaosPhase, status: 'passed' | 'failed', from: number, to: number, message?: string) => {
    phases.set(p, { phase: p, status, startedAt: iso(from), endedAt: iso(to), ...(message ? { message } : {}) });
    event(to, status === 'passed' ? 'info' : 'warn', `${PHASE_LABELS[p]} ${status}${message ? `: ${message}` : ''}`);
  };
  const value = (c: ChaosCheck, t: number) => (c.kind === 'slo' ? round2(Math.max(0, r.burn((t - F) / SEC))) : 1);
  const breached = (c: ChaosCheck, t: number) => c.kind === 'slo' && value(c, t) > c.maxBurnRate;
  const reading = (c: ChaosCheck, t: number) =>
    c.kind === 'slo' ? `Burning the error budget at ${value(c, t)}× (limit ${c.maxBurnRate}×)` : 'The monitor is up';
  // Guardrails are sampled every 5 seconds from the end of the pre-check.
  const firstSample = S + 1600;
  const sampleAt = (from: number) => firstSample + Math.max(0, Math.ceil((from - firstSample) / (5 * SEC))) * 5 * SEC;

  event(S, 'info', `Run started (${r.trigger}${r.by ? ` by ${r.by.name}` : ''}, version ${r.version})`);
  const count = r.target.selected.length;
  phase('precheck', 'passed', S, S + 1600, `${count} target${count === 1 ? '' : 's'} selected${r.def.checks.length ? '; the steady state holds' : ''}`);
  event(S + 1700, 'info', `Queued ${spec.name} on ${label}`, step.id);
  event(S + 1900, 'info', `${label}: injecting`, step.id);
  event(S + 1950, 'info', `[${label}] Injecting ${spec.name} into ${label} for ${step.durationSec}s`, step.id);
  event(F, 'info', `${label}: fault active`, step.id);
  if (r.def.detections.length) event(F + 5, 'info', 'First fault is active; detection windows start now');

  let haltAt: number | null = null;
  let haltCheck: ChaosCheck | null = null;
  if (r.haltOnBreach) {
    for (let t = sampleAt(F); t <= F + step.durationSec * SEC; t += 5 * SEC) {
      const c = r.def.checks.find((x) => breached(x, t));
      if (c) {
        haltAt = t;
        haltCheck = c;
        break;
      }
    }
  }

  const detections: DetectionResult[] = r.def.detections.map((d) => newDetection(d, names));
  const findings: ChaosFinding[] = [];
  const det = detections[0];
  if (det && r.detected && (haltAt === null || F + r.detected.ttd * SEC < haltAt)) {
    const { ttd, ttp } = r.detected;
    det.status = ttd <= det.withinSec ? 'fired' : 'late';
    det.detectedAt = iso(F + ttd * SEC);
    det.ttdSec = ttd;
    det.pagedAt = iso(F + ttp * SEC);
    det.ttpSec = ttp;
    det.ackedAt = iso(F + (ttp + 74) * SEC);
    if (det.status === 'fired') event(F + ttd * SEC, 'info', `Detected in ${fmtSec(ttd)}: ${det.label}`);
    else event(F + ttd * SEC, 'warn', `Detected late (${fmtSec(ttd)}): ${det.label}`);
    event(F + ttp * SEC, 'info', `Paged in ${fmtSec(ttp)}: ${det.label}`);
  }

  let haltReason: string | null = null;
  let stepEnd: number;
  let revertedAt: number;
  let observeEnd: number;
  if (haltAt !== null && haltCheck) {
    const message = reading(haltCheck, haltAt);
    const checkName = checkLabel(haltCheck, names);
    haltReason = `Guardrail breached: ${checkName} (${message})`;
    findings.push({ severity: 'critical', kind: 'guardrail_breach', title: `Guardrail breached: ${checkName}`, detail: message });
    const cancel = `The run was halted: ${haltReason}`;
    event(haltAt, 'error', `Halted: ${haltReason}`);
    event(haltAt + 120, 'info', `${label}: reverting`, step.id);
    event(haltAt + 260, 'info', `[${label}] Reverted ${spec.name} early (${cancel})`, step.id);
    event(haltAt + 300, 'info', `${label}: reverted (${cancel})`, step.id);
    event(haltAt + 340, 'warn', `Fault on ${label} was cancelled: ${cancel}`, step.id);
    revertedAt = haltAt + 300;
    stepEnd = haltAt + 340;
    observeEnd = haltAt + 400;
    phase('inject', 'failed', S + 1600, observeEnd, `Halted: ${haltReason}`);
    phases.set('observe', { phase: 'observe', status: 'skipped', startedAt: null, endedAt: null, message: 'The run was halted' });
  } else {
    // A one-shot fault (a pod delete) acts and reverts at once; the step then waits out its duration.
    const revertStart = spec.oneShot ? F + 150 : F + step.durationSec * SEC;
    event(revertStart, 'info', `${label}: reverting`, step.id);
    event(revertStart + 150, 'info', `[${label}] Reverted ${spec.name}`, step.id);
    event(revertStart + 200, 'info', `${label}: reverted`, step.id);
    event(revertStart + 260, 'info', `Fault on ${label} finished`, step.id);
    revertedAt = revertStart + 200;
    stepEnd = spec.oneShot ? S + 1700 + step.durationSec * SEC : revertStart + 260;
    const injectEnd = stepEnd + 90;
    phase('inject', 'passed', S + 1600, injectEnd, 'Every fault was injected and reverted');
    observeEnd = injectEnd + r.def.observeSec * SEC;
    if (det && det.status === 'pending') {
      const windowEnd = F + det.withinSec * SEC;
      det.status = 'missed';
      event(windowEnd, 'error', `Not detected: ${det.label}`);
      observeEnd = Math.max(observeEnd, windowEnd + 400);
    }
    const fired = detections.filter((d) => d.status === 'fired' || d.status === 'late').length;
    phase('observe', 'passed', injectEnd, observeEnd, detections.length ? `${fired} of ${detections.length} expected detections fired` : undefined);
  }

  phase('rollback', 'passed', observeEnd + 50, observeEnd + 160, 'Every fault reverted');
  // The post-check passes once every check is healthy again (with a margin, so the last reading isn't on the limit).
  const settled = (t: number) => r.def.checks.every((c) => c.kind !== 'slo' || value(c, t) <= c.maxBurnRate * 0.9);
  let recovered = sampleAt(observeEnd + 200);
  while (!settled(recovered) && recovered < observeEnd + r.def.recoverySec * SEC) recovered += 5 * SEC;
  const postEnd = Math.max(observeEnd + 1400, recovered + 300);
  phase('postcheck', 'passed', observeEnd + 200, postEnd, 'The steady state recovered');

  for (const d of detections) {
    if (d.status === 'missed') findings.push({ severity: 'critical', kind: 'detection_gap', title: `Not detected: ${d.label}`, detail: `Nothing fired within ${fmtSec(d.withinSec)} of the first fault.` });
    else if (d.status === 'late') findings.push({ severity: 'warning', kind: 'slow_detection', title: `Detected late: ${d.label}`, detail: `Detected after ${fmtSec(d.ttdSec ?? 0)}; expected within ${fmtSec(d.withinSec)}.` });
  }
  const verdict: ChaosVerdict = haltReason || findings.some((f) => f.kind === 'detection_gap') ? 'failed' : 'held';
  const status: ChaosRunStatus = haltReason ? 'halted' : 'completed';
  const E = postEnd + 120;
  event(E, verdict === 'held' ? 'info' : 'warn', `Run ${status}; verdict: ${verdict}`);

  const samples: ChaosSample[] = [];
  for (let t = firstSample; t <= E; t += 5 * SEC) {
    const sample: ChaosSample = { t, v: {} };
    const bad: string[] = [];
    for (const c of r.def.checks) {
      sample.v[c.id] = value(c, t);
      if (breached(c, t)) bad.push(c.id);
    }
    if (bad.length) sample.bad = bad;
    samples.push(sample);
  }
  const lastSample = samples[samples.length - 1]?.t ?? E;
  const checks: CheckState[] = r.def.checks.map((c) => ({
    checkId: c.id,
    kind: c.kind,
    label: checkLabel(c, names),
    ok: true,
    value: value(c, lastSample),
    ...(c.kind === 'slo' ? { unit: '×' } : {}),
    message: reading(c, lastSample),
    failures: 0,
    evaluatedAt: iso(lastSample),
  }));
  const steps: StepState[] = [
    {
      stepId: step.id,
      kind: 'fault',
      name: step.name ?? `${spec.name} on ${targetDef.name}`,
      fault: step.fault,
      targetId: step.targetId,
      stage: 0,
      status: haltReason ? 'reverted' : 'completed',
      targets: r.target.selected,
      taskIds: [randomUUID()],
      startedAt: iso(S + 1700),
      endedAt: iso(stepEnd),
      revertedAt: iso(revertedAt),
      stats: r.stats,
    },
  ];
  const journal: JournalEntry[] = [
    { ...r.journal, stepId: step.id, at: iso(F - 40), ...(r.journal.status === 'reverted' ? { revertedAt: iso(revertedAt) } : {}), location: null },
  ];

  const tag = (key: string) => r.exp.tags.find((t) => t.startsWith(`${key}:`))?.slice(key.length + 1).trim() || null;
  const common = {
    kind: 'custom' as const,
    service: tag('service'),
    env: tag('env') ?? r.exp.environment,
    tags: { chaos: 'true', experiment: r.exp.id, run: id },
    source: 'chaos',
    url: `${baseUrl.replace(/\/$/, '')}/chaos/runs/${id}`,
    author: r.by?.name ?? null,
  };
  const lines = [
    ...(haltReason ? [`Halted: ${haltReason}`] : []),
    ...findings.filter((f) => f.severity !== 'info').slice(0, 5).map((f) => `${f.severity === 'critical' ? '✗' : '!'} ${f.title}`),
  ];
  const changes: ChangeEventInput[] = [
    {
      ...common,
      timestamp: S + 1600,
      title: `Chaos experiment started: ${r.exp.name}`,
      text: `Injecting ${spec.name} in ${r.exp.environment}. Halt it from Opsvorn or engage the chaos kill switch.`,
      alertType: 'warning',
      dedupKey: `chaos:${id}:start`,
    },
    {
      ...common,
      timestamp: E,
      title: `Chaos experiment ${verdict}: ${r.exp.name}`,
      text: lines.join('\n') || 'The steady state held and every expected detection fired.',
      alertType: verdict === 'held' ? 'success' : 'error',
      dedupKey: `chaos:${id}:end`,
    },
  ];

  return {
    row: {
      id,
      experimentId: r.exp.id,
      experimentVersion: r.version,
      name: r.exp.name,
      serviceId: r.exp.serviceId,
      environment: r.exp.environment,
      trigger: r.trigger,
      gamedayId: r.gamedayId ?? null,
      triggeredBy: r.by?.id ?? null,
      status,
      phase: 'postcheck',
      verdict,
      haltReason,
      haltedBy: haltReason ? 'guardrail' : null,
      plan: { definition: r.def, targets: [r.target] },
      phases: RUN_PHASES.map((p) => phases.get(p) ?? { phase: p, status: 'pending', startedAt: null, endedAt: null }),
      steps,
      checks,
      samples,
      detections,
      findings,
      events: events.sort((a, b) => a.t.localeCompare(b.t)),
      journal,
      faultStartedAt: new Date(F),
      startedAt: new Date(S),
      endedAt: new Date(E),
      heartbeatAt: new Date(E),
      createdAt: new Date(S),
    },
    changes,
    verdict,
    status,
    end: E,
  };
}

/**
 * Burn rate of an SLO through a fault: `base` before it, rising towards `peak` while it lasts (time constant
 * `rise`), then falling back with time constant `decay` once it is reverted after `faultSec`.
 */
function burnCurve(o: { base: number; peak: number; rise: number; decay: number; faultSec: number; seed: number }) {
  const during = (t: number) => o.base + (o.peak - o.base) * (1 - Math.exp(-t / o.rise));
  return (t: number) => {
    const v = t < 0 ? o.base : t <= o.faultSec ? during(t) : o.base + (during(o.faultSec) - o.base) * Math.exp(-(t - o.faultSec) / o.decay);
    return v * wobble(t, o.seed);
  };
}

/** The highest sampled value of a check over a run (what its guardrail chart peaks at). */
function peakBurn(run: BuiltRun, checkId: string): number {
  return Math.max(0, ...((run.row.samples as ChaosSample[] | undefined) ?? []).map((s) => s.v[checkId] ?? 0));
}

// ---------------------------------------------------------------- fire drills

const TWILIO_ERROR = `HTTP 400 from api.twilio.com: {"code":21211,"message":"The 'To' number +447700900123 is not a valid phone number."}`;

interface DrillPage {
  person: Person;
  /** Seconds after the drill alert opened. */
  at: number;
  method: string;
  error?: string;
}

function drillReport(o: {
  start: number;
  policyName: string;
  channel: { id: string | null; name: string };
  steps: Array<{ at: number; to: string }>;
  pages: DrillPage[];
  ackedBy: Person;
  tta: number;
}): DrillReport {
  const S = o.start;
  const ackedAt = iso(S + o.tta * SEC);
  const notifications: DrillNotification[] = [
    { userId: null, userName: null, channelId: o.channel.id, channelName: o.channel.name, method: 'webhook', status: 'sent', scheduledAt: iso(S + 2 * SEC), sentAt: iso(S + 3 * SEC), error: null, delivered: null },
    ...o.pages.map((p) => ({
      userId: p.person.id,
      userName: p.person.name,
      channelId: null,
      channelName: null,
      method: p.method,
      status: p.error ? 'failed' : 'sent',
      scheduledAt: iso(S + p.at * SEC),
      sentAt: p.error ? null : iso(S + (p.at + 0.8) * SEC),
      error: p.error ?? null,
      delivered: null,
    })),
  ];
  const responders: DrillResponder[] = o.pages.map((p) => ({
    userId: p.person.id,
    name: p.person.name,
    paged: true,
    reachable: !p.error,
    methods: [{ type: p.method, status: p.error ? 'failed' : 'sent', error: p.error ?? null }],
    acked: p.person.id === o.ackedBy.id,
  }));
  const readiness: ReadinessIssue[] = o.pages
    .filter((p) => p.error)
    .map((p) => ({ severity: 'critical', kind: 'unreachable', message: `${p.person.name} could not be reached (${p.method}: ${p.error})`, userId: p.person.id }));
  return {
    alertId: null,
    policyName: o.policyName,
    createdAt: iso(S),
    firstPageAt: iso(S + 3 * SEC),
    ttpSec: 3,
    ackedAt,
    ackedBy: o.ackedBy.name,
    ttaSec: o.tta,
    resolvedAt: ackedAt,
    resolution: 'acknowledged',
    escalations: o.steps.map((s, i) => ({ step: i + 1, at: iso(S + s.at * SEC), message: stepPagedText({ step: i, steps: 3, loops: 0 }, [s.to]) })),
    notifications,
    responders,
    readiness,
  };
}

// ---------------------------------------------------------------- the seed

export const seed: DemoSeed = async (kit) => {
  const [existing] = await kit.ctx.db.select({ id: chaosExperiments.id }).from(chaosExperiments).limit(1);
  if (existing) return undefined;

  const kube = await startDemoKube();
  try {
    return { lines: [await seedChaos(kit, kube)], stop: () => kube.close() };
  } catch (err) {
    kit.log(`Chaos demo data is incomplete: ${errorText(err)}`);
    return { stop: () => kube.close() };
  }
};

async function seedChaos(kit: DemoKit, kube: DemoKube): Promise<string> {
  const { ctx, api } = kit;
  const now = Date.now();
  const p = kit.story.people;
  const ada: Person = { id: p.ada.id, name: p.ada.name ?? 'Ada Lovelace' };
  const grace: Person = { id: p.grace.id, name: p.grace.name ?? 'Grace Hopper' };
  const alan: Person = { id: p.alan.id, name: p.alan.name ?? 'Alan Turing' };
  const katherine: Person = { id: p.katherine.id, name: p.katherine.name ?? 'Katherine Johnson' };

  const byName = <T extends { id: string; name: string }>(rows: T[]) => new Map(rows.map((r) => [r.name, r.id]));
  const serviceIds = byName(await ctx.db.select({ id: services.id, name: services.name }).from(services));
  const monitorIds = byName(await ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors));
  const sloIds = byName(await ctx.db.select({ id: slos.id, name: slos.name }).from(slos));
  const channelIds = byName(await ctx.db.select({ id: channels.id, name: channels.name }).from(channels));
  const checkout = kit.story.services.checkout;
  const payments = kit.story.services.payments;
  const storefront = serviceIds.get('Storefront') ?? null;

  // --- where faults go: a demo cluster and proxy routes in front of the shop and its cache ---------------
  const cluster = await api('POST', '/chaos/clusters', { name: 'prod-eu-1 (demo API)', apiUrl: kube.url, token: kube.token, namespaces: ['payments'] });
  await api('POST', `/chaos/clusters/${cluster.id}/test`).catch(() => undefined);
  const route = async (name: string, protocol: 'http' | 'tcp', upstream: string, serviceId: string | null) =>
    api('POST', '/chaos/routes', { name, protocol, locationId: ctx.config.locationId, listenHost: '127.0.0.1', listenPort: await freePort(), upstream, serviceId, enabled: true });
  const shopRoute = await route('Shop API', 'http', kit.shopUrl, checkout);
  const cacheRoute = await route('Redis session cache', 'tcp', `127.0.0.1:${kit.cachePort}`, storefront);
  const routeLabel = (r: Json) => `${r.name} (${r.listenHost}:${r.listenPort} → ${r.upstream})`;

  // A synthetic check through the gateway, so a live run of the latency experiment really is detected and pages.
  const gatewayMonitor = await api('POST', '/monitors', {
    type: 'http',
    name: 'Checkout API latency (via gateway)',
    description: 'Calls the checkout API through the gateway once a minute and fails when a call takes 250 ms or more.',
    intervalSeconds: 60,
    retryIntervalSeconds: 20,
    serviceId: checkout,
    severity: 'high',
    tags: ['team:checkout', 'latency', 'prod'],
    config: {
      url: `http://${shopRoute.listenHost}:${shopRoute.listenPort}/api/health`,
      expectedStatus: '200-299',
      assertions: [{ source: 'latency', operator: 'lt', target: 250 }],
    },
  }).catch((err: unknown) => {
    kit.log(`Chaos demo: no gateway latency monitor (${errorText(err)})`);
    return null;
  });

  // A pod-restart alert the payments team believed would catch a lost pod (the game day showed otherwise).
  const restartMonitor = await api('POST', '/monitors', {
    type: 'metric',
    name: 'Payments pod restarts',
    description: 'Container restarts per payments pod, from the Kubernetes integration.',
    serviceId: payments,
    severity: 'high',
    tags: ['team:payments', 'kubernetes', 'prod'],
    intervalSeconds: 60,
    autoResolve: true,
    config: {
      queries: [{ name: 'a', source: 'metrics', query: 'max:kubernetes.containers.restarts{kube_deployment:payments} by {pod_name}' }],
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 1 },
      detection: { mode: 'change', compareToSeconds: 300, changeType: 'absolute' },
      multiAlert: true,
      message: '{{#is_alert}}{{group.pod_name}} restarted {{value}} times in the last {{window}}.{{/is_alert}}{{#is_recovery}}{{group.pod_name}} stopped restarting.{{/is_recovery}}',
    },
  }).catch((err: unknown) => {
    kit.log(`Chaos demo: no pod-restart monitor (${errorText(err)})`);
    return null;
  });

  // --- experiments ----------------------------------------------------------------------------------------
  const monitorCheck = (id: string, name: string): ChaosCheck[] => (monitorIds.has(name) ? [{ id, kind: 'monitor', monitorId: monitorIds.get(name)! }] : []);
  const sloCheck = (id: string, name: string): ChaosCheck[] => (sloIds.has(name) ? [{ id, kind: 'slo', sloId: sloIds.get(name)!, maxBurnRate: 14.4, window: '5m' }] : []);
  const detectMonitor = (id: string, name: string, serviceId: string | null, withinSec: number) => {
    const monitorId = monitorIds.get(name);
    if (monitorId) return [{ id, kind: 'monitor' as const, monitorId, withinSec, requirePage: true }];
    return serviceId ? [{ id, kind: 'service_alert' as const, serviceId, withinSec, requirePage: true }] : [];
  };
  const stop = { haltOnCheckFailure: true, incidentSeverity: 'SEV-2' as const };
  const schedule = { scheduleCron: '0 15 * * 2', scheduleTimezone: 'UTC', scheduleEnabled: false };
  const opsChannel = kit.story.opsChannelId ? [kit.story.opsChannelId] : [];
  const createExperiment = async (body: Json): Promise<ExperimentRow> => {
    const out = await api('POST', '/chaos/experiments', { environment: 'production', channelIds: opsChannel, ...schedule, ...body });
    const [row] = await ctx.db.select().from(chaosExperiments).where(eq(chaosExperiments.id, out.id as string));
    return row!;
  };

  const latency = await createExperiment({
    name: 'Checkout latency +300 ms',
    hypothesis:
      'If every checkout API call through the gateway gets 300 ms slower, checkout stays available, and the p95 latency alert pages the checkout on-call within 2 minutes.',
    serviceId: checkout,
    team: 'checkout',
    tags: ['team:checkout', 'service:checkout', 'env:prod'],
    definition: {
      targets: [{ id: 'shop-api', name: 'Shop API', selector: { kind: 'proxy', routeIds: [shopRoute.id] } }],
      steps: [{ id: 'latency', kind: 'fault', fault: 'http_latency', targetId: 'shop-api', durationSec: 300, params: { latencyMs: 300, jitterMs: 50, percent: 100, pathPrefix: '/api' } }],
      checks: [...monitorCheck('checkout-api', 'Checkout API health'), ...sloCheck('checkout-slo', 'Checkout availability')],
      stop,
      blastRadius: { maxTargets: 1, maxPercent: 100, window: null },
      detections: gatewayMonitor
        ? [{ id: 'gateway-latency', kind: 'monitor', monitorId: gatewayMonitor.id as string, withinSec: 120, requirePage: true }]
        : [{ id: 'checkout-alert', kind: 'service_alert', serviceId: checkout, withinSec: 120, requirePage: true }],
      guardrailIntervalSec: 5,
      observeSec: 60,
      recoverySec: 60,
    },
  });

  const restartDetection = restartMonitor
    ? [{ id: 'restart-alert', kind: 'monitor' as const, monitorId: restartMonitor.id as string, withinSec: 120, requirePage: true }]
    : [{ id: 'restart-alert', kind: 'service_alert' as const, serviceId: payments, withinSec: 120, requirePage: true }];
  const podKill = await createExperiment({
    name: 'Kill 1 of 3 payments pods',
    hypothesis:
      'Losing one of three payments-api pods costs a few seconds of errors, well inside the error budget, and the payments on-call is paged within 2 minutes.',
    serviceId: payments,
    team: 'payments',
    tags: ['team:payments', 'service:payments', 'env:prod'],
    definition: {
      targets: [
        { id: 'payments-pods', name: 'payments-api pods', selector: { kind: 'kubernetes', clusterId: cluster.id, namespace: 'payments', resource: 'pods', selector: 'app=payments-api' } },
      ],
      steps: [{ id: 'kill-pod', kind: 'fault', fault: 'k8s_pod_delete', targetId: 'payments-pods', durationSec: 60, params: { maxPods: 1, gracePeriodSec: 0 } }],
      checks: [...monitorCheck('payments-gateway', 'Payments gateway'), ...sloCheck('payments-slo', 'Payments availability')],
      stop,
      blastRadius: { maxTargets: 1, maxPercent: 34, window: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18, timezone: 'UTC' } },
      detections: restartDetection,
      guardrailIntervalSec: 5,
      observeSec: 30,
      recoverySec: 60,
    },
  });

  const blackhole = await createExperiment({
    name: 'Redis blackhole',
    hypothesis:
      'If the session cache stops answering for 3 minutes, sign-ins degrade but the storefront stays inside its error budget, and the sign-in journey pages within 90 seconds.',
    serviceId: storefront,
    team: 'storefront',
    tags: ['team:storefront', 'service:web-frontend', 'env:prod'],
    definition: {
      targets: [{ id: 'redis', name: 'Redis session cache', selector: { kind: 'proxy', routeIds: [cacheRoute.id] } }],
      steps: [{ id: 'blackhole', kind: 'fault', fault: 'tcp_blackhole', targetId: 'redis', durationSec: 180, params: {} }],
      checks: sloCheck('storefront-slo', 'Storefront availability'),
      stop,
      blastRadius: { maxTargets: 1, maxPercent: 100, window: null },
      detections: detectMonitor('signin-alert', 'Storefront sign-in journey', storefront, 90),
      guardrailIntervalSec: 5,
      observeSec: 30,
      recoverySec: 300,
    },
  });

  // --- the fire drill -------------------------------------------------------------------------------------
  const drill = await api('POST', '/chaos/drills', {
    name: 'Checkout on-call fire drill',
    description: 'Pages the Checkout escalation policy with a [DRILL] alert to prove the on-call is reachable and answers within 5 minutes.',
    serviceId: checkout,
    team: 'checkout',
    severity: 'high',
    autoResolveMinutes: 30,
    resolveOnAck: true,
    ackTargetSec: 300,
    scheduleCron: null,
    scheduleTimezone: 'UTC',
    scheduleEnabled: false,
  });

  // --- game days ------------------------------------------------------------------------------------------
  const G = weekdayAt(now, -6, 15);
  const paymentsDay = await api('POST', '/chaos/gamedays', {
    name: 'Payments resilience game day',
    description: 'Lose a payments pod in production and run a paging fire drill: does anyone get paged, and who answers?',
    scheduledAt: iso(G),
    facilitatorId: grace.id,
    participants: [grace.id, katherine.id, alan.id, ada.id],
    items: [
      { kind: 'experiment', refId: podKill.id },
      { kind: 'drill', refId: drill.id },
    ],
  });
  const upcomingAt = weekdayAt(now, 3, 15);
  const checkoutDay = await api('POST', '/chaos/gamedays', {
    name: 'Checkout resilience game day',
    description: "Checkout's turn: a slow API, a dead session cache and a fire drill on the new rotation.",
    scheduledAt: iso(upcomingAt),
    facilitatorId: katherine.id,
    participants: [katherine.id, grace.id, alan.id, ada.id],
    items: [
      { kind: 'experiment', refId: latency.id },
      { kind: 'experiment', refId: blackhole.id },
      { kind: 'drill', refId: drill.id },
    ],
  });

  // --- run history ----------------------------------------------------------------------------------------
  const names = await loadCheckNames(ctx, {
    checks: [...latency.definition.checks, ...podKill.definition.checks, ...blackhole.definition.checks],
    detections: [...latency.definition.detections, ...podKill.definition.detections, ...blackhole.definition.detections],
  });
  const proxyTarget = (targetId: string, name: string, r: Json, protocol: string): TargetResolution => ({
    targetId,
    name,
    kind: 'proxy',
    matched: 1,
    selected: [{ id: r.id, label: routeLabel(r), locationId: null, meta: { routeId: r.id, protocol } }],
    excluded: 0,
    warnings: [],
  });
  const podTarget = (pod: string, node: string): TargetResolution => ({
    targetId: 'payments-pods',
    name: 'payments-api pods',
    kind: 'kubernetes',
    matched: 3,
    selected: [{ id: pod, label: `payments/${pod}`, locationId: null, meta: { ready: true, node, owner: POD_OWNER } }],
    excluded: 2,
    warnings: [],
  });
  const proxyJournal = (stepId: string, r: Json, fault: string): HistoricRun['journal'] => ({
    id: `${stepId}:proxy:${r.id}@0`,
    kind: 'proxy',
    description: `${fault} on proxy route "${r.name}" (${r.listenHost}:${r.listenPort} → ${r.upstream})`,
    undo: { routeId: r.id },
    status: 'reverted',
  });
  const podJournal = (pod: string): HistoricRun['journal'] => ({
    id: 'kill-pod:k8s:pods',
    kind: 'k8s_pods_deleted',
    description: `Deleted pod ${pod} in payments`,
    undo: { clusterId: cluster.id, namespace: 'payments', pods: [pod] },
    status: 'irreversible',
  });

  const latencyTarget = proxyTarget('shop-api', 'Shop API', shopRoute, 'http');
  const cacheTarget = proxyTarget('redis', 'Redis session cache', cacheRoute, 'tcp');
  const latencyRun = (start: number, trigger: HistoricRun['trigger'], by: Person | null, ttd: number, ttp: number, requests: number, seed: number) =>
    buildRun(names, kit.baseUrl, {
      exp: latency,
      def: latency.definition,
      version: 1,
      start,
      trigger,
      by,
      target: latencyTarget,
      stats: { matched: requests, injected: requests },
      journal: proxyJournal('latency', shopRoute, 'HTTP latency'),
      detected: { ttd, ttp },
      burn: burnCurve({ base: 0.5, peak: 1.4, rise: 60, decay: 45, faultSec: 300, seed }),
    });
  const v1Definition: ChaosDefinition = { ...podKill.definition, detections: [] };
  const podRun = (o: { start: number; version: number; def: ChaosDefinition; trigger: HistoricRun['trigger']; by: Person; pod: string; node: string; gamedayId?: string; seed: number; peak: number }) =>
    buildRun(names, kit.baseUrl, {
      exp: podKill,
      def: o.def,
      version: o.version,
      start: o.start,
      trigger: o.trigger,
      by: o.by,
      gamedayId: o.gamedayId,
      target: podTarget(o.pod, o.node),
      stats: { deleted: 1, pods: [o.pod] },
      journal: podJournal(o.pod),
      burn: burnCurve({ base: 0.4, peak: o.peak, rise: 4, decay: 25, faultSec: 8, seed: o.seed }),
    });
  const cacheRun = (o: { start: number; ttd: number; ttp: number; burn: (t: number) => number; connections: number; heldBytes: number }) =>
    buildRun(names, kit.baseUrl, {
      exp: blackhole,
      def: blackhole.definition,
      version: 1,
      start: o.start,
      trigger: 'manual',
      by: alan,
      target: cacheTarget,
      stats: { connections: o.connections, injected: o.connections, bytes: 0, open: 0, heldBytes: o.heldBytes },
      journal: proxyJournal('blackhole', cacheRoute, 'TCP blackhole'),
      detected: { ttd: o.ttd, ttp: o.ttp },
      burn: o.burn,
      haltOnBreach: true,
    });

  const runs = {
    latency: [
      latencyRun(weekdayAt(now, -27, 15, 30), 'manual', katherine, 64.2, 70.1, 3412, 1),
      // Scheduled, before the schedule was paused; the check location was backed up and the alert fired late.
      latencyRun(tuesdaySlotBefore(now - 8 * DAY), 'schedule', null, 133.4, 139.2, 3561, 2),
      latencyRun(now - 26 * HOUR, 'manual', katherine, 58.7, 64.3, 3388, 3),
    ],
    podKill: [
      podRun({ start: weekdayAt(now, -34, 14, 20), version: 1, def: v1Definition, trigger: 'manual', by: katherine, pod: `${REPLICA_SET}-q8r2v`, node: 'k8s-node-b1', seed: 4, peak: 2.6 }),
      podRun({ start: G + 5 * MIN, version: 2, def: podKill.definition, trigger: 'gameday', by: grace, pod: `${REPLICA_SET}-h3n6c`, node: 'k8s-node-a2', gamedayId: paymentsDay.id, seed: 5, peak: 3.6 }),
    ],
    cache: [
      cacheRun({
        start: weekdayAt(now, -20, 16, 10),
        ttd: 38.2,
        ttp: 44.1,
        burn: burnCurve({ base: 0.7, peak: 9.2, rise: 25, decay: 90, faultSec: 180, seed: 6 }),
        connections: 46,
        heldBytes: 18_432,
      }),
      cacheRun({
        start: now - 20 * HOUR,
        ttd: 35.4,
        ttp: 41.3,
        // A retry storm after a cache client upgrade: the burn climbs past the 14.4× guardrail in 45 seconds.
        burn: (t) => (t < 0 ? 0.8 * wobble(t, 7) : t <= 44.5 ? 0.8 + 20.8 * (t / 44.5) ** 4 : 0.9 + 20.7 * Math.exp(-(t - 44.5) / 351)),
        connections: 19,
        heldBytes: 7790,
      }),
    ],
  };
  const allRuns = [...runs.latency, ...runs.podKill, ...runs.cache];
  await ctx.db.insert(chaosRuns).values(allRuns.map((r) => r.row));

  // Fire drill runs: two quick acknowledgements, then the game day one that escalated to the last step.
  const paymentsChannel = { id: channelIds.get('Payments webhook') ?? null, name: 'Payments webhook' };
  const drillRuns = [
    { start: weekdayAt(now, -20, 17, 0), trigger: 'manual', by: katherine, onCall: katherine, tta: 95 },
    { start: weekdayAt(now, -13, 16, 30), trigger: 'manual', by: grace, onCall: grace, tta: 130 },
  ].map((d) => ({
    id: randomUUID(),
    start: d.start,
    trigger: d.trigger,
    by: d.by,
    gamedayId: null as string | null,
    report: drillReport({
      start: d.start,
      policyName: 'Payments critical',
      channel: paymentsChannel,
      steps: [{ at: 1, to: `channel "Payments webhook", ${d.onCall.name}` }],
      pages: [{ person: d.onCall, at: 2, method: 'webhook' }],
      ackedBy: d.onCall,
      tta: d.tta,
    }),
  }));
  const drillDayStart = G + 15 * MIN;
  drillRuns.push({
    id: randomUUID(),
    start: drillDayStart,
    trigger: 'gameday',
    by: grace,
    gamedayId: paymentsDay.id as string,
    report: drillReport({
      start: drillDayStart,
      policyName: 'Payments critical',
      channel: paymentsChannel,
      steps: [
        { at: 1, to: `channel "Payments webhook", ${katherine.name}` },
        { at: 301, to: alan.name },
        { at: 901, to: ada.name },
      ],
      pages: [
        { person: katherine, at: 2, method: 'webhook' },
        { person: alan, at: 301, method: 'twilio_sms', error: TWILIO_ERROR },
        { person: ada, at: 901, method: 'webhook' },
      ],
      ackedBy: ada,
      tta: 940,
    }),
  });
  await ctx.db.insert(chaosDrillRuns).values(
    drillRuns.map((d) => ({
      id: d.id,
      drillId: drill.id as string,
      serviceId: checkout,
      alertId: null,
      status: 'completed',
      trigger: d.trigger,
      gamedayId: d.gamedayId,
      triggeredBy: d.by.id,
      resolveBy: new Date(d.start + 30 * MIN),
      report: d.report,
      startedAt: new Date(d.start),
      endedAt: new Date(d.start + (d.report.ttaSec ?? 0) * SEC),
      createdAt: new Date(d.start),
    })),
  );

  // --- who wrote and approved what, and when ---------------------------------------------------------------
  const lastOf = (list: BuiltRun[]) => list.reduce((a, b) => ((a.row.startedAt as Date) > (b.row.startedAt as Date) ? a : b));
  const touch = async (exp: ExperimentRow, list: BuiltRun[], o: { version: number; author: Person; createdAt: number; updatedAt: number; approvedAt: number }) => {
    const last = lastOf(list);
    await ctx.db
      .update(chaosExperiments)
      .set({
        version: o.version,
        approvedVersion: o.version,
        approvedBy: grace.id,
        approvedAt: new Date(o.approvedAt),
        createdBy: o.author.id,
        updatedBy: o.author.id,
        lastRunId: last.row.id!,
        lastRunAt: last.row.startedAt as Date,
        lastStatus: last.status,
        lastVerdict: last.verdict,
        createdAt: new Date(o.createdAt),
        updatedAt: new Date(o.updatedAt),
      })
      .where(eq(chaosExperiments.id, exp.id));
  };
  const firstStart = (list: BuiltRun[]) => Math.min(...list.map((r) => (r.row.startedAt as Date).getTime()));
  const latencyCreated = firstStart(runs.latency) - 3 * DAY;
  await touch(latency, runs.latency, { version: 1, author: katherine, createdAt: latencyCreated, updatedAt: latencyCreated, approvedAt: latencyCreated + 20 * HOUR });
  const podCreated = firstStart(runs.podKill) - 2 * DAY;
  await touch(podKill, runs.podKill, { version: 2, author: katherine, createdAt: podCreated, updatedAt: G - 2 * DAY, approvedAt: G - DAY + 2 * HOUR });
  const cacheCreated = firstStart(runs.cache) - 2 * DAY;
  await touch(blackhole, runs.cache, { version: 1, author: alan, createdAt: cacheCreated, updatedAt: cacheCreated, approvedAt: cacheCreated + 20 * HOUR });
  const lastDrill = drillRuns.reduce((a, b) => (a.start > b.start ? a : b));
  await ctx.db
    .update(chaosDrills)
    .set({ createdBy: katherine.id, lastRunId: lastDrill.id, lastRunAt: new Date(lastDrill.start), createdAt: new Date(drillRuns[0]!.start - DAY), updatedAt: new Date(drillRuns[0]!.start - DAY) })
    .where(eq(chaosDrills.id, drill.id as string));

  // --- the finished game day: checklist, timeline, results and after-action report ------------------------
  const podDayRun = runs.podKill[1]!;
  const dayDrill = drillRuns[2]!;
  const note = (at: number, kind: GamedayNote['kind'], text: string, who: Person | null): GamedayNote => ({
    id: randomUUID(),
    at: iso(at),
    kind,
    text,
    userId: who?.id ?? null,
    userName: who?.name ?? null,
  });
  const checkedBy = [grace, grace, katherine, grace, katherine];
  const paymentsChecklist: GamedayChecklistItem[] = (paymentsDay.checklist as GamedayChecklistItem[]).map((c, i) => ({
    ...c,
    done: true,
    doneBy: checkedBy[i % checkedBy.length]!.name,
    doneAt: iso(G - (20 - i * 3) * MIN),
  }));
  const dayEnd = G + 40 * MIN;
  const paymentsTimeline: GamedayNote[] = [
    ...paymentsChecklist.map((c, i) => note(G - (20 - i * 3) * MIN, 'event', `Checked "${c.text}"`, checkedBy[i % checkedBy.length]!)),
    note(
      G - 3 * MIN,
      'note',
      'Hypothesis: losing 1 of 3 payments pods costs a few seconds of errors and the new pod-restart monitor pages Katherine within 2 minutes.',
      katherine,
    ),
    note(G, 'event', `Game day started by ${grace.name}`, grace),
    note(G + 5 * MIN, 'event', `Started experiment "${podKill.name}"`, grace),
    note(podDayRun.end, 'event', `Experiment "${podKill.name}" failed; 0 of 1 expected detection fired`, null),
    note(
      G + 9 * MIN,
      'note',
      'No page. Kubernetes replaced the pod within seconds and the new pod starts at 0 restarts, so the restart monitor never moves. We need to alert on available vs desired replicas instead.',
      katherine,
    ),
    note(G + 11 * MIN, 'note', `Payments availability peaked at ${peakBurn(podDayRun, 'payments-slo')}× burn, so the service itself held. The gap is detection, not resilience.`, ada),
    note(drillDayStart, 'event', `Started fire drill "${drill.name}"`, grace),
    note(G + 21 * MIN, 'note', 'My SMS failed: Twilio rejected the number on my profile. Fixing it now.', alan),
    note(drillDayStart + 940 * SEC, 'event', `Fire drill "${drill.name}": ${ada.name} acknowledged after 15 m 40 s (first page after 3 s)`, null),
    note(
      G + 33 * MIN,
      'note',
      "Steps 1 and 2 went unanswered: Katherine was busy with the pod kill and Alan's SMS bounced. Ada picked it up at step 3, 15 minutes in.",
      grace,
    ),
    note(dayEnd, 'event', `Game day ended by ${grace.name}`, grace),
  ];
  const paymentsItems: GamedayItem[] = (paymentsDay.items as GamedayItem[]).map((i) =>
    i.kind === 'experiment' ? { ...i, runId: podDayRun.row.id!, status: podDayRun.verdict } : { ...i, runId: dayDrill.id, status: 'acknowledged' },
  );
  const report = await buildAfterActionReport(ctx, {
    id: paymentsDay.id as string,
    name: paymentsDay.name as string,
    participants: paymentsDay.participants as string[],
    startedAt: new Date(G),
    endedAt: new Date(dayEnd),
  });
  report.actionItems = [
    ...report.actionItems.map((a) =>
      a.text.startsWith('Paging readiness:') ? { ...a, owner: alan.name, done: true } : a.text.startsWith('Not detected:') ? { ...a, owner: katherine.name } : a,
    ),
    { id: randomUUID(), text: 'Alert on available vs desired replicas for payments-api (available < desired for 2 min)', owner: katherine.name, done: false },
    { id: randomUUID(), text: `Re-run "${podKill.name}" once the replicas alert ships`, owner: grace.name, done: false },
  ];
  report.generatedAt = iso(dayEnd);
  await ctx.db
    .update(chaosGamedays)
    .set({
      status: 'completed',
      checklist: paymentsChecklist,
      items: paymentsItems,
      timeline: paymentsTimeline,
      report,
      startedAt: new Date(G),
      endedAt: new Date(dayEnd),
      createdBy: grace.id,
      createdAt: new Date(G - 3 * DAY),
      updatedAt: new Date(dayEnd),
    })
    .where(eq(chaosGamedays.id, paymentsDay.id as string));

  // The upcoming one: the first two pre-flight steps are done.
  const prepAt = now - DAY;
  const checkoutChecklist: GamedayChecklistItem[] = (checkoutDay.checklist as GamedayChecklistItem[]).map((c, i) =>
    i < 2 ? { ...c, done: true, doneBy: grace.name, doneAt: iso(prepAt + i * 4 * MIN) } : c,
  );
  await ctx.db
    .update(chaosGamedays)
    .set({
      checklist: checkoutChecklist,
      timeline: checkoutChecklist.filter((c) => c.done).map((c, i) => note(prepAt + i * 4 * MIN, 'event', `Checked "${c.text}"`, grace)),
      createdBy: katherine.id,
      createdAt: new Date(now - 2 * DAY),
      updatedAt: new Date(prepAt + 4 * MIN),
    })
    .where(eq(chaosGamedays.id, checkoutDay.id as string));

  // Start and end markers on the APM service pages, the Events explorer and metric graphs.
  await recordChangeEvents(
    ctx,
    allRuns.flatMap((r) => r.changes),
  ).catch((err: unknown) => kit.log(`Chaos demo: change events not recorded (${errorText(err)})`));

  return 'Chaos:        3 production experiments with a month of runs, a fire drill and 2 game days (/chaos)';
}
