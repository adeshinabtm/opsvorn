import { clsx } from 'clsx';
import { BellRing, ExternalLink, GitCompareArrows, GitPullRequest, History, Milestone, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { FAILURE_REASON_LABELS, repositoryWebUrl, sourceLabel, type Deployment, type DeploymentChange, type DeploymentDetail } from '@shared/devtools';
import { DescriptionList, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, relativeTime } from '../../lib/format';
import { ServiceChip, servicePath } from '../apm/util';
import { useDeployment, useSetDeploymentFailed } from './api';
import { DeployStatusBadge, fmtSpan, LeadStageLegend, LeadTimeBar, metricExpr, MonitorThis, ProviderBadge } from './parts';
import { SourceLink } from './SourceLink';

export const UNMAPPED = '(unmapped)';

/** APM deployment comparison of a service version. */
export function compareLink(d: Pick<Deployment, 'service' | 'env' | 'version'>): string | null {
  if (!d.service || !d.version) return null;
  const qs = new URLSearchParams({ tab: 'deployments', env: d.env, version: d.version });
  return `${servicePath(d.service)}?${qs.toString()}`;
}

export function FailureBadge({ d }: { d: Deployment }) {
  if (!d.failed) return null;
  const label = d.failureReason ? FAILURE_REASON_LABELS[d.failureReason] : 'Failed';
  return (
    <Badge tone="rose" icon={d.failureReason === 'alert' ? <BellRing /> : d.failureReason === 'rollback' ? <Undo2 /> : undefined} title={d.failureDetail ?? label}>
      {label}
    </Badge>
  );
}

function ServiceCell({ d }: { d: Deployment }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {d.service ? <ServiceChip service={d.service} to={servicePath(d.service)} className="text-zinc-100" /> : <span className="text-xs text-amber-300/90">Unmapped</span>}
      {d.repo && <span className="truncate font-mono text-[11px] text-zinc-500">{d.repo}</span>}
    </div>
  );
}

