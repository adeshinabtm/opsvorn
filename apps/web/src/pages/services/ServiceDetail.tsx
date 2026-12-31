import { clsx } from 'clsx';
import { Boxes, ChevronDown, EllipsisVertical, KeyRound, Pencil, Plus, Siren, Split, Trash2, Wrench } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle, usePolicies, useService } from '../../lib/hooks';
import type { IntegrationKey, IntegrationType, ServiceDetail as ServiceData } from '../../lib/types';
import { CodeBlock, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Field, Input, Select } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { AlertStatusBadge, SeverityBadge, StatusDot } from '../../components/status';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { CreateAlertModal } from '../alerts/CreateAlertModal';
import { OwnedTelemetryCard } from '../insights/ownership';
import { ServiceModal } from './ServiceModal';
import { DeclareModal } from '../incidents/DeclareModal';
import { RelatedIncidents } from '../incidents/Related';
import { GROUPING_LABELS, SOURCE_PRESET_LABELS, type SourcePreset } from '@shared/paging';
import { usePagingServices, useSources } from '../routing/api';
import { windowLabel } from '../routing/common';

const INTEGRATIONS: Record<IntegrationType, { label: string; description: string }> = {
  generic: { label: 'Events API', description: 'Send JSON (or plain text) from scripts, CI jobs and any tool with a webhook.' },
  alertmanager: { label: 'Prometheus Alertmanager', description: 'Point an Alertmanager webhook receiver at this URL.' },
  grafana: { label: 'Grafana Alerting', description: 'Add a Webhook contact point in Grafana with this URL.' },
  pagerduty: { label: 'PagerDuty Events v2', description: 'Drop-in replacement: use the token as the integration/routing key.' },
  cloudwatch: { label: 'Amazon CloudWatch alarms', description: 'Subscribe this URL (HTTPS) to the SNS topic your CloudWatch alarms notify.' },
  'azure-monitor': { label: 'Azure Monitor alerts', description: 'Add this URL as a webhook (common alert schema) in an Azure Monitor action group.' },
  'gcp-monitoring': { label: 'Google Cloud Monitoring alerts', description: 'Add this URL as a webhook notification channel in Cloud Monitoring.' },
  datadog: { label: 'Datadog monitors', description: 'Add a Datadog Webhooks integration with this URL and the payload below, then mention @webhook-opsvorn in monitor messages.' },
  sentry: { label: 'Sentry alerts', description: 'Create a Sentry internal integration with this webhook URL and enable its alert rule action.' },
  newrelic: { label: 'New Relic workflows', description: 'Add a New Relic webhook destination with this URL and notify it from a workflow.' },
};

