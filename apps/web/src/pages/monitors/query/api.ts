// API client and hooks for telemetry monitors: live previews and per-group states.
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { MonitorGroupRow, MonitorPreview, TelemetryMonitorType } from '@shared/monitorquery';
import { http } from '../../../lib/api';
import { useDebounced } from '../../../lib/hooks';
import { previewPlan, type Cfg, type PreviewPlan } from './model';

export interface PreviewRequest {
  type: string;
  config: Record<string, unknown>;
  /** Range ending now, in ms (the form's range picker)… */
  rangeMs?: number;
  /** …or a fixed range (epoch ms), e.g. the detail page's. */
  from?: number;
  to?: number;
  monitorId?: string;
}

export const previewMonitor = (req: Omit<PreviewRequest, 'rangeMs'>) => http.post<MonitorPreview>('/monitors/preview', req);
export const monitorGroups = (id: string) => http.get<MonitorGroupRow[]>(`/monitors/${id}/groups`);

/** A preview that follows its request (debounce it upstream) and refreshes every minute. */
export function useMonitorPreview(req: PreviewRequest | null, opts: { refetch?: boolean } = {}) {
  const key = req ? JSON.stringify(req) : null;
  return useQuery({
    queryKey: ['monitor-preview', key],
    queryFn: () => {
      const { rangeMs, ...rest } = req!;
      const now = Date.now();
      return previewMonitor(rangeMs ? { ...rest, from: now - rangeMs, to: now } : rest);
    },
    enabled: Boolean(req),
    placeholderData: keepPreviousData,
    refetchInterval: opts.refetch === false ? false : 60_000,
    retry: false,
  });
}

export const useMonitorGroups = (id: string, enabled = true) =>
  useQuery({ queryKey: ['monitor', id, 'groups'], queryFn: () => monitorGroups(id), enabled, refetchInterval: 30_000 });

const HOUR = 3_600_000;

export const PREVIEW_RANGES = [
  { value: '1h', label: '1h', ms: HOUR },
  { value: '4h', label: '4h', ms: 4 * HOUR },
  { value: '1d', label: '1d', ms: 24 * HOUR },
  { value: '1w', label: '1w', ms: 7 * 24 * HOUR },
] as const;
export type PreviewRange = (typeof PREVIEW_RANGES)[number]['value'];

export interface TelemetryPreview {
  plan: PreviewPlan;
  range: PreviewRange;
  setRange: (r: PreviewRange) => void;
  query: UseQueryResult<MonitorPreview, Error>;
  /** The draft changed and the preview has not caught up yet. */
  settling: boolean;
}

const NO_PLAN: PreviewPlan = { config: null, blocked: null, evaluable: false };

/** The range a preview opens on: forecasts get as much history as they project ahead (up to a week). */
function defaultRange(config: Cfg | null): PreviewRange {
  const d = config?.detection as { mode?: string; horizonSeconds?: number } | undefined;
  if (d?.mode !== 'forecast' || !d.horizonSeconds) return '1h';
  return (PREVIEW_RANGES.find((r) => r.ms >= d.horizonSeconds! * 1000) ?? PREVIEW_RANGES[PREVIEW_RANGES.length - 1]).value;
}

/** The editor's live preview: follows the draft half a second after it stops changing. */
export function useTelemetryPreview(type: TelemetryMonitorType | null, draft: Cfg | undefined, selfId: string | null): TelemetryPreview {
  const [picked, setRange] = useState<PreviewRange | null>(null);
  const plan = useMemo(() => (type && draft ? previewPlan(type, draft, selfId) : NO_PLAN), [type, draft, selfId]);
  const range = picked ?? defaultRange(plan.config);
  const rangeMs = PREVIEW_RANGES.find((r) => r.value === range)!.ms;
  // A string, so the debounce only restarts when the request really changes.
  const key = type && plan.config ? JSON.stringify({ type, config: plan.config, rangeMs, ...(selfId ? { monitorId: selfId } : {}) }) : '';
  const debounced = useDebounced(key, 500);
  const req = useMemo(() => (debounced ? (JSON.parse(debounced) as PreviewRequest) : null), [debounced]);
  const query = useMonitorPreview(req);
  return { plan, range, setRange, query, settling: key !== debounced };
}
