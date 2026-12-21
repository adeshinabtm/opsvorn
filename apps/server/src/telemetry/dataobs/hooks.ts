// What happens after a batch of OpenLineage / dbt events was stored: telemetry for finished runs
// and written datasets, then the monitors of the touched jobs and datasets (so failures page now,
// not at the next evaluation tick). Never throws: ingestion must not fail because of a hook.
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { emitDatasetTelemetry, emitRuns } from './emit';
import type { Touched } from './ingest';
import { evaluateMonitors } from './monitors';

export async function afterIngest(ctx: Ctx, touched: Touched): Promise<void> {
  try {
    if (touched.terminalRuns.size) await emitRuns(ctx, [...touched.terminalRuns]);
    if (touched.writes.length || touched.schemaChanges.length) await emitDatasetTelemetry(ctx, touched);
  } catch (err) {
    ctx.log.warn('dataobs: emitting telemetry failed', { error: errorMessage(err) });
  }
  try {
    if (touched.jobs.size || touched.datasets.size) await evaluateMonitors(ctx, { jobs: touched.jobs, datasets: touched.datasets });
  } catch (err) {
    ctx.log.warn('dataobs: evaluating monitors after ingest failed', { error: errorMessage(err) });
  }
}
