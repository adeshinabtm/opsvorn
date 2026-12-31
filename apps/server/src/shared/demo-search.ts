import type { AlertDetail } from './alerts';
import type { ChangeEvent } from './insights';
import type { LogEntry } from './logs';

export const SEARCH_FILE = 'search';

/** The complete alerts and the sampled logs/events used for arbitrary searches in the static demo. */
export interface DemoSearchData {
  alerts: AlertDetail[];
  logs: LogEntry[];
  events: ChangeEvent[];
  ranges: {
    logs: { from: number; to: number };
    events: { from: number; to: number };
  };
}

export type DemoSearchCounts = { alerts: number; logs: number; events: number };
