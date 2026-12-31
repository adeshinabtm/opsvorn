import { describe, expect, it } from 'vitest';
import { AGENT_VERSION, checkRuns, hostReports } from '../scripts/demo-agent';
import { demoAlertSource } from '../scripts/demo-paging';
import { createShop } from '../scripts/demo-shop';
import { VERSION } from '../src/version';
import { parseCheckRuns } from '../src/telemetry/intake/datadog';
import { agentHeartbeats } from '../src/telemetry/wire/host-metadata';

describe('website demo samples', () => {
  it('reports Opsvorn hosts and check names without renaming the real compatibility wire format', () => {
    const now = Date.UTC(2026, 10, 8, 12);
    const shop = createShop(now);
    const hosts = hostReports(shop, now);
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts.every((host) => host.source === 'opsvorn-agent' && host.meta?.agentVersion === VERSION)).toBe(true);
    expect(AGENT_VERSION).toBe(VERSION);
    const runs = checkRuns(now);
    expect(runs.some((run) => run.check === 'opsvorn.agent.up')).toBe(true);
    expect(runs.some((run) => run.check === 'datadog.agent.up')).toBe(false);
    expect(parseCheckRuns(runs, now).records.some((metric) => metric.name === 'opsvorn.agent.up.status')).toBe(true);
    expect(agentHeartbeats(runs, new Map(), now)).toEqual([]);
    const real = [{ check: 'datadog.agent.up', host_name: 'real-host', status: 0, timestamp: now / 1000 }];
    expect(agentHeartbeats(real, new Map(), now)).toEqual([{ name: 'real-host', source: 'datadog-agent', agent: true, seenAt: now }]);
    expect(parseCheckRuns(real, now).records[0]?.name).toBe('datadog.agent.up.status');
  });

  it('hides external brands in ordinary alert rows without changing the routing identifiers', () => {
    for (const preset of ['datadog', 'newrelic', 'sentry', 'uptimerobot', 'pagerduty', 'alertmanager', 'grafana', 'opsgenie', 'dynatrace', 'splunk']) expect(demoAlertSource(preset)).toBe('webhook');
    for (const source of ['monitor', 'email', 'webhook', 'incident']) expect(demoAlertSource(source)).toBe(source);
  });
});
