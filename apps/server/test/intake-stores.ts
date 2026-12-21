// Recording replacements for the telemetry stores, used by the intake tests through vi.mock:
//   vi.mock('../src/telemetry/metrics/store', () => import('./intake-stores').then((m) => m.metricsStore));
// Must not import application code (it is loaded while the real store modules are being mocked).
import type { LogInput, MetricSample, SpanInput, WriteResult } from '../src/telemetry/types';

type Mode = 'accept' | 'throw' | { reject: number; error?: string };

export const stores = {
  metrics: [] as MetricSample[],
  logs: [] as LogInput[],
  spans: [] as SpanInput[],
  /** How the next writes behave: store everything, throw, or reject the first N records of each call. */
  mode: 'accept' as Mode,
  calls: 0,
  reset(): void {
    this.metrics.length = 0;
    this.logs.length = 0;
    this.spans.length = 0;
    this.mode = 'accept';
    this.calls = 0;
  },
};

function writer<T>(list: T[]) {
  return async (_ctx: unknown, records: T[]): Promise<WriteResult> => {
    stores.calls++;
    const mode = stores.mode;
    if (mode === 'throw') throw new Error('store unavailable (test)');
    const rejected = typeof mode === 'object' ? Math.min(mode.reject, records.length) : 0;
    list.push(...records.slice(rejected));
    return { accepted: records.length - rejected, rejected, errors: rejected ? [typeof mode === 'object' ? mode.error ?? 'rejected (test)' : ''] : undefined };
  };
}

export const metricsStore = { writeMetrics: writer(stores.metrics) };
export const logsStore = { writeLogs: writer(stores.logs) };
export const tracesStore = { writeSpans: writer(stores.spans) };
