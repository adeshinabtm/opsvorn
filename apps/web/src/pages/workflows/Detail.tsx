import clsx from 'clsx';
import { BookOpen, CalendarClock, Copy, Ellipsis, Eye, KeyRound, Pencil, Play, RefreshCw, RotateCcw, Trash2, Webhook } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { describeTrigger, type WorkflowDetail } from '@shared/workflows';
import { CodeBlock, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { RUN_INVALIDATE, useRuns, useVersions, useWorkflow, WF, wfApi } from './api';
import { JsonView, runHref, RunStatusBadge, shortDuration, StepOutline, SuccessRate, TagChips, TRIGGER_META, TriggerBadge, TriggerIcon } from './common';
import { RunModal } from './RunModal';

type Tab = 'runs' | 'versions';

export default function WorkflowDetailPage() {
  const { id } = useParams();
  const wf = useWorkflow(id);
  useDocumentTitle(wf.data?.name ?? 'Workflow');
  if (wf.error instanceof ApiError && wf.error.status === 404) return <NotFound />;
  if (wf.error && !wf.data) return <ErrorState error={wf.error} onRetry={() => void wf.refetch()} />;
  if (!wf.data) return <LoadingState />;
  return <Detail w={wf.data} />;
}

function Detail({ w }: { w: WorkflowDetail }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [tab, setTab] = useState<Tab>('runs');
  const [runOpen, setRunOpen] = useState(false);
  const versions = useVersions(w.id);
  const toggle = useAction((on: boolean) => wfApi.patch(w.id, { enabled: on }), {
    invalidate: [WF.list, WF.one],
    success: (d) => (d.enabled ? 'Workflow turned on' : 'Workflow turned off'),
  });
  const duplicate = useAction(() => wfApi.duplicate(w.id), {
    invalidate: [WF.list],
    success: (r) => `Created ${r.workflow.name}`,
    onSuccess: (r) => navigate(`/workflows/${r.workflow.id}/edit`),
  });
  const remove = useAction(() => wfApi.remove(w.id), {
    invalidate: RUN_INVALIDATE,
    success: `Deleted ${w.name}`,
    onSuccess: () => navigate('/workflows'),
  });
  const automatic = w.trigger.type !== 'manual';

  return (
    <>
      <PageHeader
        back={{ to: '/workflows', label: 'Workflows' }}
        title={w.name}
        icon={
          <span className="grid size-9 place-items-center rounded-lg bg-zinc-800 text-zinc-300 ring-1 ring-zinc-700/60 ring-inset">
            <TriggerIcon type={w.trigger.type} />
          </span>
        }
        description={w.description || undefined}
        meta={
          <>
            <TriggerBadge type={w.trigger.type} />
            {w.runbook && (
              <Badge tone="accent" icon={<BookOpen />}>
                Runbook
              </Badge>
            )}
            <Badge>v{w.version}</Badge>
            <TagChips tags={w.runbook ? w.tags.filter((t) => t !== 'runbook') : w.tags} />
            <span className="text-xs text-zinc-500">
              updated <RelativeTime value={w.updatedAt} />
              {w.updatedBy ? ` by ${w.updatedBy}` : ''}
            </span>
          </>
        }
        actions={
          <>
            <span className="mr-1 flex items-center gap-2 text-xs text-zinc-400" title={automatic ? 'Turn the automatic trigger on or off' : 'Manual workflows can always be run by hand'}>
              <Toggle checked={w.enabled} disabled={!canEdit || toggle.isPending} onChange={(on) => toggle.mutate(on)} />
              {w.enabled ? 'On' : 'Off'}
            </span>
            {canEdit && (
              <>
                <ButtonLink to={`/workflows/${w.id}/edit`} icon={<Pencil />}>
                  Edit
                </ButtonLink>
                <Button variant="primary" icon={<Play />} onClick={() => setRunOpen(true)}>
                  Run
                </Button>
                <Menu
                  width="w-48"
                  trigger={({ toggle: t, open }) => <Button variant="ghost" icon={<Ellipsis />} onClick={t} aria-label="More actions" aria-expanded={open} />}
                  items={[
                    { label: 'Duplicate', icon: <Copy />, onClick: () => duplicate.mutate() },
                    ...(w.runbook ? [{ label: 'Open runbook page', icon: <BookOpen />, href: `/workflows/runbooks/${w.id}` }] : []),
                    'divider',
                    {
                      label: 'Delete',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (
                          await confirmDialog({
                            title: `Delete ${w.name}?`,
                            message: 'The workflow, its versions and its run history are deleted. Running runs are cancelled.',
                            confirmLabel: 'Delete workflow',
                            danger: true,
                            typeToConfirm: w.stats.runs7d > 0 ? w.name : undefined,
                          })
                        )
                          remove.mutate();
                      },
                    },
                  ]}
                />
              </>
            )}
          </>
        }
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          <div className="mb-4 grid grid-cols-3 gap-3">
            <MiniStat label="Runs · 7d" value={w.stats.runs7d} />
            <MiniStat label="Success · 7d" value={<SuccessRate succeeded={w.stats.succeeded7d} failed={w.stats.failed7d} runs={w.stats.runs7d} className="" />} />
            <MiniStat label="Running now" value={w.stats.active} />
          </div>
          <Tabs<Tab>
            tabs={[
              { value: 'runs', label: 'Runs' },
              { value: 'versions', label: 'Versions', count: versions.data?.length },
            ]}
            value={tab}
            onChange={setTab}
            className="mb-3"
          />
          {tab === 'runs' ? <RunsTable workflowId={w.id} /> : <VersionsTab w={w} canEdit={canEdit} />}
        </div>
        <div className="space-y-4">
          <TriggerCard w={w} canEdit={canEdit} />
          <SectionCard title="Steps" description={pluralize(w.stepCount, 'step')} bodyClassName="p-2">
            {w.definition.steps.length ? <StepOutline steps={w.definition.steps} /> : <p className="p-2 text-xs text-zinc-500">No steps yet.</p>}
          </SectionCard>
          <DetailsCard w={w} />
        </div>
      </div>
      <RunModal workflow={w} open={runOpen} onClose={() => setRunOpen(false)} />
    </>
  );
}

