import type { Drain, DrainPlatform } from '@shared/drains';
import type { MetricFormula } from '@shared/metrics';
import type { ComponentType, ReactNode } from 'react';
import type { TimeseriesType } from '../../../../components/timeseries';

/** Builds a metric tag filter, e.g. `{service:api,status_class:5xx}`, from the page's filter plus extra terms. */
export type TagFilter = (...extra: string[]) => string;

export interface DrainChartQuery {
  /** Query name: lowercase letters, digits and _ (not "q"). */
  name: string;
  query: string;
  label?: string;
  color?: string;
}

export interface DrainChart {
  id: string;
  title: string;
  icon: ReactNode;
  /** Tooltip on the title. */
  hint?: string;
  type?: TimeseriesType;
  stacked?: boolean;
  /** Overrides the unit reported by the series (e.g. "percent" for a ratio formula). */
  unit?: string;
  queries: (f: TagFilter) => DrainChartQuery[];
  formulas?: MetricFormula[];
  /** Queries evaluated for formulas but not drawn. */
  hidden?: string[];
  /** Colors by group value, e.g. { '5xx': '#fb7185' }. */
  colors?: Record<string, string>;
}

/** Queries behind the stat cards above the charts. */
export interface DrainHeadline {
  /** Count of requests, e.g. `sum:heroku.router.requests{…}.as_count()`. */
  requests: (f: TagFilter) => string;
  /** Count of failed (5xx) requests. */
  errors: (f: TagFilter) => string;
  /** Request latency distribution in milliseconds. */
  latency: (f: TagFilter) => string;
  latencyLabel: string;
}

export interface ConnectProps {
  drain: Drain;
  /** The full drain URL, available only right after the drain is created or its URL rotated. */
  url: string | null;
}

export interface DrainPlatformSpec {
  platform: DrainPlatform;
  label: string;
  /** Shown in the create dialog. */
  createDescription: string;
  /** What a drain collects, for the empty state. */
  collects: Array<{ icon: ReactNode; title: string; description: string }>;
  namePlaceholder: string;
  servicePlaceholder: string;
  serviceHint: ReactNode;
  envHint: ReactNode;
  /** Platform-side setup steps; they use the full URL when it is available. */
  Connect: ComponentType<ConnectProps>;
  /** Metric whose `service` tag values fill the service filter. */
  serviceMetric: string;
  headline: DrainHeadline;
  charts: DrainChart[];
  /** Shown when no change events were received yet. */
  changesHint: ReactNode;
}

export const STATUS_CLASS_COLORS: Record<string, string> = {
  '2xx': '#34d399',
  '3xx': '#38bdf8',
  '4xx': '#fbbf24',
  '5xx': '#fb7185',
  other: '#a1a1aa',
};
