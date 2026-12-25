// Prometheus and Loki alert rules turned into monitors.
import { describe, expect, it } from 'vitest';
import { IMPORTED_FROM_ANNOTATION, specProblem } from '../src/gitops/importers/common';
import { importPrometheus } from '../src/gitops/importers/prometheus';

const RULES = `
groups:
  - name: checkout
    rules:
      - record: job:http_errors:ratio5m
        expr: sum by (job) (rate(http_requests_total{code=~"5.."}[5m])) / sum by (job) (rate(http_requests_total[5m]))
      - alert: HighErrorRate
        expr: job:http_errors:ratio5m{job="checkout"} > 0.05
        for: 10m
        labels: { severity: page, team: payments }
        annotations:
          summary: 'High error rate on {{ $labels.job }}'
          description: 'Errors are at {{ $value | humanizePercentage }}.'
          runbook_url: https://runbooks.example.com/errors
      - alert: InstanceDown
        expr: up == 0
        for: 5m
        labels: { severity: critical }
      - alert: ApiMissing
        expr: absent(up{job="api"})
        for: 15m
      - alert: DiskWillFill
        expr: predict_linear(node_filesystem_avail_bytes{mountpoint="/"}[6h], 24*3600) < 0
        for: 1h
        labels: { severity: warning }
      - alert: Odd
        expr: holt_winters(foo[1h], 0.5, 0.5) > 3
`;

const LOKI = `
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata: { name: logs }
spec:
  groups:
    - name: logs
      rules:
        - alert: ErrorLogs
          expr: sum by (app) (count_over_time({app="checkout"} |= "error" [5m])) > 20
          labels: { severity: warning }
`;

describe('Prometheus importer', () => {
  const result = importPrometheus(
    [{ name: 'checkout.yml', text: RULES }, { name: 'logs.yaml', text: LOKI }],
    { channelMap: { 'team=payments': 'payments-slack', default: 'ops-email' } },
  );
  const monitor = (name: string) => result.documents.find((d) => d.metadata.name === name)! as any;

  it('converts rules to monitors that pass validation', () => {
    expect(result.format).toBe('prometheus');
    expect(result.documents.map((d) => d.metadata.name)).toEqual(['high-error-rate', 'instance-down', 'api-missing', 'disk-will-fill', 'error-logs']);
    for (const d of result.documents) expect([d.metadata.name, specProblem(d.kind, { ...d.spec })]).toEqual([d.metadata.name, null]);
  });

  it('puts recorded queries into the alerts that use them', () => {
    const { spec, metadata } = monitor('high-error-rate');
    expect(metadata.annotations[IMPORTED_FROM_ANNOTATION]).toBe('prometheus:checkout/HighErrorRate');
    expect(spec).toMatchObject({ name: 'HighErrorRate', type: 'metric', severity: 'critical', tags: ['team:payments'], channels: ['payments-slack'] });
    expect(spec.config).toMatchObject({
      queries: [{ source: 'metrics', query: 'sum:http_requests_total{code:5??, job:checkout} by {job}.as_rate() / sum:http_requests_total{job:checkout} by {job}.as_rate()' }],
      window: 600,
      comparator: '>',
      thresholds: { critical: 0.05 },
      multiAlert: true,
      message: 'High error rate on {{group.job}}\n\nErrors are at {{value}}.\n\nRunbook: https://runbooks.example.com/errors',
    });
  });

  it('keeps how long a condition must hold, missing data and forecasts', () => {
    expect(monitor('instance-down').spec).toMatchObject({ severity: 'critical', channels: ['ops-email'], config: { window: 300, aggregation: 'max', comparator: '<=', thresholds: { critical: 0 } } });
    expect(monitor('api-missing').spec.config).toMatchObject({ window: 900, thresholds: { critical: 1 }, comparator: '<', noData: { action: 'alert', afterSeconds: 900 } });
    expect(monitor('disk-will-fill').spec).toMatchObject({ severity: 'warning', config: { detection: { mode: 'forecast', lookbackSeconds: 21_600, horizonSeconds: 86_400 }, comparator: '<', thresholds: { critical: 0 } } });
  });

  it('reads Loki rules in a Kubernetes resource as log monitors', () => {
    expect(monitor('error-logs').spec).toMatchObject({
      type: 'log',
      config: { queries: [{ source: 'logs', query: '(service:checkout OR app:checkout) "error"', groupBy: ['service'], measure: { agg: 'count' } }], window: 300, aggregation: 'sum', thresholds: { critical: 20 } },
    });
  });

  it('says what it left out, and why a file gave nothing', () => {
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'Monitor', name: 'Odd', message: expect.stringMatching(/holt_winters\(\) has no equivalent.*holt_winters\(foo/) })]);
    const alertmanager = importPrometheus([{ name: 'alertmanager.yml', text: 'route: { receiver: default }\nreceivers: [{ name: default }]' }], {});
    expect(alertmanager.documents).toEqual([]);
    expect(alertmanager.skipped).toEqual([{ name: 'alertmanager.yml', message: expect.stringContaining('This is an Alertmanager configuration') }]);
    expect(importPrometheus([{ name: 'a.yaml', text: 'groups: [' }, { name: 'b.yaml', text: 'hello: world' }]).skipped).toEqual([
      { name: 'a.yaml', message: expect.stringContaining("can't be read as YAML or JSON") },
      { name: 'b.yaml', message: 'No alerting rules were found in this file' },
    ]);
  });

  it('leaves the channels out when none are mapped', () => {
    expect(importPrometheus([{ text: RULES }], {}).documents[0]!.spec).not.toHaveProperty('channels');
  });
});
