// Unified error tracking: the normalized error event every source produces, and the issue model.

export const ERROR_SOURCES = ['apm', 'rum', 'logs', 'mobile', 'sdk'] as const;
export type ErrorSourceKind = (typeof ERROR_SOURCES)[number];

export const ISSUE_STATUSES = ['unresolved', 'resolved', 'ignored', 'archived'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const ERROR_LEVELS = ['fatal', 'error', 'warning', 'info'] as const;
export type ErrorLevel = (typeof ERROR_LEVELS)[number];

export const RESOLVE_MODES = ['now', 'next_release', 'in_version'] as const;
export type ResolveMode = (typeof RESOLVE_MODES)[number];

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export type IssuePriority = (typeof PRIORITIES)[number];

/** A stack frame as sent by a source (innermost first). */
export interface ErrorFrameInput {
  function?: string | null;
  module?: string | null;
  /** File path or URL. */
  file?: string | null;
  line?: number | null;
  column?: number | null;
  /** Whether the frame is application code (computed from the path when absent). */
  inApp?: boolean | null;
  contextLine?: string | null;
  preContext?: string[] | null;
  postContext?: string[] | null;
}

/** A normalized frame: `normalized` is the line- and id-free form used in fingerprints. */
export interface ErrorFrame {
  function: string | null;
  module: string | null;
  file: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
  normalized: string;
  contextLine?: string;
  preContext?: string[];
  postContext?: string[];
  /** Set when a source map translated the frame (original position in `file`/`line`). */
  mapped?: { file: string | null; line: number | null; column: number | null; function: string | null };
}

export interface Breadcrumb {
  ts?: string;
  type?: string;
  category?: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

export interface ErrorUser {
  id?: string;
  email?: string;
  username?: string;
  /** Hashed before storage; never stored in clear. */
  ip?: string;
}

export interface ChainedException {
  type: string;
  message: string;
  frames: ErrorFrame[];
}

/** An error event as accepted by `ingestErrorEvents` and `POST /api/v1/errors/events`. */
export interface ErrorEventInput {
  /** Client event id (32 hex like Sentry, or any string up to 64 chars): retries are deduplicated. */
  eventId?: string | null;
  /** Epoch milliseconds, epoch seconds or an ISO date; defaults to now. */
  ts?: number | string | null;
  source?: ErrorSourceKind | null;
  service?: string | null;
  env?: string | null;
  release?: string | null;
  /** Alias of release. */
  version?: string | null;
  /** node, python, java, go, dotnet, ruby, php, browser, ios, android… */
  platform?: string | null;
  level?: string | null;
  errorType?: string | null;
  /** Alias of errorType. */
  type?: string | null;
  message?: string | null;
  /** Raw stack trace text, parsed when `frames` is absent. */
  stack?: string | null;
  frames?: ErrorFrameInput[] | null;
  /** Chained causes, outermost first (the main error is the event itself). */
  causes?: Array<{ type?: string | null; message?: string | null; stack?: string | null; frames?: ErrorFrameInput[] | null }> | null;
  handled?: boolean | null;
  user?: ErrorUser | null;
  sessionId?: string | null;
  traceId?: string | null;
  spanId?: string | null;
  url?: string | null;
  /** Endpoint or transaction (groups errors without a stack trace). */
  resource?: string | null;
  tags?: Record<string, unknown> | null;
  context?: Record<string, unknown> | null;
  breadcrumbs?: Breadcrumb[] | null;
  request?: { method?: string | null; url?: string | null; headers?: Record<string, unknown> | null } | null;
  /** Client grouping override; "{{ default }}" stands for the default fingerprint. */
  fingerprint?: string[] | null;
  /** Source-specific issue key (APM fingerprint, "<appId>:<fingerprint>" for RUM, crash group id). */
  sourceRef?: string | null;
  /** Occurrences this event stands for (sampled sources); defaults to 1. */
  weight?: number | null;
  /** Precomputed default fingerprint (sources whose own grouping is kept, e.g. APM). */
  groupKey?: string | null;
  /** Precomputed culprit. */
  culprit?: string | null;
}

export interface NormalizedErrorEvent {
  eventId: string;
  ts: number;
  source: ErrorSourceKind;
  service: string;
  env: string;
  release: string | null;
  platform: string | null;
  level: ErrorLevel;
  errorType: string;
  message: string;
  frames: ErrorFrame[];
  causes: ChainedException[];
  handled: boolean | null;
  user: ErrorUser | null;
  userKey: string | null;
  sessionId: string | null;
  traceId: string | null;
  spanId: string | null;
  url: string | null;
  resource: string | null;
  tags: Record<string, string>;
  context: Record<string, unknown>;
  breadcrumbs: Breadcrumb[];
  request: { method?: string; url?: string; headers?: Record<string, string> } | null;
  clientFingerprint: string[] | null;
  sourceRef: string | null;
  weight: number;
  groupKey: string | null;
  culprit: string | null;
}

export interface IgnoreUntil {
  count?: number;
  users?: number;
  until?: string;
  baseCount: number;
  baseUsers: number;
}

/** A pull source polled by the runtime (e.g. mobile crashes), deduplicated by event id. */
export interface ErrorPullQuery {
  from: number;
  to: number;
  limit: number;
}

export interface ErrorSourceDescriptor {
  kind: ErrorSourceKind;
  /** Unique name (e.g. "mobile"); defaults to the kind. */
  name?: string;
  description?: string;
  /** Pull sources return events in [from, to); push sources (APM, RUM, logs, SDKs) omit it. */
  list?: (ctx: import('../../engine/context').Ctx, q: ErrorPullQuery) => Promise<ErrorEventInput[]>;
}
