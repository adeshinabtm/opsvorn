import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { logPipelines } from '../src/db/schema';
import { invalidatePipelines } from '../src/telemetry/logs/pipelines';
import { writeLogs } from '../src/telemetry/logs/store';
import { type IngestTap, type LogTapBatch, registerIngestTap, type SpanTapBatch } from '../src/telemetry/taps';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput } from '../src/telemetry/types';
import { span } from './apm-fixtures';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
const removers: Array<() => void> = [];

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
});

afterAll(async () => {
  await opsvorn?.close();
});

afterEach(() => {
  for (const remove of removers.splice(0)) remove();
});

function tap(t: IngestTap) {
  removers.push(registerIngestTap(t));
}

function rec(over: Partial<LogInput> = {}): LogInput {
  return { timestamp: Date.now() - 60_000, status: 'info', message: 'hello', service: 'web', host: 'web-1', source: 'app', env: 'prod', attributes: {}, tags: {}, traceId: null, spanId: null, ...over };
}

describe('ingest taps', () => {
  it('see processed logs, including logs that exclusion processors then drop', async () => {
    await opsvorn.ctx.db.insert(logPipelines).values({
      name: 'Noise',
      filter: '',
      enabled: true,
      position: 0,
      processors: [
        { type: 'exclusion', query: 'status:debug', rate: 0 },
        { type: 'set_attribute', attributes: { checked: true } },
      ] as unknown as Record<string, unknown>[],
    });
    invalidatePipelines(opsvorn.ctx);
    const seen: LogTapBatch[] = [];
    tap({ name: 'test', db: opsvorn.ctx.db, logs: (b) => seen.push(b) });

    const res = await writeLogs(opsvorn.ctx, [rec({ message: 'kept' }), rec({ status: 'debug', message: 'excluded' }), 'bad' as unknown as LogInput]);

    expect(res).toMatchObject({ accepted: 2, rejected: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.logs.map((l) => l.message)).toEqual(['kept', 'excluded']);
    expect(seen[0]!.logs[0]!.attributes).toMatchObject({ checked: true });
  });

  it('see each stored span once, and sampled-out spans as not kept', async () => {
    const seen: SpanTapBatch[] = [];
    tap({ name: 'test', db: opsvorn.ctx.db, spans: (b) => seen.push(b) });
    const batch = [span({ service: 'tap-svc', kind: 'server' }), span({ service: 'tap-svc' })];

    await writeSpans(opsvorn.ctx, batch);
    await writeSpans(opsvorn.ctx, batch);
    await writeSpans(opsvorn.ctx, [span({ service: 'tap-svc', kind: 'server' })], { keep: false, weight: 5 });

    expect(seen.map((b) => [b.spans.length, b.weight, b.kept])).toEqual([
      [2, 1, true],
      [1, 5, false],
    ]);
  });

  it('skip taps bound to another database and never fail ingestion', async () => {
    const seen: string[] = [];
    tap({ name: 'other-db', db: {} as IngestTap['db'], logs: () => seen.push('other') });
    tap({
      name: 'broken',
      logs: () => {
        throw new Error('boom');
      },
    });
    tap({ name: 'ok', logs: (b) => seen.push(`ok:${b.logs.length}`) });

    await expect(writeLogs(opsvorn.ctx, [rec()])).resolves.toMatchObject({ accepted: 1, rejected: 0 });
    expect(seen).toEqual(['ok:1']);
  });
});
