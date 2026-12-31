import type { AlertStatus, Severity } from './types';

export interface Alert {
  id: number;
  serviceId: string;
  monitorId: string | null;
  dedupKey: string;
  summary: string;
  details: string;
  severity: Severity;
  source: string;
  status: AlertStatus;
  escalationStep: number;
  escalationLoops: number;
  nextEscalationAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  dedupCount: number;
  lastEventAt: string;
  meta: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AlertListItem extends Alert {
  serviceName: string | null;
  monitorName: string | null;
  acknowledgedByName: string | null;
  resolvedByName: string | null;
  snoozedUntil: string | null;
}

export interface AlertLog {
  id: number;
  alertId: number;
  event: string;
  message: string;
  userId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
  userName: string | null;
}

export interface AlertNotification {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  error: string | null;
  scheduledAt: string | null;
  sentAt: string | null;
  createdAt: string;
  destination: { kind: 'channel' | 'contact_method'; name: string; type: string; userName?: string | null } | null;
}

export interface AlertDetail extends AlertListItem {
  /** Where the countdown on an unacknowledged alert leads; `next` is null when the policy ends there. */
  escalation: { policyId: string; policyName: string; steps: number; next: { step: number; loops: number } | null } | null;
  logs: AlertLog[];
  notifications: AlertNotification[];
}
