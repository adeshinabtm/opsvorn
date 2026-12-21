// Background loops of LLM Observability: metric emission and retention (leader only) and the
// per-model baselines used by the slow/expensive checks (every instance, since ingest reads them).
import type { TelemetryRuntime } from '../runtime';
import { refreshLlmBaselines } from './baselines';
import { emitLlmMetrics } from './metrics';
import { applyLlmRetention } from './retention';

export const llmRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'llm.metrics',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: async () => {
        const run = await emitLlmMetrics(ctx);
        if (run.rejected) ctx.log.debug('llm metrics: samples rejected', run);
      },
    },
    {
      name: 'llm.baselines',
      intervalMs: 5 * 60_000,
      leaderOnly: false,
      firstDelayMs: 5_000,
      fn: () => refreshLlmBaselines(ctx),
    },
    {
      name: 'llm.retention',
      intervalMs: 60 * 60_000,
      leaderOnly: true,
      firstDelayMs: 90_000,
      fn: async () => {
        const run = await applyLlmRetention(ctx);
        if (run.spans || run.traces || run.evaluations) ctx.log.debug('llm retention', run);
      },
    },
  ],
  services: () => [],
};