export function examples(k: IntegrationKey): Array<{ label: string; code: string }> {
  const url = k.url ?? '<url>';
  const token = k.token ?? '<token>';
  switch (k.type) {
    case 'alertmanager':
      return [
        {
          label: 'alertmanager.yml',
          code: `receivers:\n  - name: opsvorn\n    webhook_configs:\n      - url: '${url}'\n        send_resolved: true\n\nroute:\n  receiver: opsvorn`,
        },
        {
          label: 'Test with curl',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"alerts":[{"status":"firing","labels":{"alertname":"HighErrorRate","severity":"critical","instance":"api-1"},"annotations":{"summary":"5xx rate above 5% on api-1"}}]}'`,
        },
      ];
    case 'grafana':
      return [
        {
          label: 'Grafana',
          code: `Alerting → Contact points → + Add contact point\n  Integration: Webhook\n  URL: ${url}\n  HTTP method: POST`,
        },
        {
          label: 'Test with curl',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"alerts":[{"status":"firing","labels":{"alertname":"CPU high","severity":"warning"},"annotations":{"summary":"CPU above 90% for 5m"}}]}'`,
        },
      ];
    case 'pagerduty':
      return [
        {
          label: 'Trigger (PagerDuty Events API v2)',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"routing_key":"${token}","event_action":"trigger","dedup_key":"db-cpu","payload":{"summary":"CPU above 90% on db-1","source":"db-1","severity":"critical"}}'`,
        },
        {
          label: 'Resolve',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"routing_key":"${token}","event_action":"resolve","dedup_key":"db-cpu"}'`,
        },
      ];
    case 'cloudwatch':
      return [
        {
          label: 'CloudWatch SNS raw delivery',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"AlarmName":"checkout-5xx","AlarmArn":"arn:aws:cloudwatch:us-east-1:123456789012:alarm:checkout-5xx","NewStateValue":"ALARM","NewStateReason":"5xx responses exceeded the threshold"}'`,
        },
        {
          label: 'Resolve (same AlarmArn)',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"AlarmName":"checkout-5xx","AlarmArn":"arn:aws:cloudwatch:us-east-1:123456789012:alarm:checkout-5xx","NewStateValue":"OK"}'`,
        },
      ];
    case 'azure-monitor':
      return [
        {
          label: 'Azure Monitor common alert schema',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"schemaId":"azureMonitorCommonAlertSchema","data":{"essentials":{"alertId":"checkout-cpu","alertRule":"Checkout CPU","severity":"Sev2","monitorCondition":"Fired","signalType":"Metric","monitoringService":"Platform"}}}'`,
        },
        {
          label: 'Resolve (same alertId)',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"schemaId":"azureMonitorCommonAlertSchema","data":{"essentials":{"alertId":"checkout-cpu","alertRule":"Checkout CPU","severity":"Sev2","monitorCondition":"Resolved","signalType":"Metric","monitoringService":"Platform"}}}'`,
        },
      ];
    case 'gcp-monitoring':
      return [
        {
          label: 'Google Cloud Monitoring notification',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"version":"1.2","incident":{"incident_id":"checkout-cpu","policy_name":"Checkout CPU","state":"open","summary":"CPU above 90%","severity":"ERROR"}}'`,
        },
        {
          label: 'Resolve (same incident_id)',
          code: `curl -X POST '${url}' \\
  -H 'Content-Type: application/json' \\
  -d '{"version":"1.2","incident":{"incident_id":"checkout-cpu","policy_name":"Checkout CPU","state":"closed","summary":"CPU above 90%","severity":"ERROR"}}'`,
        },
      ];
    case 'datadog':
      return [
        {
          label: 'Datadog → Integrations → Webhooks → New → Payload',
          code: `{\n  "alert_id": "$ALERT_ID",\n  "aggreg_key": "$AGGREG_KEY",\n  "transition": "$ALERT_TRANSITION",\n  "alert_type": "$ALERT_TYPE",\n  "priority": "$ALERT_PRIORITY",\n  "title": "$EVENT_TITLE",\n  "message": "$TEXT_ONLY_MSG",\n  "scope": "$ALERT_SCOPE",\n  "tags": "$TAGS",\n  "link": "$LINK"\n}`,
        },
        {
          label: 'Test with curl',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"alert_id":"1234","aggreg_key":"cpu-web-1","transition":"Triggered","priority":"P2","title":"High CPU on web-1","message":"CPU above 90% for 5m"}'`,
        },
      ];
    case 'sentry':
      return [
        {
          label: 'Sentry',
          code: `Settings → Developer Settings → Custom Integrations → Create New Integration → Internal Integration\n  Webhook URL: ${url}\n  Alert Rule Action: on\n  Webhooks: issue (optional, syncs resolve and archive)\nThen add the integration as an action on issue alert rules and metric alert triggers.`,
        },
        {
          label: 'Test with curl',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'Sentry-Hook-Resource: event_alert' \\\n  -d '{"action":"triggered","data":{"event":{"issue_id":"42","title":"TypeError: cart is undefined","level":"error"},"triggered_rule":"New issues in checkout"}}'`,
        },
      ];
    case 'newrelic':
      return [
        {
          label: 'New Relic',
          code: `Alerts → Destinations → Webhook\n  Endpoint URL: ${url}\nAlerts → Workflows → Notify → Webhook (keep the default payload template)\n  Notify on: activated, acknowledged and closed issues`,
        },
        {
          label: 'Test with curl',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"id":"0f1e2d3c","title":"Error rate above 5% on checkout-api","priority":"CRITICAL","state":"ACTIVATED","impactedEntities":["checkout-api"]}'`,
        },
      ];
    default:
      return [
        {
          label: 'Trigger',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"action":"trigger","summary":"Disk almost full on db-1","severity":"warning","dedup_key":"disk-db-1","details":"95% used on /var/lib/postgresql"}'`,
        },
        {
          label: 'Acknowledge / resolve (same dedup_key)',
          code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"action":"resolve","dedup_key":"disk-db-1"}'`,
        },
      ];
  }
}

