import type { MonitorStatus, ResultStatus } from '../shared/types';

export interface LocationState {
  locationId: string;
  status: 'pending' | 'up' | 'down';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastResultAt: Date | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
}

export interface Thresholds {
  failureThreshold: number;
  recoveryThreshold: number;
}

export interface EvalMonitor {
  locations: string[];
  minFailingLocations: number;
  degradedThresholdMs: number | null;
  intervalSeconds: number;
}

export interface Evaluation {
  status: 'pending' | 'up' | 'down' | 'degraded';
  failing: string[];
  active: number;
  message: string;
}

/** Applies one probe result to a location's consecutive-result state machine. */
export function applyResult(
  prev: LocationState | undefined,
  locationId: string,
  result: { status: ResultStatus; latencyMs: number; message: string; at: Date },
  t: Thresholds,
): LocationState {
  const base: LocationState = prev ?? {
    locationId,
    status: 'pending',
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastResultAt: null,
    lastLatencyMs: null,
    lastMessage: null,
  };
  const common = { lastResultAt: result.at, lastLatencyMs: result.latencyMs, lastMessage: result.message };
  if (result.status === 'down') {
    const failures = base.consecutiveFailures + 1;
    return {
      ...base,
      ...common,
      status: failures >= Math.max(1, t.failureThreshold) ? 'down' : base.status,
      consecutiveFailures: failures,
      consecutiveSuccesses: 0,
    };
  }
  const successes = base.consecutiveSuccesses + 1;
  return {
    ...base,
    ...common,
    status: base.status === 'down' && successes < Math.max(1, t.recoveryThreshold) ? 'down' : 'up',
    consecutiveFailures: 0,
    consecutiveSuccesses: successes,
  };
}

export function staleAfterMs(intervalSeconds: number): number {
  return Math.max(intervalSeconds * 3, intervalSeconds + 120) * 1000;
}

/** Combines per-location states into one monitor status using a location quorum. */
export function evaluateMonitor(states: LocationState[], m: EvalMonitor, now: Date): Evaluation {
  const staleMs = staleAfterMs(m.intervalSeconds);
  const relevant = states.filter(
    (s) => m.locations.includes(s.locationId) && s.lastResultAt && now.getTime() - s.lastResultAt.getTime() <= staleMs,
  );
  if (!relevant.length) return { status: 'pending', failing: [], active: 0, message: 'Waiting for first results' };
  const failing = relevant.filter((s) => s.status === 'down');
  const required = Math.max(1, Math.min(m.minFailingLocations, relevant.length));
  if (failing.length >= required) {
    const first = failing[0]!.lastMessage ?? 'Check failed';
    return {
      status: 'down',
      failing: failing.map((s) => s.locationId),
      active: relevant.length,
      message: relevant.length > 1 ? `Failing from ${failing.length}/${relevant.length} locations: ${first}` : first,
    };
  }
  const decided = relevant.filter((s) => s.status !== 'pending');
  if (!decided.length) return { status: 'pending', failing: [], active: relevant.length, message: 'Confirming status' };
  const ups = decided.filter((s) => s.status === 'up' && s.lastLatencyMs !== null);
  if (m.degradedThresholdMs && ups.length) {
    const avg = ups.reduce((sum, s) => sum + (s.lastLatencyMs ?? 0), 0) / ups.length;
    if (avg > m.degradedThresholdMs) {
      return {
        status: 'degraded',
        failing: [],
        active: relevant.length,
        message: `Latency ${Math.round(avg)}ms exceeds ${m.degradedThresholdMs}ms`,
      };
    }
  }
  const latest = [...decided].sort((a, b) => b.lastResultAt!.getTime() - a.lastResultAt!.getTime())[0]!;
  return { status: 'up', failing: [], active: relevant.length, message: latest.lastMessage ?? 'OK' };
}

export type TransitionKind = 'down' | 'recovered' | 'degraded' | 'none';

export function transitionKind(prev: MonitorStatus, next: MonitorStatus): TransitionKind {
  if (prev === next) return 'none';
  if (next === 'down') return 'down';
  if (prev === 'down' && (next === 'up' || next === 'degraded')) return 'recovered';
  if (prev === 'up' && next === 'degraded') return 'degraded';
  if (prev === 'degraded' && next === 'up') return 'recovered';
  return 'none';
}
