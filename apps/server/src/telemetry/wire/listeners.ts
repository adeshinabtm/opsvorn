// The wire listeners' entries in GET /telemetry/setup (see ../intake/listeners.ts).
import type { IntakeListener, ListenerSetup } from '../../shared/intake';
import { apmAgentSettings } from './agent-port';
import { fluentSettings } from './fluent';
import { otlpGrpcSettings } from './grpc-otlp';
import { listenerStatus, type ListenerSettings } from './listener-util';

/** A listener as configured, with the bound port and any startup error once it has started. */
function entry(id: IntakeListener, settings: ListenerSettings<unknown>, more: Pick<ListenerSetup, 'extra' | 'tls'> = {}): ListenerSetup {
  const status = listenerStatus(id);
  const enabled = settings.config !== null || settings.error !== null;
  const setup: ListenerSetup = { enabled, host: settings.host, port: status?.port ?? settings.port, ...(enabled ? more : {}) };
  const problem = status?.error ?? settings.error;
  if (problem) setup.error = problem;
  return setup;
}

export function wireListeners(env: NodeJS.ProcessEnv = process.env): Partial<Record<IntakeListener, ListenerSetup>> {
  const grpc = otlpGrpcSettings(env);
  const fluent = fluentSettings(env);
  return {
    otlpGrpc: entry('otlpGrpc', grpc, { tls: Boolean(grpc.config?.tls) }),
    apmAgent: entry('apmAgent', apmAgentSettings(env)),
    // The guide shows the shared_key and username/password settings the forward outputs need.
    fluent: entry('fluent', fluent, { tls: Boolean(fluent.config?.tls), extra: { sharedKey: Boolean(fluent.config?.sharedKey), credentials: Boolean(fluent.config?.user) } }),
  };
}
