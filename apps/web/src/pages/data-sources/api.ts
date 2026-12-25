import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CreatedIngestKey,
  IngestKey,
  IntakeSetup,
  RetentionResponse,
  ScrapePreview,
  ScrapeTarget,
  ScrapeTargetInput,
  SourceSummary,
  UsageResponse,
} from '@shared/intake';
import type { TelemetryRetention } from '@shared/telemetry';
import { ApiError, http } from '../../lib/api';

export const intakeApi = {
  ingestKeys: () => http.get<IngestKey[]>('/ingest-keys'),
  createIngestKey: (name: string) => http.post<CreatedIngestKey>('/ingest-keys', { name }),
  renameIngestKey: (id: string, name: string) => http.patch<IngestKey>(`/ingest-keys/${id}`, { name }),
  revokeIngestKey: (id: string) => http.del(`/ingest-keys/${id}`),

  usage: (from: number, to: number) =>
    http.get<UsageResponse>('/telemetry/usage', {
      from: Math.round(from),
      to: Math.round(to),
    }),
  sources: () => http.get<SourceSummary[]>('/telemetry/sources'),
  setup: () => http.get<IntakeSetup>('/telemetry/setup'),
  saveBrowserOrigins: (origins: string[]) => http.put<{ origins: string[] }>('/telemetry/browser-origins', { origins }),
  retention: () => http.get<RetentionResponse>('/telemetry/retention'),
  saveRetention: (patch: Partial<TelemetryRetention>) => http.put<RetentionResponse>('/telemetry/retention', patch),

  scrapeTargets: () => http.get<ScrapeTarget[]>('/telemetry/scrape-targets'),
  createScrapeTarget: (input: ScrapeTargetInput) => http.post<ScrapeTarget>('/telemetry/scrape-targets', input),
  updateScrapeTarget: (id: string, input: Partial<ScrapeTargetInput>) => http.patch<ScrapeTarget>(`/telemetry/scrape-targets/${id}`, input),
  deleteScrapeTarget: (id: string) => http.del(`/telemetry/scrape-targets/${id}`),
  /** Fetches a target once without storing anything; pass `id` to reuse a saved target's secret headers. */
  testScrape: (input: Partial<ScrapeTargetInput> & { url: string; id?: string }) => http.post<ScrapePreview>('/telemetry/scrape-targets/test', input),
  scrapeNow: (id: string) => http.post<ScrapeTarget>(`/telemetry/scrape-targets/${id}/scrape`),
};

export const useIngestKeys = (enabled = true) =>
  useQuery({
    queryKey: ['ingest-keys'],
    queryFn: intakeApi.ingestKeys,
    enabled,
  });

export const useTelemetrySetup = () =>
  useQuery({
    queryKey: ['telemetry-setup'],
    queryFn: intakeApi.setup,
    staleTime: 5 * 60_000,
  });

export const useTelemetrySources = (refetchInterval = 15_000) =>
  useQuery({
    queryKey: ['telemetry-sources'],
    queryFn: intakeApi.sources,
    refetchInterval,
  });

export const useTelemetryUsage = (from: number, to: number) =>
  useQuery({
    queryKey: ['telemetry-usage', from, to],
    queryFn: () => intakeApi.usage(from, to),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });

export const useTelemetryRetention = () => useQuery({ queryKey: ['telemetry-retention'], queryFn: intakeApi.retention });

export const useScrapeTargets = () =>
  useQuery({
    queryKey: ['scrape-targets'],
    queryFn: intakeApi.scrapeTargets,
    refetchInterval: 15_000,
  });

export interface TestEventResult {
  sentAt: number;
  /** Records the intake accepted but storage rejected (partial success). */
  rejected: number;
  errors: string[];
}

/** Posts one OTLP/JSON log record and one gauge point through the public intake with the session cookie. */
export async function sendTestEvent(): Promise<TestEventResult> {
  const sentAt = Date.now();
  const nanos = `${sentAt}000000`;
  const resource = {
    attributes: [
      { key: 'service.name', value: { stringValue: 'opsvorn-test' } },
      { key: 'deployment.environment.name', value: { stringValue: 'test' } },
      {
        key: 'host.name',
        value: { stringValue: window.location.hostname || 'browser' },
      },
    ],
  };
  const scope = { name: 'opsvorn.data-sources', version: '1' };
  const logs = {
    resourceLogs: [
      {
        resource,
        scopeLogs: [
          {
            scope,
            logRecords: [
              {
                timeUnixNano: nanos,
                severityNumber: 9,
                severityText: 'INFO',
                body: {
                  stringValue: 'Test event sent from the Opsvorn Data sources page',
                },
                attributes: [{ key: 'opsvorn.test', value: { boolValue: true } }],
              },
            ],
          },
        ],
      },
    ],
  };
  const metrics = {
    resourceMetrics: [
      {
        resource,
        scopeMetrics: [
          {
            scope,
            metrics: [
              {
                name: 'opsvorn.test.event',
                description: 'Test events sent from the Data sources page',
                unit: '1',
                gauge: {
                  dataPoints: [
                    {
                      timeUnixNano: nanos,
                      asInt: '1',
                      attributes: [{ key: 'opsvorn.test', value: { stringValue: 'true' } }],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
  const results = await Promise.all([postOtlp('/v1/logs', logs), postOtlp('/v1/metrics', metrics)]);
  const errors = results.map((r) => r.errorMessage).filter((m): m is string => Boolean(m));
  return {
    sentAt,
    rejected: results.reduce((n, r) => n + r.rejected, 0),
    errors: [...new Set(errors)],
  };
}

async function postOtlp(path: string, body: unknown): Promise<{ rejected: number; errorMessage?: string }> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn intake');
  }
  const data = (await res.json().catch(() => ({}))) as {
    message?: string;
    error?: string;
    partialSuccess?: {
      rejectedLogRecords?: number | string;
      rejectedDataPoints?: number | string;
      errorMessage?: string;
    };
  };
  if (!res.ok) throw new ApiError(res.status, data.message ?? data.error ?? `Intake request failed (${res.status})`);
  const p = data.partialSuccess;
  return {
    rejected: Number(p?.rejectedLogRecords ?? p?.rejectedDataPoints ?? 0),
    errorMessage: p?.errorMessage || undefined,
  };
}
