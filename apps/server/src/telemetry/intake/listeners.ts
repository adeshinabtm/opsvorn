// Settings of the non-HTTP intake listeners, reported to the UI by GET /telemetry/setup.
import type { IntakeListener, ListenerSetup } from '../../shared/intake';
import { graphiteListenerSetup, syslogListenerSetup } from '../shippers/config';
import { wireListeners } from '../wire/listeners';

/**
 * One entry per listener that exists in this build, read from the same environment variables the
 * listener uses (a disabled listener reports enabled: false). Listener areas add their entry here.
 */
export function intakeListeners(env: NodeJS.ProcessEnv = process.env): Partial<Record<IntakeListener, ListenerSetup>> {
  const listeners: Partial<Record<IntakeListener, ListenerSetup>> = { ...wireListeners(env) };
  listeners.syslog = syslogListenerSetup(env);
  listeners.graphite = graphiteListenerSetup(env);
  return listeners;
}
