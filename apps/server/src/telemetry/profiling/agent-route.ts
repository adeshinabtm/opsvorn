// The Datadog Agent's profiling endpoint (`POST /profiling/v1/input`, multipart) on the APM agent
// port and under /datadog/:apiKey on the main port, so profilers configured with an agent URL
// (DD_AGENT_HOST, DD_TRACE_AGENT_URL) upload to Opsvorn the same way their tracers send spans.
import { registerAgentPortRoute } from '../wire/dd-routes';
import { DD_AGENT_PROFILE_PATH, registerProfilingIntake } from './intake';

registerAgentPortRoute(
  (app, { ctx, limits }) => registerProfilingIntake(app, ctx, limits, { bodyLimit: limits.maxBodyBytes }, { agentPort: true }),
  [DD_AGENT_PROFILE_PATH],
);