export function DeploymentsTable({ deployments, onOpen, selected }: { deployments: Deployment[]; onOpen: (id: string) => void; selected?: string | null }) {
  const max = Math.max(0, ...deployments.map((d) => d.leadTime?.totalMs ?? 0));
  return (
    <Table>
      <THead>
        <TH>Status</TH>
        <TH>Service</TH>
        <TH>Env</TH>
        <TH>Version</TH>
        <TH>Commit</TH>
        <TH className="min-w-48">Lead time</TH>
        <TH>Change failure</TH>
        <TH>Author</TH>
        <TH className="text-right">Started</TH>
      </THead>
      <tbody>
        {deployments.map((d) => (
          <TR key={d.id} onClick={() => onOpen(d.id)} selected={selected === d.id}>
            <TD>
              <div className="flex items-center gap-1.5">
                <DeployStatusBadge status={d.status} />
                {d.rollback && (
                  <Badge tone="amber" icon={<Undo2 />} title="Deployed an older version">
                    Rollback
                  </Badge>
                )}
              </div>
            </TD>
            <TD className="max-w-52">
              <ServiceCell d={d} />
            </TD>
            <TD>
              <Badge tone="neutral">{d.env}</Badge>
            </TD>
            <TD className="max-w-40">
              <span className="block truncate font-mono text-xs text-zinc-200" title={d.version ?? undefined}>
                {d.version ?? '—'}
              </span>
            </TD>
            <TD>
              <SourceLink repoUrl={d.repoUrl} sha={d.sha} />
            </TD>
            <TD>
              <LeadTimeBar breakdown={d.leadTime} max={max} />
            </TD>
            <TD>
              <div className="flex items-center gap-1.5">
                <FailureBadge d={d} />
                {d.alert && (
                  <Link to={`/alerts/${d.alert.id}`} onClick={(e) => e.stopPropagation()} className="text-xs text-rose-300 hover:underline" title={d.alert.summary}>
                    #{d.alert.id}
                  </Link>
                )}
                {!d.failed && <span className="text-xs text-zinc-600">—</span>}
              </div>
            </TD>
            <TD className="max-w-32 truncate text-xs text-zinc-300">{d.author ?? '—'}</TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(d.startedAt)}>
              {relativeTime(d.startedAt)}
              {d.durationMs !== null && <div className="text-[11px] text-zinc-600">took {fmtSpan(d.durationMs)}</div>}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function changeBreakdown(c: DeploymentChange) {
  return { codingMs: c.codingMs, reviewMs: c.reviewMs, waitingMs: c.waitingMs, deployingMs: c.deployingMs, totalMs: c.leadTimeMs, changes: 1 };
}

function ChangesList({ d }: { d: DeploymentDetail }) {
  if (!d.changes.length) {
    return <p className="text-xs text-zinc-500">No commits or pull requests are linked to this deploy yet. Lead time needs pushes or merged pull requests for the deployed commit.</p>;
  }
  const max = Math.max(...d.changes.map((c) => c.leadTimeMs));
  return (
    <ul className="flex flex-col divide-y divide-zinc-800/60 rounded-lg border border-zinc-800/80">
      {d.changes.map((c) => (
        <li key={c.key} className="flex flex-col gap-1.5 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {c.kind === 'pr' ? <GitPullRequest className="size-3.5 shrink-0 text-violet-300" /> : <Milestone className="size-3.5 shrink-0 text-zinc-500" />}
            {c.url ? (
              <a href={c.url} target="_blank" rel="noreferrer" className="truncate text-[13px] text-zinc-100 hover:underline">
                {c.title}
              </a>
            ) : (
              <span className="truncate text-[13px] text-zinc-100">{c.title}</span>
            )}
            {c.prNumber !== null && <span className="shrink-0 font-mono text-[11px] text-zinc-500">#{c.prNumber}</span>}
          </div>
          <div className="flex items-center gap-3 text-[11px] text-zinc-500">
            <span className="w-28 shrink-0 truncate">{c.author ?? 'unknown'}</span>
            <LeadTimeBar breakdown={changeBreakdown(c)} max={max} className="flex-1" />
          </div>
        </li>
      ))}
    </ul>
  );
}

function FailureControls({ d }: { d: DeploymentDetail }) {
  const canRespond = useCan('responder');
  const setFailed = useSetDeploymentFailed();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!canRespond) return null;
  if (d.failed) {
    return (
      <Button size="sm" variant="secondary" loading={setFailed.isPending} onClick={() => setFailed.mutate({ id: d.id, failed: false })}>
        Not a change failure
      </Button>
    );
  }
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)} disabled={d.status !== 'success'} title={d.status === 'success' ? undefined : 'Only successful deploys can be marked failed'}>
        Mark as change failure
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Mark as change failure"
        description="Counts this deploy in the change failure rate, for problems Opsvorn could not detect (no rollback, hotfix or alert)."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={setFailed.isPending}
              onClick={() => setFailed.mutate({ id: d.id, failed: true, reason }, { onSuccess: () => setOpen(false) })}
            >
              Mark failed
            </Button>
          </>
        }
      >
        <Field label="What went wrong?" hint="Optional; shown on the deploy and in the change event.">
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="Checkout latency regressed; fixed forward in 1.4.3" />
        </Field>
      </Modal>
    </>
  );
}