function MiniStat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card className="px-4 py-3">
      <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular mt-1 text-lg font-semibold text-zinc-100">{value}</div>
    </Card>
  );
}

function RunsTable({ workflowId }: { workflowId: string }) {
  const navigate = useNavigate();
  const runs = useRuns({ workflowId, limit: 50 });
  return (
    <Card>
      {runs.isLoading ? (
        <LoadingState />
      ) : runs.error && !runs.data ? (
        <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
      ) : !runs.data?.length ? (
        <EmptyState compact icon={<Play />} title="No runs yet" description="Runs appear here when the trigger fires or someone runs the workflow by hand." />
      ) : (
        <Table>
          <THead>
            <TH className="w-14">#</TH>
            <TH>Status</TH>
            <TH>Trigger</TH>
            <TH className="hidden md:table-cell">Started</TH>
            <TH className="hidden sm:table-cell">Duration</TH>
            <TH className="hidden md:table-cell">Version</TH>
          </THead>
          <tbody>
            {runs.data.map((r) => (
              <TR key={r.id} onClick={() => navigate(runHref(r.id))}>
                <TD className="tabular text-zinc-500">{r.number}</TD>
                <TD>
                  <RunStatusBadge status={r.status} approvals={r.pendingApprovals} />
                </TD>
                <TD className="max-w-0 min-w-48">
                  <span className="flex items-center gap-2 text-xs text-zinc-300">
                    <TriggerIcon type={r.triggerKind} className="size-3.5 text-zinc-500" />
                    <span className="truncate">{r.triggerLabel}</span>
                  </span>
                  {r.error && <div className="mt-0.5 truncate text-xs text-rose-300/80">{r.error}</div>}
                </TD>
                <TD className="hidden text-xs text-zinc-400 md:table-cell">
                  <RelativeTime value={r.createdAt} />
                </TD>
                <TD className="tabular hidden text-xs text-zinc-400 sm:table-cell">{r.durationMs !== null ? shortDuration(r.durationMs) : '—'}</TD>
                <TD className="hidden text-xs text-zinc-500 md:table-cell">v{r.version}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function VersionsTab({ w, canEdit }: { w: WorkflowDetail; canEdit: boolean }) {
  const versions = useVersions(w.id);
  const [viewing, setViewing] = useState<number | null>(null);
  const restore = useAction((v: number) => wfApi.restore(w.id, v), {
    invalidate: [WF.one, WF.list, WF.versions],
    success: (r) => `Restored as version ${r.workflow.version}`,
  });
  return (
    <Card>
      {versions.isLoading ? (
        <LoadingState />
      ) : versions.error && !versions.data ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {(versions.data ?? []).map((v) => (
            <li key={v.version} className="flex items-center gap-3 px-4 py-3">
              <span className={clsx('tabular grid size-8 shrink-0 place-items-center rounded-md text-xs font-semibold ring-1 ring-inset', v.current ? 'bg-accent-500/15 text-accent-200 ring-accent-500/30' : 'bg-zinc-800 text-zinc-400 ring-zinc-700/60')}>
                v{v.version}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] text-zinc-200">
                  <span className="truncate">{v.note || (v.version === 1 ? 'Created' : 'Saved')}</span>
                  {v.current && <Badge tone="accent">Current</Badge>}
                </div>
                <div className="mt-0.5 text-xs text-zinc-500">
                  {v.createdBy ?? 'Someone'} · <span title={formatDateTime(v.createdAt)}><RelativeTime value={v.createdAt} /></span> · {pluralize(v.stepCount, 'step')} · {TRIGGER_META[v.triggerType].label} trigger
                </div>
              </div>
              <Button size="xs" variant="ghost" icon={<Eye />} onClick={() => setViewing(v.version)}>
                View
              </Button>
              {canEdit && !v.current && (
                <Button
                  size="xs"
                  icon={<RotateCcw />}
                  loading={restore.isPending && restore.variables === v.version}
                  onClick={async () => {
                    if (await confirmDialog({ title: `Restore version ${v.version}?`, message: 'Its steps and trigger are saved as a new version. Runs in progress keep the version they started with.', confirmLabel: 'Restore' })) restore.mutate(v.version);
                  }}
                >
                  Restore
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <VersionModal workflowId={w.id} version={viewing} onClose={() => setViewing(null)} />
    </Card>
  );
}

function VersionModal({ workflowId, version, onClose }: { workflowId: string; version: number | null; onClose: () => void }) {
  const v = useQuery({ queryKey: [WF.versions, workflowId, version], queryFn: () => wfApi.version(workflowId, version!), enabled: version !== null, staleTime: Infinity });
  return (
    <Modal open={version !== null} onClose={onClose} title={`Version ${version ?? ''}`} description={v.data?.note || 'The definition saved in this version.'} size="xl">
      {v.error ? <ErrorState error={v.error} /> : v.data ? <JsonView value={v.data.definition} maxHeight="max-h-[60vh]" /> : <LoadingState />}
    </Modal>
  );
}

function TriggerCard({ w, canEdit }: { w: WorkflowDetail; canEdit: boolean }) {
  const t = w.trigger;
  const channels = useChannels();
  const [secret, setSecret] = useState<{ url: string; secret: string | null } | null>(null);
  const rotate = useAction((signing: boolean) => wfApi.rotateWebhook(w.id, signing), {
    invalidate: [WF.one],
    onSuccess: (r) => setSecret({ url: r.url, secret: r.secret }),
  });
  const rows: Array<[string, ReactNode]> = [];
  if (t.type === 'alert' || t.type === 'incident') {
    rows.push(['Events', (t.events?.length ? t.events : [t.type === 'alert' ? 'created' : 'declared']).join(', ')]);
    if (t.severities?.length) rows.push(['Severities', t.severities.join(', ')]);
    if (t.serviceIds?.length) rows.push(['Services', pluralize(t.serviceIds.length, 'service')]);
    if (t.sources?.length) rows.push(['Sources', t.sources.join(', ')]);
    if (t.monitorTags?.length) rows.push(['Monitor tags', <TagChips key="t" tags={t.monitorTags} />]);
  }
  if (t.type === 'monitor') {
    rows.push(['States', (t.states?.length ? t.states : ['any change']).join(', ')]);
    if (t.monitorIds?.length) rows.push(['Monitors', pluralize(t.monitorIds.length, 'monitor')]);
    if (t.monitorTags?.length) rows.push(['Tags', <TagChips key="t" tags={t.monitorTags} />]);
  }
  if (t.type === 'schedule') {
    rows.push(['Cron', <code key="c" className="font-mono text-xs">{t.cron}</code>]);
    rows.push(['Time zone', t.timezone || 'UTC']);
    rows.push(['Next run', w.nextRunAt && w.enabled ? <span key="n" title={formatDateTime(w.nextRunAt)}><RelativeTime value={w.nextRunAt} /></span> : 'Off']);
  }
  if (t.condition) rows.push(['Condition', <code key="c" className="font-mono text-xs break-all text-zinc-300">{t.condition}</code>]);
  if (t.inputs?.length) rows.push(['Inputs', t.inputs.map((f) => f.label || f.key).join(', ')]);
  const notify = w.definition.settings?.notifyOnFailure ?? [];

  return (
    <SectionCard title="Trigger" icon={<TriggerIcon type={t.type} />} description={describeTrigger(t)}>
      {rows.length > 0 && <DescriptionList items={rows} />}
      {t.type === 'webhook' && (
        <div className={clsx('space-y-2', rows.length && 'mt-4')}>
          {w.webhook ? (
            <>
              <CopyField value={w.webhook.url} />
              <p className="text-xs text-zinc-500">
                POST JSON or form data. {w.webhook.hasSecret ? 'Requests must carry X-Opsvorn-Signature: sha256=<HMAC of the body>.' : 'Anyone with the URL can start a run; add a signing secret to require signed requests.'} Send an Idempotency-Key header to drop retries.
              </p>
              {canEdit && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    size="xs"
                    icon={<RefreshCw />}
                    onClick={async () => {
                      if (await confirmDialog({ title: 'Rotate the webhook URL?', message: 'The current URL stops working immediately.', confirmLabel: 'Rotate' })) rotate.mutate(w.webhook!.hasSecret);
                    }}
                  >
                    Rotate URL
                  </Button>
                  <Button
                    size="xs"
                    icon={<KeyRound />}
                    onClick={async () => {
                      if (await confirmDialog({ title: w.webhook!.hasSecret ? 'Replace the signing secret?' : 'Require signed requests?', message: 'A new URL and signing secret are created; the old URL stops working.', confirmLabel: 'Continue' }))
                        rotate.mutate(true);
                    }}
                  >
                    {w.webhook.hasSecret ? 'New signing secret' : 'Add signing secret'}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-zinc-500">Save the workflow to get its URL.</p>
          )}
        </div>
      )}
      {t.type === 'schedule' && !w.enabled && (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-amber-300/80">
          <CalendarClock className="size-3.5" /> Turn the workflow on to start the schedule.
        </p>
      )}
      {notify.length > 0 && (
        <p className="mt-3 text-xs text-zinc-500">
          Failures notify {notify.map((id) => channels.data?.find((c) => c.id === id)?.name ?? 'a channel').join(', ')}.
        </p>
      )}
      <Modal
        open={!!secret}
        onClose={() => setSecret(null)}
        title="Webhook updated"
        icon={<Webhook />}
        description={secret?.secret ? 'Copy the signing secret now; it is not shown again.' : 'The old URL no longer works.'}
        footer={<Button onClick={() => setSecret(null)}>Done</Button>}
        size="lg"
      >
        {secret && (
          <div className="space-y-3">
            <CopyField value={secret.url} />
            {secret.secret && (
              <>
                <CopyField value={secret.secret} />
                <CodeBlock
                  label="Example"
                  wrap
                  code={`body='{"service":"checkout","reason":"deploy"}'\nsig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac '${secret.secret}' | sed 's/^.* //')\ncurl -X POST '${secret.url}' \\\n  -H 'Content-Type: application/json' \\\n  -H "X-Opsvorn-Signature: sha256=$sig" \\\n  -d "$body"`}
                />
              </>
            )}
          </div>
        )}
      </Modal>
    </SectionCard>
  );
}

function DetailsCard({ w }: { w: WorkflowDetail }) {
  return (
    <SectionCard title="Details">
      <DescriptionList
        items={[
          ['Team', w.team || '—'],
          ['Concurrency', w.definition.settings?.maxConcurrentRuns === 1 ? 'One run at a time' : `Up to ${w.definition.settings?.maxConcurrentRuns ?? 5} runs at once`],
          ['Created', <span key="c" title={formatDateTime(w.createdAt)}>{w.createdBy ? `${w.createdBy}, ` : ''}<RelativeTime value={w.createdAt} /></span>],
          ['Id', <code key="i" className="font-mono text-xs text-zinc-400">{w.id}</code>],
        ]}
      />
    </SectionCard>
  );
}
