import type { TelemetryRuntime } from '../telemetry/runtime';
import './errorsink';
import { checkSlaBreaches } from './sla';
import { pollTickets } from './tickets';

/** Background work of case management (the bus listeners start with the API routes, like incidents). */
export const casesRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Pull status and comments from Jira/ServiceNow for tickets whose webhooks may not reach Opsvorn.
    { name: 'cases-ticket-poll', intervalMs: 120_000, leaderOnly: true, fn: () => pollTickets(ctx, 50), firstDelayMs: 20_000 },
    { name: 'cases-sla', intervalMs: 60_000, leaderOnly: true, fn: () => checkSlaBreaches(ctx), firstDelayMs: 10_000 },
  ],
  services: () => [],
};
