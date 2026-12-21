import { describe, expect, it } from 'vitest';
import { applyResult, evaluateMonitor, staleAfterMs, transitionKind, type LocationState } from '../src/engine/evaluator';
import type { MonitorStatus } from '../src/shared/types';

const now = new Date('2026-06-01T12:00:00Z');
const thresholds = { failureThreshold: 3, recoveryThreshold: 2 };
const result = (status: 'up' | 'down', latencyMs = 100) => ({ status, latencyMs, message: status === 'up' ? '200 OK' : 'HTTP 503', at: now });

function run(statuses: Array<'up' | 'down'>, start?: LocationState): LocationState {
  let s = start;
  for (const status of statuses) s = applyResult(s, 'us-east', result(status), thresholds);
  return s!;
}

describe('per-location state machine', () => {
  it('needs consecutive failures before a location goes down', () => {
    expect(run(['up', 'down', 'down']).status).toBe('up');
    const down = run(['up', 'down', 'down', 'down']);
    expect(down.status).toBe('down');
    expect(down.consecutiveFailures).toBe(3);
  });

  it('resets the failure streak on success', () => {
    const s = run(['up', 'down', 'down', 'up', 'down', 'down']);
    expect(s.status).toBe('up');
    expect(s.consecutiveFailures).toBe(2);
  });

  it('needs consecutive successes to recover', () => {
    const down = run(['down', 'down', 'down']);
    expect(run(['up'], down).status).toBe('down');
    expect(run(['up', 'up'], down).status).toBe('up');
    expect(run(['up', 'down', 'up'], down).status).toBe('down');
  });

  it('stays pending for a new location until the failure threshold is met', () => {
    expect(run(['down']).status).toBe('pending');
    expect(run(['up']).status).toBe('up');
  });
});

describe('multi-location evaluation', () => {
  const state = (locationId: string, status: LocationState['status'], extra: Partial<LocationState> = {}): LocationState => ({
    locationId,
    status,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastResultAt: now,
    lastLatencyMs: 120,
    lastMessage: status === 'down' ? 'HTTP 503' : '200 OK',
    ...extra,
  });
  const monitor = { locations: ['us', 'eu', 'ap'], minFailingLocations: 2, degradedThresholdMs: null, intervalSeconds: 60 };

  it('requires a quorum of failing locations', () => {
    expect(evaluateMonitor([state('us', 'down'), state('eu', 'up'), state('ap', 'up')], monitor, now).status).toBe('up');
    const e = evaluateMonitor([state('us', 'down'), state('eu', 'down'), state('ap', 'up')], monitor, now);
    expect(e).toMatchObject({ status: 'down', failing: ['us', 'eu'], active: 3, message: 'Failing from 2/3 locations: HTTP 503' });
  });

  it('caps the quorum at the number of reporting locations', () => {
    expect(evaluateMonitor([state('us', 'down')], monitor, now)).toMatchObject({ status: 'down', message: 'HTTP 503' });
  });

  it('ignores stale results and locations the monitor does not use', () => {
    const old = new Date(now.getTime() - staleAfterMs(60) - 1);
    const e = evaluateMonitor([state('us', 'down', { lastResultAt: old }), state('eu', 'up'), state('mars', 'down')], monitor, now);
    expect(e).toMatchObject({ status: 'up', active: 1 });
    expect(evaluateMonitor([state('us', 'up', { lastResultAt: old })], monitor, now).status).toBe('pending');
  });

  it('stays pending while every location is still confirming', () => {
    expect(evaluateMonitor([state('us', 'pending'), state('eu', 'pending')], monitor, now).status).toBe('pending');
  });

  it('reports degraded when average latency exceeds the threshold', () => {
    const e = evaluateMonitor(
      [state('us', 'up', { lastLatencyMs: 900 }), state('eu', 'up', { lastLatencyMs: 700 })],
      { ...monitor, degradedThresholdMs: 500 },
      now,
    );
    expect(e).toMatchObject({ status: 'degraded', message: 'Latency 800ms exceeds 500ms' });
  });
});

describe('status transitions', () => {
  it.each<[MonitorStatus, MonitorStatus, string]>([
    ['up', 'down', 'down'],
    ['pending', 'down', 'down'],
    ['degraded', 'down', 'down'],
    ['down', 'up', 'recovered'],
    ['down', 'degraded', 'recovered'],
    ['degraded', 'up', 'recovered'],
    ['up', 'degraded', 'degraded'],
    ['pending', 'up', 'none'],
    ['up', 'maintenance', 'none'],
    ['down', 'down', 'none'],
  ])('%s -> %s is %s', (prev, next, kind) => {
    expect(transitionKind(prev, next)).toBe(kind);
  });
});
