import { BellRing, CheckCircle2, ExternalLink, GitPullRequestArrow, RefreshCw, Undo2, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { displayCpu, displayMemory, type ChangeStatus, type OptChange, type VerificationCheck, type VerificationStatus } from '@shared/optimization';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, SegmentedControl, Select, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { OPT_KEY, optApi, useChange, useChanges, useOptOverview } from './api';
import { ChangeStatusBadge, FileDiff, METHOD_LABELS, OptNav, ReplicaChange, ResourceChange, Savings, VERIFY_META, VerifyBadge, workloadHref } from './parts';

type StatusFilter = ChangeStatus | 'all';

export default function Changes() {
  useDocumentTitle('Changes · Optimization');
  const [params, setParams] = useSearchParams();
  const status = (params.get('status') as StatusFilter | null) ?? 'all';
  const verify = (params.get('verify') as VerificationStatus | null) ?? undefined;
  const key = params.get('key') ?? undefined;
  // Regression pages link with ?change=; the page itself uses ?id=.
  const openId = params.get('id') ?? params.get('change');
  const currency = useOptOverview().data?.currency ?? 'USD';
  const list = useChanges({ status: status === 'all' ? undefined : status, verify, key, limit: 200 });

  const set = (patch: Record<string, string | null | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (!v || v === 'all') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  const changes = list.data?.changes;
  return (
    <>
      <PageHeader
        icon={<CheckCircle2 />}
        title="Changes"
        description="Every applied, proposed and reverted change. Applied changes are compared before and after; a regression pages on-call and can be reverted from here."
      />
      <OptNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl<StatusFilter>
          size="sm"
          value={status}
          onChange={(v) => set({ status: v })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'applied', label: 'Applied' },
            { value: 'proposed', label: 'Proposed' },
            { value: 'reverted', label: 'Reverted' },
          ]}
        />
        {key && (
          <Badge tone="accent" title="Changes to one workload">
            <span className="font-mono">{key}</span>
            <button type="button" aria-label="Show all workloads" className="ml-1 cursor-pointer hover:text-zinc-50" onClick={() => set({ key: null })}>
              <X className="size-3" />
            </button>
          </Badge>
        )}
        <Select
          inputSize="sm"
          className="ml-auto w-44"
          value={verify ?? ''}
          onChange={(e) => set({ verify: e.target.value })}
          placeholder="Any verification"
          options={(Object.keys(VERIFY_META) as VerificationStatus[]).map((s) => ({ value: s, label: VERIFY_META[s].label }))}
        />
      </div>
      {changes ? (
        <Card>
          {changes.length ? (
            <Table>
              <THead>
                <TH>Workload</TH>
                <TH>Method</TH>
                <TH>Status</TH>
                <TH>Verification</TH>
                <TH>When</TH>
                <TH className="text-right">Saving / mo</TH>
              </THead>
              <tbody>
                {changes.map((c) => (
                  <TR key={c.id} onClick={() => set({ id: c.id, change: null })} selected={c.id === openId}>
                    <TD className="max-w-64">
                      <div className="truncate font-medium text-zinc-100">{c.name}</div>
                      <div className="truncate text-[11px] text-zinc-500">
                        {c.namespace} · {c.kind} · {c.cluster}
                      </div>
                    </TD>
                    <TD className="text-zinc-300">{c.revertOf ? 'Revert' : METHOD_LABELS[c.method]}</TD>
                    <TD>
                      <ChangeStatusBadge status={c.status} />
                    </TD>
                    <TD>
                      <div className="flex items-center gap-1.5">
                        <VerifyBadge status={c.verification.status} />
                        {c.alertId !== null && <BellRing className="size-3.5 text-rose-400" aria-label="Paged" />}
                      </div>
                    </TD>
                    <TD>
                      <RelativeTime value={c.appliedAt} />
                    </TD>
                    <TD className="text-right">
                      <Savings value={c.monthlySavings} currency={currency} />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState
              icon={<CheckCircle2 />}
              title="No changes"
              description={status !== 'all' || verify || key ? 'Nothing matches these filters.' : 'Apply a recommendation or open a pull request from a workload to record a change.'}
            />
          )}
        </Card>
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <LoadingState />
      )}
      <ChangeDrawer id={openId} currency={currency} onClose={() => set({ id: null, change: null })} onOpen={(id) => set({ id, change: null })} />
    </>
  );
}

function ChangeDrawer({ id, currency, onClose, onOpen }: { id: string | null; currency: string; onClose: () => void; onOpen: (id: string) => void }) {
  const change = useChange(id);
  const can = useCan('responder');
  const [reverting, setReverting] = useState(false);
  const c = change.data;
  const verifyNow = useAction(() => optApi.verify(id!), {
    invalidate: [[...OPT_KEY]],
    success: (r) => `Verification: ${VERIFY_META[r.verification.status].label.toLowerCase()}`,
  });
  const markApplied = useAction(() => optApi.markApplied(id!), { invalidate: [[...OPT_KEY]], success: 'Marked as applied; Opsvorn is watching it' });
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="lg"
      title={c ? `${c.namespace}/${c.name}` : 'Change'}
      description={c ? `${c.revertOf ? 'Revert' : METHOD_LABELS[c.method]} · ${c.cluster} · ${formatDateTime(c.appliedAt)}` : undefined}
      footer={
        c &&
        can && (
          <div className="flex w-full flex-wrap justify-end gap-2">
            {c.status === 'proposed' && (
              <Button variant="primary" icon={<CheckCircle2 />} loading={markApplied.isPending} onClick={() => markApplied.mutate()}>
                Mark applied
              </Button>
            )}
            {c.status === 'applied' && c.verification.status === 'watching' && (
              <Button icon={<RefreshCw />} loading={verifyNow.isPending} onClick={() => verifyNow.mutate()}>
                Check now
              </Button>
            )}
            {c.status === 'applied' && !c.revertOf && (
              <Button variant={c.verification.status === 'regressed' ? 'danger' : 'secondary'} icon={<Undo2 />} onClick={() => setReverting(true)}>
                Revert
              </Button>
            )}
          </div>
        )
      }
    >
      {c ? (
        <ChangeBody c={c} currency={currency} onOpen={onOpen} />
      ) : change.error ? (
        <ErrorState error={change.error} onRetry={() => void change.refetch()} />
      ) : (
        <LoadingState />
      )}
      {c && <RevertModal c={c} open={reverting} onClose={() => setReverting(false)} onDone={(r) => onOpen(r.id)} />}
    </Drawer>
  );
}

function ChangeBody({ c, currency, onOpen }: { c: OptChange; currency: string; onOpen: (id: string) => void }) {
  const v = c.verification;
  const pr = c.pullRequest;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <ChangeStatusBadge status={c.status} />
        <VerifyBadge status={v.status} />
        <Savings value={c.monthlySavings} currency={currency} className="text-xs" />
        {c.recommendationId && (
          <Link to={workloadHref(c.recommendationId)} className="ml-auto text-xs text-accent-300 hover:underline">
            Open workload
          </Link>
        )}
      </div>

      {v.verdict && (
        <div
          className={
            v.status === 'regressed'
              ? 'rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs leading-relaxed text-rose-200'
              : v.status === 'ok'
                ? 'rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-3 py-2 text-xs leading-relaxed text-emerald-200'
                : 'rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs leading-relaxed text-zinc-300'
          }
        >
          {v.verdict}
          {c.alertId !== null && (
            <Link to={`/alerts/${c.alertId}`} className="mt-1 flex items-center gap-1 font-medium text-rose-300 hover:underline">
              <BellRing className="size-3.5" /> Alert #{c.alertId}
            </Link>
          )}
        </div>
      )}

      {c.status === 'applied' && v.status === 'watching' && !v.verdict && !v.checks.length && (
        <div className="rounded-lg border border-sky-500/25 bg-sky-500/5 px-3 py-2 text-xs leading-relaxed text-sky-200">
          Every 5 minutes until {formatDateTime(v.until)}, Opsvorn compares the time since the change with the same length of time before it: OOM kills, CPU
          throttling and restarts, plus latency and errors when the workload serves traffic. A regression pages on-call straight away.
        </div>
      )}

      <DescriptionList
        items={[
          ['Applied', <span key="a">{formatDateTime(c.appliedAt)}</span>],
          c.status === 'applied' && ['Watched until', <span key="u">{formatDateTime(v.until)} ({pluralize(v.windowHours, 'hour')})</span>],
          v.checkedAt && ['Last checked', <RelativeTime key="c" value={v.checkedAt} />],
          c.replicas && ['Replicas', <ReplicaChange key="r" before={c.replicas.before} after={c.replicas.after} />],
          c.note && ['Note', c.note],
          c.revertOf && [
            'Reverts',
            <button key="ro" type="button" className="cursor-pointer text-accent-300 hover:underline" onClick={() => onOpen(c.revertOf!)}>
              the earlier change
            </button>,
          ],
          c.revertedBy && [
            'Reverted by',
            <button key="rb" type="button" className="cursor-pointer text-accent-300 hover:underline" onClick={() => onOpen(c.revertedBy!)}>
              a later change
            </button>,
          ],
        ]}
      />

      {v.checks.length > 0 && (
        <SectionCard title="Before and after" description="Same length of time before the change and after it" bodyClassName="p-0">
          <Table>
            <THead>
              <TH>Check</TH>
              <TH className="text-right">Before</TH>
              <TH className="text-right">After</TH>
              <TH>Result</TH>
            </THead>
            <tbody>
              {v.checks.map((k) => (
                <TR key={k.key}>
                  <TD>
                    <div className="text-zinc-200">{k.label}</div>
                    {k.note && <div className="text-[11px] leading-relaxed text-zinc-500">{k.note}</div>}
                  </TD>
                  <TD className="tabular text-right text-zinc-400">{checkValue(k, k.before)}</TD>
                  <TD className="tabular text-right text-zinc-200">{checkValue(k, k.after)}</TD>
                  <TD>{k.regressed ? <Badge tone="rose">Regressed</Badge> : k.after === null ? <span className="text-zinc-600">—</span> : <Badge tone="emerald">OK</Badge>}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </SectionCard>
      )}

      {c.containers.length > 0 && (
        <SectionCard title="Containers" bodyClassName="p-0">
          <Table>
            <THead>
              <TH>Container</TH>
              <TH>CPU request</TH>
              <TH>CPU limit</TH>
              <TH>Memory request</TH>
              <TH>Memory limit</TH>
            </THead>
            <tbody>
              {c.containers.map((x) => (
                <TR key={x.name}>
                  <TD className="font-medium text-zinc-200">{x.name}</TD>
                  <TD>
                    <ResourceChange kind="cpu" before={x.before.requests.cpu} after={x.after.requests.cpu} />
                  </TD>
                  <TD>
                    <ResourceChange kind="cpu" before={x.before.limits.cpu} after={x.after.limits.cpu} />
                  </TD>
                  <TD>
                    <ResourceChange kind="memory" before={x.before.requests.memory} after={x.after.requests.memory} />
                  </TD>
                  <TD>
                    <ResourceChange kind="memory" before={x.before.limits.memory} after={x.after.limits.memory} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </SectionCard>
      )}

      {pr && (
        <SectionCard
          title={pr.url ? `Pull request #${pr.number}` : 'Draft pull request'}
          icon={<GitPullRequestArrow />}
          actions={
            pr.url && (
              <a href={pr.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-xs text-accent-300 hover:underline">
                Open on GitHub <ExternalLink className="size-3" />
              </a>
            )
          }
        >
          <div className="space-y-3">
            <div className="font-medium text-zinc-100">{pr.title}</div>
            <div className="font-mono text-[11px] text-zinc-500">
              {pr.branch} → {pr.base}
            </div>
            {pr.warnings.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4 text-xs text-amber-200/90">
                {pr.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            {pr.files.map((f) => (
              <FileDiff key={f.path} path={f.path} before={f.before} after={f.after} />
            ))}
            <CodeBlock code={pr.body} label="Description" wrap className="max-h-56 overflow-y-auto" />
          </div>
        </SectionCard>
      )}

      {c.artifact && !pr && <CodeBlock code={c.artifact} label="How it was applied" className="max-h-72 overflow-y-auto" />}
    </div>
  );
}

function checkValue(k: VerificationCheck, v: number | null): string {
  if (v === null) return '—';
  switch (k.unit) {
    case 'percent':
      return `${v.toFixed(v < 10 ? 2 : 1)}%`;
    case 'ms':
      return `${v.toFixed(v < 100 ? 1 : 0)} ms`;
    case 'cores':
      return displayCpu(v);
    case 'bytes':
      return displayMemory(v);
    default:
      return String(Math.round(v));
  }
}

function RevertModal({ c, open, onClose, onDone }: { c: OptChange; open: boolean; onClose: () => void; onDone: (r: OptChange) => void }) {
  const [note, setNote] = useState('');
  const revert = useAction(() => optApi.revert(c.id, note.trim() || undefined), {
    invalidate: [[...OPT_KEY]],
    success: 'Revert recorded; the recommendation is open again',
    onSuccess: (r) => {
      setNote('');
      onClose();
      onDone(r);
    },
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<Undo2 />}
      title="Revert this change"
      description="Records a change back to the previous requests and limits, resolves any regression alert and reopens the recommendation. Roll the previous values out with the commands Opsvorn shows next."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<Undo2 />} loading={revert.isPending} onClick={() => revert.mutate()}>
            Revert
          </Button>
        </>
      }
    >
      <Field label="Note" hint="Optional; why it was reverted.">
        <Textarea rows={3} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} placeholder="p95 latency up 40% after the change" />
      </Field>
    </Modal>
  );
}
