import crypto from 'node:crypto';
import type { alerts } from '../../db/schema';
import { alertMessage, alertStatusMessage, testMessage } from '../build';
import type { OutMessage } from '../messages';

export const SAMPLE_IDS = ['triggered', 'acknowledged', 'resolved', 'notice', 'test'] as const;
export type SampleId = (typeof SAMPLE_IDS)[number];

export const SAMPLE_LABELS: Record<SampleId, string> = {
  triggered: 'Critical alert',
  acknowledged: 'Acknowledged',
  resolved: 'Resolved',
  notice: 'Notice',
  test: 'Test',
};

// Action links in previews are signed with a throwaway key so they never work.
const PREVIEW_SECRET = crypto.randomBytes(24).toString('hex');

type Alert = typeof alerts.$inferSelect;

function sampleAlert(now: Date): Alert {
  return {
    id: 1287,
    serviceId: '00000000-0000-4000-8000-000000000001',
    monitorId: '00000000-0000-4000-8000-0000000000a1',
    dedupKey: 'monitor:00000000-0000-4000-8000-0000000000a1',
    summary: 'Checkout API p99 latency above 2s',
    details: 'p99 latency has been 2.84s for 5 minutes (threshold 2s) on POST /api/checkout. Error rate 4.1%.',
    severity: 'critical',
    source: 'monitor',
    status: 'triggered',
    escalationStep: 0,
    escalationLoops: 0,
    nextEscalationAt: null,
    acknowledgedBy: null,
    acknowledgedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    dedupCount: 2,
    lastEventAt: now,
    meta: { runbookUrl: 'https://runbooks.example.com/checkout-latency' },
    createdAt: new Date(now.getTime() - 5 * 60_000),
    updatedAt: now,
  } as Alert;
}

/** Realistic messages built by the same builders the engine uses, for previews and tests. */
export function sampleMessage(id: SampleId, baseUrl: string, now = new Date()): OutMessage {
  const opts = { baseUrl: baseUrl.replace(/\/$/, ''), secret: PREVIEW_SECRET };
  const alert = sampleAlert(now);
  const service = { id: alert.serviceId, name: 'Checkout' };
  switch (id) {
    case 'triggered':
      return alertMessage(alert, service, opts, { monitorName: 'Checkout API' });
    case 'acknowledged':
      return alertStatusMessage({ ...alert, status: 'acknowledged' }, service, 'acknowledged', 'Ada Lovelace', opts);
    case 'resolved':
      return alertStatusMessage({ ...alert, status: 'resolved' }, service, 'resolved', 'Ada Lovelace', opts);
    case 'notice':
      return {
        kind: 'notice',
        state: 'test',
        title: 'TLS certificate for shop.example.com expires in 7 days',
        text: 'The certificate issued by R11 expires on 2026-12-18. Renew it before then to avoid browser warnings.',
        shortText: 'TLS certificate for shop.example.com expires in 7 days',
        severity: 'warning',
        url: `${opts.baseUrl}/monitors`,
        fields: [
          { name: 'Host', value: 'shop.example.com' },
          { name: 'Expires', value: '2026-12-18' },
        ],
        dedupKey: 'cert:shop.example.com',
      };
    default: {
      const msg = testMessage(opts);
      return { ...msg, fields: [{ name: 'Sent at', value: now.toISOString() }] };
    }
  }
}
