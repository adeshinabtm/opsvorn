import { BellRing, Flame, ShieldAlert, Siren } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Link } from 'react-router';
import { budgetLeft, describeBudgetPolicy, effectivePolicies, minutesLabel, pct, type PolicyAction, type SloAlertPolicy } from '@shared/slo';
import { formatDateTime, relativeTime } from '../../lib/format';
import { EmptyState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { ALERT_STATUS_META, AlertStatusBadge, SEVERITY_META, SeverityBadge } from '../../components/status';
import { Badge, Card, type BadgeTone } from '../../components/ui';
import { burnColor, formatBurn } from './parts';
import type { SloDetailData, SloPolicyState } from './types';

const ACTION_META: Record<PolicyAction, { label: string; tone: BadgeTone }> = {
  page: { label: 'Page', tone: 'rose' },
  ticket: { label: 'Ticket', tone: 'amber' },
  notify: { label: 'Notify', tone: 'sky' },
};

function condition(p: SloAlertPolicy): string {
  if (p.kind === 'budget') return `Less than ${pct(p.budgetBelow ?? 0.25)} of the error budget left`;
  const long = minutesLabel(p.longWindowMinutes ?? 60);
  const short = minutesLabel(p.shortWindowMinutes ?? 5);
  const recover = p.recoverBelow !== undefined ? `; recovers once ${short} burns under ${p.recoverBelow}×` : '';
  return `Burn rate ≥ ${p.burnRate ?? 1}× over both ${long} and ${short}${recover}`;
}

function delivery(slo: SloDetailData, p: SloAlertPolicy): string {
  const channels = p.channelIds?.length ? `notifies ${p.channelIds.length} channel${p.channelIds.length === 1 ? '' : 's'}` : '';
  if (p.action === 'notify') return channels ? `Only ${channels}` : 'Records an event (no channels)';
  const service = slo.serviceName ?? 'the service';
  const alert =
    slo.burnAlert && slo.serviceId
      ? `${p.action === 'page' ? 'Pages' : 'Opens a warning alert on'} ${service}${p.action === 'page' ? '’s on-call' : ''}`
      : `Records an event: ${slo.serviceId ? 'paging is off for this SLO' : 'set a service to page'}`;
  return [alert, channels].filter(Boolean).join('; ');
}

function groupLabel(slo: SloDetailData, grp: string): string {
  return slo.status.groups?.find((g) => g.grp === grp)?.label ?? grp;
}

function FiringStates({ slo, states }: { slo: SloDetailData; states: SloPolicyState[] }) {
  return (
    <div className="flex flex-col gap-1">
      {states.map((s) => (
        <div key={s.grp} className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
          <Badge tone="rose" icon={<Flame />}>
            Firing
          </Badge>
          {s.grp && <span className="text-zinc-300">{groupLabel(slo, s.grp)}</span>}
          <span title={formatDateTime(s.since)}>since {relativeTime(s.since)}</span>
          {s.alertId && (
            <Link to={`/alerts/${s.alertId}`} className="text-accent-300 hover:text-accent-200">
              alert #{s.alertId}
            </Link>
          )}
        </div>
      ))}
    </div>
  );
}

/** Burn-rate and budget alert policies, error-budget policies, and the alerts and incidents they opened. */
export function Alerting({ slo }: { slo: SloDetailData }) {
  const policies = effectivePolicies(slo);
  const legacy = !slo.alertPolicies.length && slo.burnAlert;
  const st = slo.status;
  const firing = (id: string) => slo.policyStates.filter((s) => s.policyId === id && s.state === 'firing');
  const paging = slo.burnAlert && slo.serviceId;

  let note: ReactNode;
  if (paging)
    note = (
      <>
        Page and ticket policies open alerts on{' '}
        <Link to={`/services/${slo.serviceId}`} className="text-accent-300 hover:text-accent-200">
          {slo.serviceName ?? 'the service'}
        </Link>
        , which page through its escalation policy and resolve themselves once the burn calms down.
      </>
    );
  else if (slo.burnAlert) note = 'Set a service on this SLO to page: until then, policies only notify their channels and record events.';
  else note = 'Paging is off for this SLO: policies only notify their channels and record events.';

  return (
    <div className="flex flex-col gap-4">
      <SectionCard title="Alert policies" icon={<BellRing />} description={note} bodyClassName="">
        {!policies.length ? (
          <EmptyState compact icon={<BellRing />} title="No alert policies" description="Edit the SLO to add multi-window burn-rate or budget policies." />
        ) : (
          <Table>
            <THead>
              <TH>Policy</TH>
              <TH>Action</TH>
              <TH>Now</TH>
              <TH>State</TH>
            </THead>
            <tbody>
              {policies.map((p) => {
                const states = firing(p.id);
                const long = st.burn?.[minutesLabel(p.longWindowMinutes ?? 60)] ?? null;
                const short = st.burn?.[minutesLabel(p.shortWindowMinutes ?? 5)] ?? null;
                return (
                  <TR key={p.id}>
                    <TD>
                      <div className="font-medium text-zinc-100">
                        {p.name}
                        {legacy && <span className="ml-1.5 text-[11px] font-normal text-zinc-500">(burn-rate paging)</span>}
                      </div>
                      <div className="mt-0.5 text-xs text-zinc-500">{condition(p)}</div>
                      {p.perGroup && slo.groupBy.length > 0 && <div className="text-[11px] text-zinc-600">Evaluated per group</div>}
                    </TD>
                    <TD>
                      <Badge tone={ACTION_META[p.action]?.tone ?? 'neutral'}>{ACTION_META[p.action]?.label ?? p.action}</Badge>
                      <div className="mt-1 max-w-64 text-[11px] text-zinc-500">{delivery(slo, p)}</div>
                    </TD>
                    <TD className="tabular text-xs whitespace-nowrap">
                      {p.kind === 'burn' ? (
                        <>
                          <span className="text-zinc-500">{minutesLabel(p.longWindowMinutes ?? 60)} </span>
                          <span className={burnColor(long, p.burnRate ?? 1)}>{formatBurn(long)}</span>
                          <span className="text-zinc-700"> · </span>
                          <span className="text-zinc-500">{minutesLabel(p.shortWindowMinutes ?? 5)} </span>
                          <span className={burnColor(short, p.burnRate ?? 1)}>{formatBurn(short)}</span>
                        </>
                      ) : (
                        <span className="text-zinc-300">{st.budgetRemaining !== null && st.budgetRemaining > 0 ? `${budgetLeft(st.budgetRemaining, 1)} left` : budgetLeft(st.budgetRemaining)}</span>
                      )}
                    </TD>
                    <TD>
                      {states.length ? (
                        <FiringStates slo={slo} states={states} />
                      ) : !p.enabled ? (
                        <Badge tone="slate">Off</Badge>
                      ) : (
                        <Badge tone="emerald">OK</Badge>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </SectionCard>

      <SectionCard
        title="Error-budget policies"
        icon={<ShieldAlert />}
        description="What happens when the budget runs low or out: freeze releases, declare an incident, notify, call a webhook."
        bodyClassName=""
      >
        {!slo.budgetPolicies.length ? (
          <EmptyState compact icon={<ShieldAlert />} title="No error-budget policies" description="Edit the SLO to freeze releases or declare an incident when the budget is spent." />
        ) : (
          <ul className="divide-y divide-zinc-800/70">
            {slo.budgetPolicies.map((p) => {
              const states = firing(`budget:${p.id}`);
              return (
                <li key={p.id} className="flex items-start gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-zinc-100">{p.name}</div>
                    <div className="mt-0.5 text-xs text-zinc-500">{describeBudgetPolicy(p)}</div>
                  </div>
                  {states.length ? (
                    <div className="flex flex-col items-end gap-1 text-[11px] text-zinc-400">
                      <Badge tone="rose" icon={<Siren />}>
                        Active
                      </Badge>
                      <span title={formatDateTime(states[0]!.since)}>since {relativeTime(states[0]!.since)}</span>
                    </div>
                  ) : !p.enabled ? (
                    <Badge tone="slate">Off</Badge>
                  ) : (
                    <Badge tone="emerald">Not triggered</Badge>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </SectionCard>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <SectionCard title="Recent alerts" description="Alerts this SLO opened, newest first." bodyClassName="">
          {!slo.alerts.length ? (
            <EmptyState compact title="No alerts yet" />
          ) : (
            <Table>
              <THead>
                <TH>Alert</TH>
                <TH>Status</TH>
                <TH>Opened</TH>
              </THead>
              <tbody>
                {slo.alerts.map((a) => (
                  <TR key={a.id}>
                    <TD>
                      <Link to={`/alerts/${a.id}`} className="font-medium text-zinc-100 hover:text-zinc-50">
                        {a.summary}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                        <span>#{a.id}</span>
                        {a.severity in SEVERITY_META && <SeverityBadge severity={a.severity as ComponentProps<typeof SeverityBadge>['severity']} />}
                      </div>
                    </TD>
                    <TD>
                      {a.status in ALERT_STATUS_META ? (
                        <AlertStatusBadge status={a.status as ComponentProps<typeof AlertStatusBadge>['status']} />
                      ) : (
                        <Badge tone="neutral">{a.status}</Badge>
                      )}
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-400">
                      <span title={formatDateTime(a.createdAt)}>{relativeTime(a.createdAt)}</span>
                      {a.resolvedAt && <div className="text-[11px] text-zinc-600">resolved {relativeTime(a.resolvedAt)}</div>}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>

        <SectionCard title="Incidents" description={slo.serviceId ? 'Declared by this SLO, or on its service during the window.' : 'Declared by this SLO.'} bodyClassName="">
          {!slo.incidents.length ? (
            <EmptyState compact title="No incidents" />
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {slo.incidents.map((i) => (
                <li key={i.id}>
                  <Link to={`/incidents/${i.ref}`} className="flex flex-col gap-1 px-4 py-2.5 hover:bg-zinc-800/30">
                    <div className="flex items-center gap-2">
                      <span className="tabular text-[11px] text-zinc-500">{i.ref}</span>
                      <span className="flex-1 truncate text-[13px] text-zinc-200">{i.title}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                      <Badge tone={i.resolvedAt ? 'slate' : 'rose'}>{i.resolvedAt ? 'Resolved' : 'Active'}</Badge>
                      <Badge tone="neutral">{i.severity}</Badge>
                      {i.declaredBySlo && <Badge tone="violet">Declared by this SLO</Badge>}
                      <span>{relativeTime(i.createdAt)}</span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
      {legacy && (
        <Card className="px-4 py-3 text-xs text-zinc-500">
          This SLO uses the original burn-rate paging (14.4× over 1 hour and 5 minutes). Edit it to switch to multi-window policies.
        </Card>
      )}
    </div>
  );
}
