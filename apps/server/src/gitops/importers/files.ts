import type { ImportFile, ImportOptions, ImportResult } from './common';
import { importDatadog } from './datadog';
import { importDynatrace } from './dynatrace';
import { importGrafana } from './grafana';
import { importNewRelic } from './newrelic';
import { importPrometheus } from './prometheus';
import { importSplunk } from './splunk';

/** Importers for files exported from another tool. Each one recognizes every kind of file that its tool exports. */
export const FILE_IMPORTERS = {
  datadog: { from: 'Datadog monitors, dashboards and synthetic tests', run: importDatadog },
  dynatrace: { from: 'Dynatrace metric events, dashboards and synthetic monitors', run: importDynatrace },
  grafana: { from: 'Grafana dashboards and alert rules', run: importGrafana },
  newrelic: { from: 'New Relic alert conditions, dashboards and synthetic monitors', run: importNewRelic },
  prometheus: { from: 'Prometheus, Mimir and Loki alerting rules', run: importPrometheus },
  splunk: { from: 'Splunk alerts and dashboards', run: importSplunk },
} satisfies Record<string, { from: string; run: (files: ImportFile[], opts?: ImportOptions) => ImportResult }>;

export type FileImporter = keyof typeof FILE_IMPORTERS;
