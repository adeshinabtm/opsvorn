import type { ImportFile, ImportOptions, ImportResult } from './common';
import { importDatadog } from './datadog';
import { importGrafana } from './grafana';
import { importPrometheus } from './prometheus';

/** Importers for files exported from another tool. Each one recognizes every kind of file that its tool exports. */
export const FILE_IMPORTERS = {
  datadog: { from: 'Datadog monitors, dashboards and synthetic tests', run: importDatadog },
  grafana: { from: 'Grafana dashboards and alert rules', run: importGrafana },
  prometheus: { from: 'Prometheus, Mimir and Loki alerting rules', run: importPrometheus },
} satisfies Record<string, { from: string; run: (files: ImportFile[], opts?: ImportOptions) => ImportResult }>;

export type FileImporter = keyof typeof FILE_IMPORTERS;
