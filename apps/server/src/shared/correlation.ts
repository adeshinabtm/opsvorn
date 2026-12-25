// Event correlation: rules that put alerts of different services into one group, the groups themselves,
// and patterns learned from the alert history.
import type { Severity } from './types';
import type { RuleCondition } from './paging';

export const CORRELATION_LINKS = ['fields', 'dependencies', 'set', 'time'] as const;
/** What makes two alerts belong together. */
export type CorrelationLink = (typeof CORRELATION_LINKS)[number];

export const CORRELATION_LINK_INFO: Record<CorrelationLink, { label: string; description: string }> = {
  fields: { label: 'Share a value', description: 'Alerts with the same value in the fields you choose: the same cluster, host, region or customer.' },
  dependencies: { label: 'Depend on each other', description: 'Alerts of services that call each other, as seen in traces or written in the service catalog.' },
  set: { label: 'Usually fire together', description: 'A fixed list of alerts, picked by hand or learned from history.' },
  time: { label: 'Arrive close together', description: 'Every alert that matches the conditions and arrives within the time window.' },
};

export const CORRELATION_PAGING = ['first', 'service', 'all'] as const;
/** Which alerts of a group page people. */
export type CorrelationPaging = (typeof CORRELATION_PAGING)[number];

export const CORRELATION_PAGING_INFO: Record<CorrelationPaging, { label: string; description: string }> = {
  first: { label: 'Page once', description: 'The first alert pages its on-call. The others join it silently.' },
  service: { label: 'Page once per service', description: 'Each affected service is paged for its first alert, so every team hears about it once.' },
  all: { label: 'Page as usual', description: 'Every alert pages as before. The group only shows that they belong together.' },
};

export const CORRELATION_LIMITS = { rules: 100, name: 120, description: 500, conditions: 20, fields: 5, members: 20, maxWindowMinutes: 240 } as const;

/** Fields offered for "share a value". Tags of the monitor or of the event are `tag:<key>`, payload fields `meta.<path>`. */
export const CORRELATION_FIELDS: Array<{ value: string; label: string }> = [
  { value: 'tag:env', label: 'Tag: env' },
  { value: 'tag:cluster', label: 'Tag: cluster' },
  { value: 'tag:region', label: 'Tag: region' },
  { value: 'tag:host', label: 'Tag: host' },
  { value: 'tag:team', label: 'Tag: team' },
  { value: 'source', label: 'Source' },
  { value: 'service', label: 'Service' },
  { value: 'monitor.type', label: 'Monitor type' },
  { value: 'summary', label: 'Summary' },
];

/** Alerts raised on purpose (by hand or phone, for an incident, as a drill or test) always page by themselves. */
export const NEVER_CORRELATED = ['incident', 'manual', 'hotline', 'chaos-drill', 'paging-health'];

/** One alert that can fire again and again: a monitor, or alerts of a service with the same text. */
export interface CorrelationMember {
  signature: string;
  label: string;
  serviceId: string | null;
  monitorId: string | null;
}

export interface CorrelationRuleInput {
  name: string;
  description: string;
  enabled: boolean;
  matchMode: 'all' | 'any';
  conditions: RuleCondition[];
  link: CorrelationLink;
  /** For `fields`. */
  fields: string[];
  /** For `set`. */
  members: CorrelationMember[];
  /** An alert joins a group when it arrives at most this long after the group's latest alert. */
  windowMinutes: number;
  paging: CorrelationPaging;
}

export interface CorrelationRule extends CorrelationRuleInput {
  id: string;
  position: number;
  source: 'manual' | 'learned';
  /** Alerts added to a group by this rule. */
  hits: number;
  lastMatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CorrelationGroup {
  id: number;
  title: string;
  ruleId: string | null;
  ruleName: string;
  status: 'open' | 'resolved';
  severity: Severity;
  startedAt: string;
  lastAlertAt: string;
  resolvedAt: string | null;
  alerts: number;
  openAlerts: number;
  /** Alerts that joined without paging anyone. */
  folded: number;
  services: Array<{ id: string; name: string }>;
}

export interface CorrelationGroupAlert {
  id: number;
  summary: string;
  status: string;
  severity: Severity;
  service: { id: string; name: string };
  monitorId: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  folded: boolean;
  /** Why the alert is part of the group. */
  why: string;
}

export interface CorrelationGroupDetail extends CorrelationGroup {
  items: CorrelationGroupAlert[];
  /** The alert most likely to be the cause, with the reasons for thinking so. */
  origin: { alertId: number; reasons: string[] } | null;
  /** Dependencies between the services of the group (`from` depends on `to`). */
  dependencies: Array<{ from: string; to: string }>;
  /** Deployments and other changes of these services shortly before the group started. */
  changes: Array<{ id: string; at: string; kind: string; title: string; service: string | null; version: string | null; url: string | null }>;
}

export interface CorrelationPreview {
  days: number;
  /** Alerts of that time, and those the rule would have put into groups of two or more. */
  alerts: number;
  grouped: number;
  groups: number;
  pagesBefore: number;
  pagesAfter: number;
  examples: Array<{ at: string; title: string; alerts: number; services: string[]; pages: number }>;
}

export interface CorrelationPatternStats {
  /** How often at least two of them fired together, over how many days. */
  times: number;
  days: number;
  /** Alerts of those times, and how many of them paged someone although another one already had. */
  alerts: number;
  extraPages: number;
  /** Median time between the first and the last alert, in seconds. */
  secondsApart: number;
  /** The alert that usually comes first, and how often it did. */
  first: { signature: string; times: number };
  lastAt: string;
}

export interface CorrelationSuggestion extends CorrelationPatternStats {
  id: string;
  status: 'new' | 'accepted' | 'dismissed';
  members: Array<CorrelationMember & { serviceName: string | null }>;
  ruleId: string | null;
}

export interface CorrelationOverview {
  days: number;
  alerts: number;
  /** Alerts that joined another one (by a correlation rule or by a service's own grouping). */
  folded: number;
  groups: number;
  openGroups: number;
  rules: number;
  suggestions: number;
  learnedAt: string | null;
}
