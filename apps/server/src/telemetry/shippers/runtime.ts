// Background work of the shippers area (see ../runtime.ts): the syslog and Graphite listeners
// (opt-in by env) and the periodic write of platform drain delivery stats.
import { errorMessage } from '../../lib/util';
import { usageMeter } from '../intake/usage';
import type { TelemetryRuntime, TelemetryService } from '../runtime';
import { graphiteConfig, syslogConfig } from './config';
import { flushDrainActivity } from './drains/store';
import { GraphiteListener } from './graphite-listener';
import { SyslogListener } from './syslog-listener';

export const shippersRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Drain stats are kept in memory and written on state changes; this writes the rest.
    { name: 'shippers-drain-stats', intervalMs: 30_000, leaderOnly: false, firstDelayMs: 30_000, fn: () => flushDrainActivity(ctx) },
  ],
  services: (ctx) => {
    const listeners: Array<SyslogListener | GraphiteListener> = [];
    const syslog = syslogConfig();
    if (syslog && (syslog.port !== null || syslog.tlsPort !== null)) listeners.push(new SyslogListener(ctx, syslog));
    else if (syslog) for (const p of syslog.problems) ctx.log.warn(`syslog listener not started: ${p}`);
    const graphite = graphiteConfig();
    if (graphite) listeners.push(new GraphiteListener(ctx, graphite));
    else if (process.env.OPSVORN_GRAPHITE_PORT?.trim()) ctx.log.warn('graphite listener not started: OPSVORN_GRAPHITE_PORT must be a port number (1-65535)');
    const services: TelemetryService[] = listeners.map((l) => ({
      name: l instanceof SyslogListener ? 'shippers-syslog' : 'shippers-graphite',
      start: async () => {
        try {
          await l.start();
        } catch (err) {
          await l.stop().catch(() => undefined);
          throw err;
        }
      },
      // Writes what is buffered; the usage it records is flushed here since the intake usage
      // service may already have closed its meter.
      stop: async () => {
        await l.stop();
        await usageMeter(ctx)
          .flush()
          .catch((err: unknown) => ctx.log.warn(`shippers: usage flush failed: ${errorMessage(err)}`));
      },
    }));
    services.push({ name: 'shippers-drains', start: async () => undefined, stop: () => flushDrainActivity(ctx) });
    return services;
  },
};