function DrawerBody({ d, onOpen }: { d: DeploymentDetail; onOpen: (id: string) => void }) {
  const compare = compareLink(d);
  const repoWeb = repositoryWebUrl(d.repoUrl);
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        <DeployStatusBadge status={d.status} />
        <FailureBadge d={d} />
        {d.rollback && (
          <Badge tone="amber" icon={<Undo2 />}>
            Rollback
          </Badge>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {compare && (
            <ButtonLink size="sm" variant="secondary" to={compare} icon={<GitCompareArrows />}>
              Compare in APM
            </ButtonLink>
          )}
          {d.url && (
            <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-sky-300 hover:underline">
              <ExternalLink className="size-3.5" />
              {sourceLabel(d.provider)}
            </a>
          )}
        </span>
      </div>

      {d.failed && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] p-3 text-xs">
          <div className="font-medium text-rose-200">{d.failureReason ? FAILURE_REASON_LABELS[d.failureReason] : 'Change failure'}</div>
          {d.failureDetail && <div className="mt-1 text-zinc-300">{d.failureDetail}</div>}
          {d.alert && (
            <Link to={`/alerts/${d.alert.id}`} className="mt-1 inline-flex items-center gap-1 text-rose-300 hover:underline">
              <BellRing className="size-3.5" />
              Alert #{d.alert.id}: {d.alert.summary} ({d.alert.status})
            </Link>
          )}
          <div className="mt-1 text-zinc-400">{d.recoveredAt ? `Recovered ${relativeTime(d.recoveredAt)}, ${fmtSpan(d.recoveryMs)} after the deploy` : 'Not recovered yet'}</div>
        </div>
      )}

      <DescriptionList
        items={[
          ['Service', d.service ? <ServiceChip service={d.service} to={servicePath(d.service)} /> : <span className="text-amber-300">Unmapped (map the repository in the Delivery overview)</span>],
          ['Environment', d.env],
          ['Version', <span className="font-mono text-xs">{d.version ?? '—'}</span>],
          ['Commit', <SourceLink repoUrl={d.repoUrl} sha={d.sha} label={d.sha ?? undefined} />],
          d.ref && ['Ref', <span className="font-mono text-xs">{d.ref}</span>],
          d.repo && ['Repository', repoWeb ? <a href={repoWeb} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline">{d.repo}</a> : d.repo],
          ['Author', d.author ?? '—'],
          ['Started', formatDateTime(d.startedAt)],
          ['Finished', d.finishedAt ? `${formatDateTime(d.finishedAt)} (${fmtSpan(d.durationMs)})` : '—'],
          [
            'Reported by',
            <span className="flex flex-wrap gap-1">
              {d.providers.map((p) => (
                <ProviderBadge key={p} provider={p} />
              ))}
            </span>,
          ],
          d.labels.length > 0 && [
            'Labels',
            <span className="flex flex-wrap gap-1">
              {d.labels.map((l) => (
                <Badge key={l}>{l}</Badge>
              ))}
            </span>,
          ],
          d.description && ['Description', d.description],
          d.previous && [
            'Previous deploy',
            <button type="button" className="inline-flex items-center gap-1.5 text-left text-sky-300 hover:underline" onClick={() => onOpen(d.previous!.id)}>
              <History className="size-3.5" />
              <span className="font-mono text-xs">{d.previous.version ?? d.previous.sha?.slice(0, 7) ?? 'unknown'}</span>
              <span className="text-xs text-zinc-500">
                {d.previous.status} · {relativeTime(d.previous.startedAt)}
              </span>
            </button>,
          ],
        ]}
      />

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-zinc-100">Lead time</h3>
          <span className="text-xs text-zinc-500">
            {d.prCount} pull request{d.prCount === 1 ? '' : 's'} · {d.commitCount} commit{d.commitCount === 1 ? '' : 's'}
          </span>
        </div>
        {d.leadTime && (
          <>
            <LeadTimeBar breakdown={d.leadTime} />
            <LeadStageLegend breakdown={d.leadTime} />
          </>
        )}
        <ChangesList d={d} />
      </section>

      <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800/70 pt-4">
        <FailureControls d={d} />
        {d.service && <MonitorThis expr={metricExpr('sum', 'dora.change_failures', { service: d.service, env: d.env }, '.as_count()')} label="Monitor change failures" />}
        {d.service && (
          <Link to={`/events?service=${encodeURIComponent(d.service)}`} className="text-xs text-zinc-500 hover:text-zinc-200">
            Events for {d.service}
          </Link>
        )}
      </div>
    </div>
  );
}

export function DeploymentDrawer({ id, onClose, onOpen }: { id: string | null; onClose: () => void; onOpen: (id: string) => void }) {
  const q = useDeployment(id);
  const d = q.data;
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="lg"
      title={d ? `${d.service ?? d.repo ?? 'Deployment'} ${d.version ?? d.sha?.slice(0, 7) ?? ''}`.trim() : 'Deployment'}
      description={d ? `${d.env} · ${relativeTime(d.startedAt)}` : undefined}
    >
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : d ? <DrawerBody d={d} onOpen={onOpen} /> : null}
    </Drawer>
  );
}

export function NoDeployments({ filtered, className }: { filtered: boolean; className?: string }) {
  return (
    <EmptyState
      className={clsx(className)}
      compact
      icon={<Milestone />}
      title={filtered ? 'No deployments match these filters' : 'No deployments yet'}
      description={
        filtered ? (
          'Try a longer time range or clear the filters.'
        ) : (
          <>
            Connect GitHub, GitLab, Argo CD or another tool under <Link to="/data-sources/devtools" className="text-accent-300 hover:underline">Data sources → Dev tools</Link>, or post
            deployments to <code className="font-mono text-zinc-300">/intake/v1/deployments</code>.
          </>
        )
      }
    />
  );
}
