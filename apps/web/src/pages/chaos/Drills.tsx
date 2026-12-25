import { clsx } from 'clsx';
import { BellRing, CircleAlert, CircleCheck, CircleX, Info, Pencil, Play, Plus, Siren, Square, Trash2, TriangleAlert, UserRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { DrillReport, ReadinessIssue } from '@shared/chaos';
import { DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, timezones, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { chaosApi, useDrill, useDrillRun, useDrills, type Drill, type DrillInput, type DrillRunSummary, type Readiness } from './api';
import { formatSec, KillSwitchBanner } from './common';
import { ChaosHeader } from './Experiments';

const SEVERITY_TONE: Record<Drill['severity'], BadgeTone> = { critical: 'rose', high: 'orange', warning: 'amber', info: 'sky' };

export function DrillList() {
  useDocumentTitle('Fire drills');
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const q = useDrills();
  return (
    <div>
      <ChaosHeader
        title="Chaos engineering"
        description="Fire drills page the real on-call rotation with a [DRILL] alert and measure how fast someone answers."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing(true)}>
              New drill
            </Button>
          )
        }
      />
      <DrillModal open={editing} onClose={() => setEditing(false)} onSaved={(d) => navigate(`/chaos/drills/${d.id}`)} />
      <QueryState query={q}>
        {(drills) =>
          drills.length === 0 ? (
            <EmptyState
              icon={<Siren />}
              title="No fire drills yet"
              description="A drill opens a clearly labelled test alert on a service, pages whoever is on call through its escalation policy, and reports who was reachable and how fast they acknowledged."
              action={
                canEdit && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setEditing(true)}>
                    Create a drill
                  </Button>
                )
              }
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-800">
              <Table>
                <THead>
                  <TH>Drill</TH>
                  <TH>Severity</TH>
                  <TH>Last drill</TH>
                  <TH>Time to acknowledge</TH>
                  <TH>Readiness</TH>
                  <TH>Next</TH>
                </THead>
                <tbody>
                  {drills.map((d) => (
                    <TR key={d.id} onClick={() => navigate(`/chaos/drills/${d.id}`)}>
                      <TD>
                        <div className="text-[13px] font-medium text-zinc-100">{d.name}</div>
                        <div className="text-[11px] text-zinc-500">{d.serviceName ?? 'Deleted service'}</div>
                      </TD>
                      <TD>
                        <Badge tone={SEVERITY_TONE[d.severity]}>{d.severity}</Badge>
                      </TD>
                      <TD>{d.lastRun ? <DrillResult run={d.lastRun} /> : <span className="text-xs text-zinc-600">Never run</span>}</TD>
                      <TD className="tabular text-xs">
                        {d.lastRun?.ttaSec !== null && d.lastRun?.ttaSec !== undefined ? (
                          <span className={d.lastRun.ttaSec > d.ackTargetSec ? 'text-amber-300' : 'text-zinc-200'}>
                            {formatSec(d.lastRun.ttaSec)} <span className="text-zinc-600">/ {formatSec(d.ackTargetSec)}</span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">— / {formatSec(d.ackTargetSec)}</span>
                        )}
                      </TD>
                      <TD>
                        {d.lastRun ? (
                          d.lastRun.issues ? (
                            <Badge tone="amber">
                              {d.lastRun.issues} issue{d.lastRun.issues === 1 ? '' : 's'}
                            </Badge>
                          ) : (
                            <Badge tone="emerald">Ready</Badge>
                          )
                        ) : (
                          <span className="text-xs text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD className="text-xs text-zinc-400">{d.scheduleEnabled && d.nextRunAt ? <RelativeTime value={d.nextRunAt} /> : 'Manual'}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )
        }
      </QueryState>
    </div>
  );
}

export function DrillResult({ run }: { run: Pick<DrillRunSummary, 'status' | 'resolution' | 'ackedBy'> }) {
  if (run.status === 'running') return <Badge tone="sky">Paging…</Badge>;
  if (run.resolution === 'acknowledged') return <Badge tone="emerald">Acknowledged{run.ackedBy ? ` by ${run.ackedBy}` : ''}</Badge>;
  if (run.resolution === 'timed_out') return <Badge tone="rose">Nobody answered</Badge>;
  if (run.resolution === 'stopped') return <Badge tone="neutral">Stopped</Badge>;
  return <Badge tone="rose">{run.status}</Badge>;
}

// ---------------------------------------------------------------- create / edit

function DrillModal({ open, onClose, drill, onSaved }: { open: boolean; onClose: () => void; drill?: Drill; onSaved?: (d: Drill) => void }) {
  const services = useServices();
  const blank = (): DrillInput => ({
    name: '',
    description: '',
    serviceId: '',
    team: '',
    severity: 'high',
    autoResolveMinutes: 15,
    resolveOnAck: true,
    ackTargetSec: 300,
    scheduleCron: null,
    scheduleTimezone: browserTimezone(),
    scheduleEnabled: false,
  });
  const [form, setForm] = useState<DrillInput>(blank);
  useEffect(() => {
    if (!open) return;
    setForm(
      drill
        ? {
            name: drill.name,
            description: drill.description,
            serviceId: drill.serviceId,
            team: drill.team,
            severity: drill.severity,
            autoResolveMinutes: drill.autoResolveMinutes,
            resolveOnAck: drill.resolveOnAck,
            ackTargetSec: drill.ackTargetSec,
            scheduleCron: drill.scheduleCron,
            scheduleTimezone: drill.scheduleTimezone,
            scheduleEnabled: drill.scheduleEnabled,
          }
        : blank(),
    );
  }, [open, drill]);
  const save = useAction(
    () => {
      const body = { ...form, scheduleCron: form.scheduleCron?.trim() || null };
      return drill ? chaosApi.updateDrill(drill.id, body) : chaosApi.createDrill(body);
    },
    {
      invalidate: [['chaos']],
      success: drill ? 'Drill saved' : 'Drill created',
      onSuccess: (d) => {
        onClose();
        onSaved?.(d);
      },
    },
  );
  const problem = !form.name.trim() ? 'Name the drill.' : !form.serviceId ? 'Pick the service whose on-call to page.' : form.scheduleEnabled && !form.scheduleCron?.trim() ? 'Enter a cron expression.' : null;
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={drill ? 'Edit fire drill' : 'New fire drill'}
      description="The alert is titled “[DRILL] …” so responders know it is a test, but it pages exactly like a real one."
      icon={<Siren />}
      footer={
        <>
          <span className="mr-auto text-xs text-zinc-400">{problem}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={() => save.mutate()}>
            {drill ? 'Save' : 'Create drill'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={form.name} placeholder="Payments on-call" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Service" required hint="Its escalation policy decides who gets paged.">
            <Select
              value={form.serviceId}
              placeholder="Choose a service"
              onChange={(e) => setForm({ ...form, serviceId: e.target.value })}
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        </FormGrid>
        <Field label="Description">
          <Textarea rows={2} value={form.description} placeholder="Monthly check that payments on-call can be reached at night." onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
        <FormGrid cols={3}>
          <Field label="Severity">
            <Select
              value={form.severity}
              onChange={(e) => setForm({ ...form, severity: e.target.value as Drill['severity'] })}
              options={['critical', 'high', 'warning', 'info'].map((s) => ({ value: s, label: s }))}
            />
          </Field>
          <Field label="Acknowledge within" hint="Slower acks are flagged.">
            <NumberInput value={Math.round(form.ackTargetSec / 60)} min={1} max={1440} suffix="min" onChange={(v) => setForm({ ...form, ackTargetSec: Math.max(1, v ?? 5) * 60 })} />
          </Field>
          <Field label="Give up after" hint="Then the drill alert resolves.">
            <NumberInput value={form.autoResolveMinutes} min={1} max={1440} suffix="min" onChange={(v) => setForm({ ...form, autoResolveMinutes: v ?? 15 })} />
          </Field>
        </FormGrid>
        <Toggle checked={form.resolveOnAck} onChange={(resolveOnAck) => setForm({ ...form, resolveOnAck })} label="Resolve as soon as someone acknowledges" description="Stops escalation the moment the drill has its answer." />
        <Toggle checked={form.scheduleEnabled} onChange={(scheduleEnabled) => setForm({ ...form, scheduleEnabled })} label="Run on a schedule" description="Unannounced drills find stale phone numbers before a real outage does." />
        {form.scheduleEnabled && (
          <FormGrid>
            <Field label="Cron" hint="“0 3 1 * *” is 03:00 on the 1st of each month.">
              <Input mono value={form.scheduleCron ?? ''} placeholder="0 3 1 * *" onChange={(e) => setForm({ ...form, scheduleCron: e.target.value })} />
            </Field>
            <Field label="Timezone">
              <Select value={form.scheduleTimezone} onChange={(e) => setForm({ ...form, scheduleTimezone: e.target.value })} options={timezones().map((z) => ({ value: z, label: z }))} />
            </Field>
          </FormGrid>
        )}
        {form.serviceId && <ReadinessPreview serviceId={form.serviceId} />}
      </div>
    </Modal>
  );
}

function ReadinessPreview({ serviceId }: { serviceId: string }) {
  const [state, setState] = useState<Readiness | null>(null);
  useEffect(() => {
    let live = true;
    chaosApi
      .readiness(serviceId)
      .then((r) => live && setState(r))
      .catch(() => live && setState(null));
    return () => {
      live = false;
    };
  }, [serviceId]);
  if (!state) return null;
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <ReadinessSummary readiness={state} />
    </div>
  );
}

// ---------------------------------------------------------------- readiness

const ISSUE_ICON: Record<ReadinessIssue['severity'], React.ReactNode> = {
  critical: <CircleAlert className="size-3.5 shrink-0 text-rose-400" />,
  warning: <TriangleAlert className="size-3.5 shrink-0 text-amber-400" />,
  info: <Info className="size-3.5 shrink-0 text-sky-400" />,
};

export function IssueList({ issues }: { issues: ReadinessIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="flex flex-col gap-1.5 text-xs">
      {issues.map((i, n) => (
        <li key={n} className="flex items-start gap-2 text-zinc-300">
          <span className="mt-px">{ISSUE_ICON[i.severity]}</span>
          {i.message}
        </li>
      ))}
    </ul>
  );
}

function ReadinessSummary({ readiness }: { readiness: Readiness }) {
  const blocking = readiness.issues.filter((i) => i.severity !== 'info').length;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {blocking ? (
          <Badge tone="amber" icon={<TriangleAlert />}>
            {blocking} readiness issue{blocking === 1 ? '' : 's'}
          </Badge>
        ) : (
          <Badge tone="emerald" icon={<CircleCheck />}>
            Ready to page
          </Badge>
        )}
        <span className="text-zinc-500">
          {readiness.policyName ? (
            <>
              Policy{' '}
              <Link className="text-zinc-300 hover:underline" to={`/escalation-policies/${readiness.policyId}`}>
                {readiness.policyName}
              </Link>
            </>
          ) : (
            'No escalation policy'
          )}
          {readiness.firstResponders.length > 0 && ` · would page ${readiness.firstResponders.map((r) => r.name).join(', ')} first`}
        </span>
      </div>
      <IssueList issues={readiness.issues} />
    </div>
  );
}

// ---------------------------------------------------------------- detail

export function DrillDetail() {
  const { id } = useParams();
  const q = useDrill(id);
  useDocumentTitle(q.data?.name ?? 'Fire drill');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState(false);
  const run = useAction(
    async () => {
      const d = q.data!;
      const ok = await confirmDialog({
        title: `Page ${d.serviceName ?? 'the service'}'s on-call now?`,
        message: `This opens a [DRILL] ${d.severity} alert and pages real people through the escalation policy. It resolves when someone acknowledges${d.resolveOnAck ? '' : ' and the drill ends'}, or after ${pluralize(d.autoResolveMinutes, 'minute')}.`,
        confirmLabel: 'Start the drill',
      });
      return ok ? chaosApi.runDrill(d.id) : null;
    },
    { invalidate: [['chaos']], onSuccess: (r) => r && navigate(`/chaos/drill-runs/${r.id}`) },
  );
  const remove = useAction(() => chaosApi.deleteDrill(id!), { invalidate: [['chaos']], success: 'Drill deleted', onSuccess: () => navigate('/chaos/drills') });
  return (
    <QueryState query={q}>
      {(d) => {
        const running = d.runs.find((r) => r.status === 'running');
        return (
          <div>
            <PageHeader
              title={d.name}
              description={d.description || undefined}
              icon={<Siren />}
              back={{ to: '/chaos/drills', label: 'Fire drills' }}
              meta={
                <>
                  <Badge tone={SEVERITY_TONE[d.severity]}>{d.severity}</Badge>
                  {d.serviceName && (
                    <Link to={`/services/${d.serviceId}`} className="hover:text-zinc-200">
                      {d.serviceName}
                    </Link>
                  )}
                  <span>ack target {formatSec(d.ackTargetSec)}</span>
                  {d.scheduleEnabled && d.nextRunAt && (
                    <span>
                      next <RelativeTime value={d.nextRunAt} />
                    </span>
                  )}
                </>
              }
              actions={
                canEdit && (
                  <>
                    <Button
                      variant="ghost"
                      icon={<Trash2 />}
                      disabled={Boolean(running)}
                      onClick={async () => {
                        if (await confirmDialog({ title: `Delete “${d.name}”?`, message: 'Its drill history is deleted too.', confirmLabel: 'Delete', danger: true })) remove.mutate();
                      }}
                    >
                      Delete
                    </Button>
                    <Button icon={<Pencil />} onClick={() => setEditing(true)}>
                      Edit
                    </Button>
                    {running ? (
                      <Button variant="primary" icon={<BellRing />} onClick={() => navigate(`/chaos/drill-runs/${running.id}`)}>
                        Watch drill
                      </Button>
                    ) : (
                      <Button variant="primary" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
                        Run drill now
                      </Button>
                    )}
                  </>
                )
              }
            />
            <KillSwitchBanner />
            <DrillModal open={editing} onClose={() => setEditing(false)} drill={d} />
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_380px]">
              <SectionCard title="Drills" bodyClassName="p-0">
                {d.runs.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[13px] text-zinc-500">Not run yet.</div>
                ) : (
                  <Table>
                    <THead>
                      <TH>Started</TH>
                      <TH>Result</TH>
                      <TH>First page</TH>
                      <TH>Acknowledged</TH>
                      <TH>Issues</TH>
                      <TH>Trigger</TH>
                    </THead>
                    <tbody>
                      {d.runs.map((r) => (
                        <TR key={r.id} onClick={() => navigate(`/chaos/drill-runs/${r.id}`)}>
                          <TD>
                            <RelativeTime value={r.startedAt} className="text-zinc-300" />
                          </TD>
                          <TD>
                            <DrillResult run={r} />
                          </TD>
                          <TD className="tabular text-xs text-zinc-300">{formatSec(r.ttpSec)}</TD>
                          <TD className={clsx('tabular text-xs', r.ttaSec !== null && r.ttaSec > d.ackTargetSec ? 'text-amber-300' : 'text-zinc-300')}>{formatSec(r.ttaSec)}</TD>
                          <TD>{r.issues ? <Badge tone="amber">{r.issues}</Badge> : <span className="text-xs text-zinc-600">0</span>}</TD>
                          <TD className="text-xs text-zinc-500">{r.trigger}</TD>
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                )}
              </SectionCard>
              <div className="flex flex-col gap-5">
                <SectionCard title="Paging readiness" description="Checked now, before anyone is paged.">
                  {d.readiness ? <ReadinessSummary readiness={d.readiness} /> : <p className="text-xs text-zinc-500">Could not check readiness.</p>}
                </SectionCard>
                <SectionCard title="Settings">
                  <DescriptionList
                    items={[
                      ['Alert severity', d.severity],
                      ['Resolves', d.resolveOnAck ? `On acknowledge, or after ${d.autoResolveMinutes} min` : `After ${d.autoResolveMinutes} min`],
                      ['Schedule', d.scheduleEnabled && d.scheduleCron ? `${d.scheduleCron} (${d.scheduleTimezone})` : 'Manual'],
                      ['Team', d.team || '—'],
                    ]}
                  />
                </SectionCard>
              </div>
            </div>
          </div>
        );
      }}
    </QueryState>
  );
}

// ---------------------------------------------------------------- one drill

export function DrillRunPage() {
  const { id } = useParams();
  const q = useDrillRun(id);
  useDocumentTitle('Fire drill report');
  const canEdit = useCan('responder');
  const stop = useAction(() => chaosApi.stopDrillRun(id!), { invalidate: [['chaos']], success: 'Drill stopped and its alert resolved' });
  return (
    <QueryState query={q}>
      {(r) => {
        const rep = r.report;
        const target = r.ackTargetSec;
        return (
          <div>
            <PageHeader
              title={`${r.drillName ?? 'Fire drill'} report`}
              icon={<Siren />}
              back={{ to: `/chaos/drills/${r.drillId}`, label: r.drillName ?? 'Drill' }}
              meta={
                <>
                  {r.status === 'running' ? <Badge tone="sky">Paging…</Badge> : <DrillResult run={{ status: r.status, resolution: rep?.resolution ?? null, ackedBy: rep?.ackedBy ?? null }} />}
                  {r.serviceName && <span>{r.serviceName}</span>}
                  <span>
                    started <RelativeTime value={r.startedAt} />
                  </span>
                  {rep?.policyName && <span>policy {rep.policyName}</span>}
                  {r.alertId && (
                    <Link to={`/alerts/${r.alertId}`} className="text-accent-300 hover:underline">
                      Alert #{r.alertId}
                    </Link>
                  )}
                </>
              }
              actions={
                r.status === 'running' &&
                canEdit && (
                  <Button variant="danger" icon={<Square />} loading={stop.isPending} onClick={() => stop.mutate()}>
                    Stop drill
                  </Button>
                )
              }
            />
            {!rep ? (
              <EmptyState icon={<Siren />} title="No report" description="This drill never opened its alert." />
            ) : (
              <div className="flex flex-col gap-5">
                <DrillTimeline rep={rep} target={target} live={r.status === 'running'} resolveBy={r.resolveBy} />
                <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_380px]">
                  <div className="flex min-w-0 flex-col gap-5">
                    <SectionCard title="Responders" icon={<UserRound />} bodyClassName="p-0">
                      {rep.responders.length === 0 ? (
                        <div className="px-4 py-6 text-center text-xs text-zinc-500">Nobody was targeted.</div>
                      ) : (
                        <Table>
                          <THead>
                            <TH>Person</TH>
                            <TH>Paged</TH>
                            <TH>Reachable</TH>
                            <TH>Contact methods</TH>
                            <TH>Acknowledged</TH>
                          </THead>
                          <tbody>
                            {rep.responders.map((p) => (
                              <TR key={p.userId}>
                                <TD className="text-[13px] text-zinc-200">{p.name}</TD>
                                <TD>
                                  <YesNo value={p.paged} />
                                </TD>
                                <TD>
                                  <YesNo value={p.reachable} bad />
                                </TD>
                                <TD>
                                  <div className="flex flex-wrap gap-1">
                                    {p.methods.map((m, i) => (
                                      <Badge key={i} tone={m.status === 'sent' ? 'emerald' : m.status === 'failed' ? 'rose' : 'neutral'} className="font-normal">
                                        <span title={m.error ?? undefined}>
                                          {m.type}: {m.status}
                                        </span>
                                      </Badge>
                                    ))}
                                    {p.methods.length === 0 && <span className="text-xs text-rose-300">none</span>}
                                  </div>
                                </TD>
                                <TD>
                                  <YesNo value={p.acked} />
                                </TD>
                              </TR>
                            ))}
                          </tbody>
                        </Table>
                      )}
                    </SectionCard>
                    <SectionCard title="Notifications" icon={<BellRing />} bodyClassName="p-0">
                      {rep.notifications.length === 0 ? (
                        <div className="px-4 py-6 text-center text-xs text-zinc-500">None sent.</div>
                      ) : (
                        <Table>
                          <THead>
                            <TH>To</TH>
                            <TH>Method</TH>
                            <TH>Status</TH>
                            <TH>Sent</TH>
                          </THead>
                          <tbody>
                            {rep.notifications.map((n, i) => (
                              <TR key={i}>
                                <TD className="text-xs text-zinc-300">{n.userName ?? n.channelName ?? '—'}</TD>
                                <TD className="text-xs text-zinc-400">{n.method ?? '—'}</TD>
                                <TD>
                                  <Badge tone={n.status === 'sent' ? 'emerald' : n.status === 'failed' ? 'rose' : 'neutral'}>{n.status}</Badge>
                                  {n.error && <div className="mt-0.5 max-w-72 truncate text-[11px] text-rose-300" title={n.error}>{n.error}</div>}
                                </TD>
                                <TD className="text-xs text-zinc-400">{n.sentAt ? formatDateTime(n.sentAt, { second: '2-digit' }) : n.scheduledAt ? `due ${formatDateTime(n.scheduledAt)}` : '—'}</TD>
                              </TR>
                            ))}
                          </tbody>
                        </Table>
                      )}
                    </SectionCard>
                  </div>
                  <div className="flex min-w-0 flex-col gap-5">
                    <SectionCard title="Readiness findings">
                      {rep.readiness.length ? <IssueList issues={rep.readiness} /> : <p className="flex items-center gap-2 text-xs text-emerald-300"><CircleCheck className="size-3.5" /> Everyone was reachable.</p>}
                    </SectionCard>
                    {rep.escalations.length > 0 && (
                      <SectionCard title="Escalations">
                        <ol className="flex flex-col gap-1.5 text-xs">
                          {rep.escalations.map((e, i) => (
                            <li key={i} className="flex gap-2">
                              <span className="tabular shrink-0 text-zinc-500">{formatDateTime(e.at, { second: '2-digit' })}</span>
                              <span className="text-zinc-300">{e.message}</span>
                            </li>
                          ))}
                        </ol>
                      </SectionCard>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      }}
    </QueryState>
  );
}

function YesNo({ value, bad }: { value: boolean; bad?: boolean }) {
  return value ? <CircleCheck className="size-4 text-emerald-400" aria-label="yes" /> : <CircleX className={clsx('size-4', bad ? 'text-rose-400' : 'text-zinc-600')} aria-label="no" />;
}

function DrillTimeline({ rep, target, live, resolveBy }: { rep: DrillReport; target: number | null; live: boolean; resolveBy: string | null }) {
  const steps = [
    { label: 'Alert opened', at: rep.createdAt, sub: null as string | null, tone: 'neutral' },
    { label: 'First page sent', at: rep.firstPageAt, sub: rep.ttpSec !== null ? `+${formatSec(rep.ttpSec)}` : null, tone: rep.firstPageAt ? 'neutral' : 'rose' },
    {
      label: rep.ackedBy ? `Acknowledged by ${rep.ackedBy}` : 'Acknowledged',
      at: rep.ackedAt,
      sub: rep.ttaSec !== null ? `+${formatSec(rep.ttaSec)}${target ? ` (target ${formatSec(target)})` : ''}` : null,
      tone: rep.ackedAt ? (target && rep.ttaSec !== null && rep.ttaSec > target ? 'amber' : 'emerald') : 'rose',
    },
    {
      label: rep.resolution === 'timed_out' ? 'Timed out' : rep.resolution === 'stopped' ? 'Stopped' : 'Resolved',
      at: rep.resolvedAt,
      sub: live && resolveBy ? `gives up ${formatDateTime(resolveBy)}` : null,
      tone: rep.resolution === 'timed_out' ? 'rose' : 'neutral',
    },
  ];
  return (
    <ol className="grid grid-cols-2 gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 md:grid-cols-4">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-col gap-1">
          <span className={clsx('h-1 rounded-full', s.at ? (s.tone === 'amber' ? 'bg-amber-500' : s.tone === 'emerald' ? 'bg-emerald-500' : 'bg-accent-500') : live ? 'animate-pulse bg-zinc-700' : 'bg-zinc-800')} />
          <span className="text-[13px] font-medium text-zinc-200">{s.label}</span>
          <span className="text-xs text-zinc-500">{s.at ? formatDateTime(s.at, { second: '2-digit' }) : live ? 'waiting…' : 'never'}</span>
          {s.sub && <span className={clsx('tabular text-xs', s.tone === 'amber' ? 'text-amber-300' : 'text-zinc-400')}>{s.sub}</span>}
        </li>
      ))}
    </ol>
  );
}