function KeyRow({ k, defaultOpen, canDelete }: { k: IntegrationKey; defaultOpen?: boolean; canDelete: boolean }) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const remove = useAction(() => api.deleteIntegrationKey(k.id), { invalidate: [['service', k.serviceId]], success: 'Integration key deleted' });
  return (
    <li className="px-4 py-3">
      <div className="flex items-center gap-2">
        <KeyRound className="size-4 shrink-0 text-zinc-500" />
        <span className="truncate text-[13px] font-medium text-zinc-200">{k.name}</span>
        <Badge tone="neutral">{INTEGRATIONS[k.type]?.label ?? SOURCE_PRESET_LABELS[k.type as unknown as SourcePreset] ?? k.type}</Badge>
        <span className="ml-auto text-[11px] text-zinc-600">
          added <RelativeTime value={k.createdAt} />
        </span>
        {k.url && !INTEGRATIONS[k.type] ? (
          <ButtonLink to="/routing/sources" size="xs" variant="ghost">
            Mapping
          </ButtonLink>
        ) : k.url && (
          <Button size="xs" variant="ghost" onClick={() => setOpen((o) => !o)} icon={<ChevronDown className={clsx('transition-transform', open && 'rotate-180')} />}>
            {open ? 'Hide' : 'Setup'}
          </Button>
        )}
        {canDelete && (
          <IconButton
            label="Delete integration key"
            size="sm"
            onClick={async () => {
              if (
                await confirmDialog({
                  title: `Delete ${k.name}?`,
                  message: 'Anything still sending to this key will start getting 404 errors.',
                  confirmLabel: 'Delete key',
                  danger: true,
                })
              )
                remove.mutate();
            }}
          >
            <Trash2 />
          </IconButton>
        )}
      </div>
      {k.url ? (
        <div className="mt-2 flex flex-col gap-2">
          <CopyField value={k.url} />
          {k.type === 'pagerduty' && k.token && (
            <div className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-[11px] text-zinc-500">Routing key</span>
              <CopyField value={k.token} className="flex-1" />
            </div>
          )}
          {open && (
            <div className="flex flex-col gap-2 pt-1">
              <p className="text-xs text-zinc-500">{INTEGRATIONS[k.type]?.description}</p>
              {examples(k).map((ex) => (
                <CodeBlock key={ex.label} label={ex.label} code={ex.code} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="mt-1 text-[11px] text-zinc-500">The URL is only visible to responders and above.</p>
      )}
    </li>
  );
}

function AddKeyModal({ serviceId, onClose, onCreated }: { serviceId: string; onClose: () => void; onCreated: (id: string) => void }) {
  const [type, setType] = useState<IntegrationType>('generic');
  const [name, setName] = useState('');
  const create = useAction(() => api.createIntegrationKey(serviceId, { name: name.trim() || INTEGRATIONS[type].label, type }), {
    invalidate: [['service', serviceId]],
    success: 'Integration key created',
    onSuccess: (k) => {
      onCreated(k.id);
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      icon={<KeyRound />}
      title="Add integration"
      description="Each key gets its own URL. Alerts sent to it are routed to this service."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}>
            Create key
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(Object.keys(INTEGRATIONS) as IntegrationType[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setType(t)}
              className={clsx(
                'rounded-lg border p-3 text-left transition-colors',
                type === t ? 'border-accent-500/60 bg-accent-500/10 ring-1 ring-accent-500/30' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/40',
              )}
            >
              <div className="text-[13px] font-medium text-zinc-100">{INTEGRATIONS[t].label}</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">{INTEGRATIONS[t].description}</div>
            </button>
          ))}
        </div>
        <Field label="Name" htmlFor="key-name">
          <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={INTEGRATIONS[type].label} maxLength={100} />
        </Field>
      </div>
    </Modal>
  );
}

const MAINT_OPTIONS: Array<[string, number]> = [
  ['30 minutes', 30],
  ['1 hour', 60],
  ['2 hours', 120],
  ['4 hours', 240],
  ['8 hours', 480],
  ['24 hours', 1440],
];

const URGENCY_TEXT = { high: 'High: pages right away', low: 'Low: notifies quietly', severity: 'By severity' } as const;

function RoutingCard({ serviceId }: { serviceId: string }) {
  const services = usePagingServices();
  const sources = useSources();
  const row = services.data?.find((r) => r.id === serviceId);
  const st = row?.settings;
  const mine = (sources.data ?? []).filter((x) => x.serviceId === serviceId);
  const link = 'text-accent-300 hover:text-accent-200';
  return (
    <SectionCard
      title="Routing"
      icon={<Split />}
      actions={
        <Link to="/routing/services" className="text-xs text-zinc-400 hover:text-zinc-100">
          Configure →
        </Link>
      }
    >
      {!st ? (
        <p className="text-xs text-zinc-500">{services.error ? 'Routing settings are unavailable.' : 'Loading…'}</p>
      ) : (
        <DescriptionList
          className="text-xs"
          items={[
            [
              'Rules',
              <Link className={link} to={`/routing/rules?scope=${serviceId}`}>
                {row.rules ? `${row.rules} service rule${row.rules === 1 ? '' : 's'}` : 'Global rules only'}
              </Link>,
            ],
            ['Grouping', st.groupingMode === 'off' ? 'Off: every alert pages' : `${GROUPING_LABELS[st.groupingMode]} · ${st.groupingWindowMinutes} min`],
            ['Urgency', URGENCY_TEXT[st.urgency]],
            ['Support hours', st.supportHours ? windowLabel(st.supportHours) : 'Around the clock'],
            [
              'Sources',
              <Link className={link} to="/routing/sources">
                {mine.length ? mine.map((x) => x.name).join(', ') : 'None yet'}
              </Link>,
            ],
          ]}
        />
      )}
    </SectionCard>
  );
}

function ServiceView({ s }: { s: ServiceData }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const canRespond = useCan('responder');
  const policies = usePolicies();
  const [editOpen, setEditOpen] = useState(false);
  const [alertOpen, setAlertOpen] = useState(false);
  const [declaring, setDeclaring] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const inv = [['service', s.id], 'services', 'overview', 'alerts'];

  const maintenance = useAction((minutes: number | null) => api.serviceMaintenance(s.id, minutes), {
    invalidate: inv,
    success: (_d, minutes) => (minutes ? 'Maintenance mode on — escalations are paused' : 'Maintenance ended'),
  });
  const setPolicy = useAction((policyId: string) => api.updateService(s.id, { escalationPolicyId: policyId || null }), {
    invalidate: [...inv, 'policies', 'policy'],
    success: 'Escalation policy updated',
  });
  const remove = useAction(() => api.deleteService(s.id), {
    invalidate: ['services', 'overview', 'alerts', 'alert-counts', 'monitors', 'policies'],
    success: 'Service deleted',
    onSuccess: () => navigate('/services'),
  });

  const open = s.recentAlerts.filter((a) => a.status !== 'resolved');

  return (
    <>
      <PageHeader
        back={{ to: '/services', label: 'Services' }}
        title={s.name}
        description={s.description || undefined}
        icon={<Boxes />}
        meta={
          <>
            {s.policy ? (
              <Link to={`/escalation-policies/${s.policy.id}`}>
                <Badge tone="violet">{s.policy.name}</Badge>
              </Link>
            ) : (
              <Badge tone="amber">No escalation policy</Badge>
            )}
            {s.inMaintenance && (
              <Badge tone="sky" icon={<Wrench />}>
                Maintenance until {formatDateTime(s.maintenanceUntil)}
              </Badge>
            )}
          </>
        }
        actions={
          <>
            {canRespond &&
              (s.inMaintenance ? (
                <Button icon={<Wrench />} loading={maintenance.isPending} onClick={() => maintenance.mutate(null)}>
                  End maintenance
                </Button>
              ) : (
                <Menu
                  header={<div className="px-3 py-2 text-[11px] text-zinc-500">Pause escalations for…</div>}
                  items={MAINT_OPTIONS.map(([label, minutes]) => ({ label, onClick: () => maintenance.mutate(minutes) }))}
                  trigger={({ toggle }) => (
                    <Button icon={<Wrench />} onClick={toggle} loading={maintenance.isPending}>
                      Maintenance
                    </Button>
                  )}
                />
              ))}
            {canRespond && (
              <Button icon={<Siren />} onClick={() => setAlertOpen(true)}>
                Create alert
              </Button>
            )}
            {isAdmin && (
              <>
                <Button icon={<Pencil />} onClick={() => setEditOpen(true)}>
                  Edit
                </Button>
                <Menu
                  items={[
                    {
                      label: 'Delete service',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (
                          await confirmDialog({
                            title: `Delete ${s.name}?`,
                            message: 'Its integration keys and all of its alerts are deleted. Monitors are kept but unlinked.',
                            confirmLabel: 'Delete service',
                            danger: true,
                            typeToConfirm: s.name,
                          })
                        )
                          remove.mutate();
                      },
                    },
                  ]}
                  trigger={({ toggle }) => (
                    <IconButton label="More actions" variant="secondary" onClick={toggle}>
                      <EllipsisVertical />
                    </IconButton>
                  )}
                />
              </>
            )}
          </>
        }
      />
      <ManagedByCode kind="Service" id={s.id} className="mb-5" />
      {editOpen && <ServiceModal open service={s} onClose={() => setEditOpen(false)} />}
      {alertOpen && <CreateAlertModal open serviceId={s.id} onClose={() => setAlertOpen(false)} />}
      <DeclareModal open={declaring} onClose={() => setDeclaring(false)} defaultServiceIds={[s.id]} />
      {keyOpen && <AddKeyModal serviceId={s.id} onClose={() => setKeyOpen(false)} onCreated={setNewKey} />}

      {s.inMaintenance && (
        <div className="mb-5 flex items-center gap-3 rounded-xl border border-sky-500/30 bg-sky-500/[0.07] px-4 py-3 text-[13px] text-sky-100">
          <Wrench className="size-4 shrink-0 text-sky-300" />
          <span>
            In maintenance until {formatDateTime(s.maintenanceUntil)} (<RelativeTime value={s.maintenanceUntil} />
            ). New alerts are recorded but nobody is paged.
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-5">
          <RelatedIncidents
            query={{ serviceId: s.id }}
            emptyText="No incidents have involved this service."
            viewAllHref={`/incidents?tab=all&serviceId=${s.id}`}
            actions={
              canRespond && (
                <Button size="xs" icon={<Plus />} onClick={() => setDeclaring(true)}>
                  Declare
                </Button>
              )
            }
          />
          <SectionCard
            title="Alerts"
            icon={<Siren />}
            description={open.length ? `${open.length} open` : 'All clear'}
            actions={
              <Link to={`/alerts?serviceId=${s.id}&status=all`} className="text-xs text-zinc-400 hover:text-zinc-100">
                View all →
              </Link>
            }
            bodyClassName={s.recentAlerts.length ? '' : undefined}
          >
            {!s.recentAlerts.length ? (
              <p className="text-xs text-zinc-500">No alerts yet for this service.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/70">
                {s.recentAlerts.slice(0, 12).map((a) => (
                  <li key={a.id}>
                    <Link to={`/alerts/${a.id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/30">
                      <AlertStatusBadge status={a.status} />
                      <SeverityBadge severity={a.severity} />
                      <span className={clsx('flex-1 truncate text-[13px]', a.status === 'resolved' ? 'text-zinc-400' : 'text-zinc-100')}>{a.summary}</span>
                      <span className="shrink-0 text-[11px] text-zinc-500">
                        <RelativeTime value={a.createdAt} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard
            title="Integrations"
            icon={<KeyRound />}
            description="Send alerts to the Opsvorn Events API from scripts, Prometheus or your monitoring tools."
            actions={
              isAdmin && (
                <Button size="sm" icon={<Plus />} onClick={() => setKeyOpen(true)}>
                  Add integration
                </Button>
              )
            }
            bodyClassName={s.integrationKeys.length ? '' : undefined}
          >
            {!s.integrationKeys.length ? (
              <EmptyState
                compact
                icon={<KeyRound />}
                title="No integrations"
                description="Create an integration key to receive alerts from external tools."
                action={
                  isAdmin && (
                    <Button size="sm" icon={<Plus />} onClick={() => setKeyOpen(true)}>
                      Add integration
                    </Button>
                  )
                }
              />
            ) : (
              <ul className="divide-y divide-zinc-800/70">
                {s.integrationKeys.map((k) => (
                  <KeyRow key={k.id} k={k} defaultOpen={k.id === newKey} canDelete={isAdmin} />
                ))}
              </ul>
            )}
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Escalation policy">
            {isAdmin ? (
              <div className="flex flex-col gap-2">
                <Select
                  value={s.escalationPolicyId ?? ''}
                  onChange={(e) => setPolicy.mutate(e.target.value)}
                  placeholder="No escalation policy"
                  options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
                  disabled={setPolicy.isPending}
                  aria-label="Escalation policy"
                />
                {s.policy && (
                  <Link to={`/escalation-policies/${s.policy.id}`} className="text-xs text-accent-300 hover:text-accent-200">
                    View policy →
                  </Link>
                )}
              </div>
            ) : s.policy ? (
              <Link to={`/escalation-policies/${s.policy.id}`} className="text-[13px] text-accent-300 hover:text-accent-200">
                {s.policy.name}
              </Link>
            ) : (
              <p className="text-xs text-zinc-500">None</p>
            )}
            {!s.policy && <p className="mt-2 text-[11px] text-amber-300/80">Without a policy, alerts are recorded but nobody gets paged.</p>}
          </SectionCard>

          <RoutingCard serviceId={s.id} />

          <SectionCard
            title="Monitors"
            description={`${s.monitors.length} linked`}
            bodyClassName={s.monitors.length ? '' : undefined}
            actions={
              canRespond && (
                <Link to={`/monitors/new?serviceId=${s.id}`} className="text-xs text-zinc-400 hover:text-zinc-100">
                  + Add
                </Link>
              )
            }
          >
            {!s.monitors.length ? (
              <p className="text-xs text-zinc-500">No monitors route alerts to this service yet.</p>
            ) : (
              <ul className="max-h-80 divide-y divide-zinc-800/70 overflow-y-auto">
                {s.monitors.map((m) => (
                  <li key={m.id}>
                    <Link to={`/monitors/${m.id}`} className="flex items-center gap-2.5 px-4 py-2 hover:bg-zinc-800/30">
                      <StatusDot status={m.enabled ? m.status : 'paused'} />
                      <span className="flex-1 truncate text-[13px] text-zinc-200">{m.name}</span>
                      <span className="text-[10px] text-zinc-500 uppercase">{m.type}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <OwnedTelemetryCard oncallServiceId={s.id} />
        </div>
      </div>
    </>
  );
}

export default function ServiceDetail() {
  const { id } = useParams();
  const q = useService(id);
  useDocumentTitle(q.data?.name ?? 'Service');
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<Boxes />}
          title="Service not found"
          action={
            <ButtonLink to="/services" variant="primary">
              Back to services
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <ServiceView s={q.data} />;
}
