// One crash issue: status workflow (resolve in a version, ignore, reopen), its trend and spread
// across versions, OS versions and devices, and a selected crash with its symbolicated stack,
// threads, breadcrumbs, binary images and missing symbols.
import type { Breadcrumb, MobileApp, MobileAppsResponse, MobileCrash, MobileFrame, MobileIssue, MobileIssueDetail, MobileThread } from '@shared/mobile';
import { SYMBOL_KIND_LABELS } from '@shared/mobile';
import { clsx } from 'clsx';
import {
  ArrowLeft,
  Binary,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  EyeOff,
  FileWarning,
  Footprints,
  Globe,
  Hourglass,
  Layers,
  ListTree,
  MousePointerClick,
  RefreshCw,
  RotateCcw,
  Route,
  ScrollText,
  Smartphone,
  Sparkles,
  UsersRound,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, QueryState, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, formatDateTime, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { mobileApi, useMobileCrash, useMobileIssue } from './api';
import { AppRoute, CountList, CrashKindBadge, IssueStatusBadge, MobileHeader, SymbolicationBadge, useMobileHref, useMobileQuery, useParam } from './common';

export default function MobileIssuePage() {
  return <AppRoute>{(app, data) => <IssueDetail app={app} data={data} />}</AppRoute>;
}

function IssueDetail({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  const { issueId } = useParams();
  const { range, query } = useMobileQuery('7d');
  const detail = useMobileIssue(app.id, issueId, query);
  const href = useMobileHref();
  useDocumentTitle(detail.data ? `${detail.data.issue.errorType} · ${app.name}` : `Crash · ${app.name}`);
  return (
    <div>
      <MobileHeader tab="crashes" app={app} apps={apps.apps} range={range} versions={detail.data?.versions.map((v) => v.key)} />
      <Link to={href(`/mobile/${encodeURIComponent(app.id)}/crashes`)} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300">
        <ArrowLeft className="size-3.5" /> All crash issues
      </Link>
      <QueryState query={detail}>{(data) => <IssueBody app={app} data={data} from={range.from} to={range.to} onZoom={range.setAbsolute} />}</QueryState>
    </div>
  );
}

function IssueBody({ app, data, from, to, onZoom }: { app: MobileApp; data: MobileIssueDetail; from: number; to: number; onZoom: (from: number, to: number) => void }) {
  const { issue } = data;
  const [crashParam, setCrashParam] = useParam('crash');
  const [, setVersion] = useParam('version');
  const selectedId = crashParam || data.latest?.id || null;
  return (
    <div className="flex flex-col gap-4">
      <IssueHeader app={app} issue={issue} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Occurrences" description={`${formatNumber(data.trend.reduce((s, p) => s + p.count, 0))} in this range`}>
            <TimeseriesChart
              type="bars"
              height={140}
              from={from}
              to={to}
              onZoom={onZoom}
              legend="none"
              series={[{ key: 'count', label: 'Crashes', color: issue.status === 'open' ? '#fb7185' : '#71717a', points: data.trend.map((p) => [p.t, p.count]) }]}
              markers={issue.regressedAt ? [{ at: Date.parse(issue.regressedAt), label: `Regressed${issue.regressedVersion ? ` in ${issue.regressedVersion}` : ''}`, color: '#fb7185' }] : undefined}
            />
          </SectionCard>
          {selectedId ? (
            <CrashPanel app={app} crashId={selectedId} initial={data.latest?.id === selectedId ? data.latest : null} />
          ) : (
            <Card>
              <EmptyState compact icon={<Smartphone />} title="No crash in this range" description="Widen the time range to see the most recent occurrence." />
            </Card>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Versions">
            <CountList items={data.versions} empty="No versions" onPick={(v) => setVersion(v)} />
          </SectionCard>
          <SectionCard title="OS versions">
            <CountList items={data.os} empty="Unknown" />
          </SectionCard>
          <SectionCard title="Devices">
            <CountList items={data.devices} empty="Unknown" />
          </SectionCard>
          <SectionCard title="Recent crashes" bodyClassName="p-0">
            {data.crashes.length === 0 ? (
              <p className="px-4 py-3 text-xs text-zinc-500">None in this range.</p>
            ) : (
              <ul className="max-h-[28rem] divide-y divide-zinc-800/60 overflow-y-auto">
                {data.crashes.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => setCrashParam(c.id)}
                      aria-current={c.id === selectedId ? 'true' : undefined}
                      className={clsx(
                        'flex w-full cursor-pointer flex-col gap-0.5 px-4 py-2 text-left text-xs transition-colors',
                        c.id === selectedId ? 'bg-accent-500/[0.08]' : 'hover:bg-zinc-800/30',
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <span className="text-zinc-300" title={formatDateTime(c.ts)}>
                          {relativeTime(c.ts)}
                        </span>
                        <span className="ml-auto font-mono text-zinc-500">{c.version ?? '—'}</span>
                      </span>
                      <span className="truncate text-zinc-500">
                        {[c.deviceModel, c.os && `${c.os} ${c.osVersion ?? ''}`.trim(), c.userId && `user ${c.userId}`].filter(Boolean).join(' · ') || 'Unknown device'}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- header

function IssueHeader({ app, issue }: { app: MobileApp; issue: MobileIssue }) {
  const canWrite = useCan('responder');
  const [resolving, setResolving] = useState(false);
  const set = useAction(
    ({ status, version }: { status: MobileIssue['status']; version?: string | null }) => mobileApi.setIssueStatus(app.id, issue.id, status, version),
    { invalidate: [['mobile']], success: 'Issue updated', onSuccess: () => setResolving(false) },
  );
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <CrashKindBadge kind={issue.kind} />
            <IssueStatusBadge status={issue.status} />
            {issue.isNew && <Badge tone="sky">New</Badge>}
            {issue.regressedAt && (
              <Badge tone="rose" title={formatDateTime(issue.regressedAt)}>
                Regressed{issue.regressedVersion ? ` in ${issue.regressedVersion}` : ''}
              </Badge>
            )}
            <SymbolicationBadge state={issue.symbolication} />
          </div>
          <h2 className="mt-2 font-mono text-lg font-semibold break-all text-zinc-50">{issue.errorType}</h2>
          {issue.message && <p className="mt-1 text-[13px] break-words text-zinc-300">{issue.message}</p>}
          {issue.culprit && <p className="mt-1 font-mono text-xs break-all text-zinc-500">at {issue.culprit}</p>}
        </div>
        {canWrite && (
          <div className="flex shrink-0 items-center gap-2">
            {issue.status === 'open' ? (
              <>
                <Button size="sm" icon={<EyeOff />} onClick={() => set.mutate({ status: 'ignored' })} loading={set.isPending && !resolving}>
                  Ignore
                </Button>
                <Button size="sm" variant="primary" icon={<CheckCircle2 />} onClick={() => setResolving(true)}>
                  Resolve
                </Button>
              </>
            ) : (
              <Button size="sm" icon={<RotateCcw />} onClick={() => set.mutate({ status: 'open' })} loading={set.isPending}>
                Reopen
              </Button>
            )}
          </div>
        )}
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-zinc-800/70 pt-3 text-xs sm:grid-cols-3 lg:grid-cols-6">
        <Meta label="Events">{formatCompact(issue.count)}</Meta>
        <Meta label="Users" icon={<UsersRound />}>
          {formatCompact(issue.users)}
        </Meta>
        <Meta label="Sessions">{formatCompact(issue.sessions)}</Meta>
        <Meta label="First seen">
          <span title={formatDateTime(issue.firstSeenAt)}>{relativeTime(issue.firstSeenAt)}</span>
          {issue.firstVersion && <span className="ml-1 font-mono text-zinc-500">in {issue.firstVersion}</span>}
        </Meta>
        <Meta label="Last seen">
          <span title={formatDateTime(issue.lastSeenAt)}>{relativeTime(issue.lastSeenAt)}</span>
          {issue.lastVersion && <span className="ml-1 font-mono text-zinc-500">in {issue.lastVersion}</span>}
        </Meta>
        <Meta label={issue.status === 'resolved' ? 'Resolved' : 'Fingerprint'}>
          {issue.status === 'resolved' && issue.resolvedAt ? (
            <span title={formatDateTime(issue.resolvedAt)}>
              {relativeTime(issue.resolvedAt)}
              {issue.resolvedInVersion && <span className="ml-1 font-mono text-zinc-500">in {issue.resolvedInVersion}</span>}
            </span>
          ) : (
            <span className="font-mono text-zinc-500" title={issue.fingerprint}>
              {issue.fingerprint.slice(0, 12)}
            </span>
          )}
        </Meta>
      </dl>
      {resolving && (
        <ResolveModal
          issue={issue}
          defaultVersion={app.latestVersion ?? issue.lastVersion ?? ''}
          pending={set.isPending}
          onClose={() => setResolving(false)}
          onResolve={(version) => set.mutate({ status: 'resolved', version })}
        />
      )}
    </Card>
  );
}

function Meta({ label, icon, children }: { label: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1 text-[11px] text-zinc-500 [&_svg]:size-3">
        {icon}
        {label}
      </dt>
      <dd className="tabular mt-0.5 truncate text-[13px] text-zinc-200">{children}</dd>
    </div>
  );
}

function ResolveModal({
  issue,
  defaultVersion,
  pending,
  onClose,
  onResolve,
}: {
  issue: MobileIssue;
  defaultVersion: string;
  pending: boolean;
  onClose: () => void;
  onResolve: (version: string | null) => void;
}) {
  const [version, setVersion] = useState(defaultVersion);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onResolve(version.trim() || null);
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      icon={<CheckCircle2 />}
      title="Resolve issue"
      description={issue.errorType}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="mobile-resolve" loading={pending}>
            Resolve
          </Button>
        </>
      }
    >
      <form id="mobile-resolve" onSubmit={submit}>
        <Field
          label="Fixed in version"
          hint="Crashes from older versions still in use do not reopen the issue; a crash in this version or a later one reopens it as a regression. Leave empty to reopen on any new crash."
        >
          <Input value={version} onChange={(e) => setVersion(e.target.value)} mono placeholder="4.13.0" autoFocus />
        </Field>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------- crash

type CrashTab = 'stack' | 'threads' | 'breadcrumbs' | 'images' | 'raw' | 'context';

function CrashPanel({ app, crashId, initial }: { app: MobileApp; crashId: string; initial: MobileCrash | null }) {
  const crash = useMobileCrash(app.id, initial ? null : crashId);
  const data = initial ?? crash.data;
  if (!data) {
    if (crash.error) return <ErrorState error={crash.error} onRetry={() => crash.refetch()} />;
    return (
      <Card>
        <LoadingState />
      </Card>
    );
  }
  return <CrashView key={data.id} app={app} crash={data} />;
}

function CrashView({ app, crash: initial }: { app: MobileApp; crash: MobileCrash }) {
  const [crash, setCrash] = useState(initial);
  const [tab, setTab] = useState<CrashTab>('stack');
  const canWrite = useCan('responder');
  const resymbolicate = useAction(() => mobileApi.symbolicate(app.id, crash.id), {
    invalidate: [['mobile', 'issue'], ['mobile', 'issues'], ['mobile', 'crash']],
    onSuccess: (res) => {
      setCrash(res.crash);
      if (res.regrouped) toast.success('Symbolicated; the crash moved to another issue');
      else if (res.updated) toast.success('Crash symbolicated with the latest symbols');
      else toast.success('Nothing new: no further symbols match this crash');
    },
  });
  const sessionUrl = `/rum/sessions/${encodeURIComponent(crash.sessionId)}?app=${encodeURIComponent(app.id)}`;
  const tabs: Array<{ value: CrashTab; label: string; count?: number | null; icon: ReactNode }> = [
    { value: 'stack', label: 'Stack trace', icon: <Layers /> },
    { value: 'threads', label: 'Threads', count: crash.threads.length || null, icon: <ListTree /> },
    { value: 'breadcrumbs', label: 'Breadcrumbs', count: crash.breadcrumbs.length || null, icon: <Footprints /> },
    { value: 'images', label: 'Binary images', count: crash.binaryImages.length || null, icon: <Binary /> },
    { value: 'raw', label: 'Raw', icon: <ScrollText /> },
    { value: 'context', label: 'Context', icon: <Smartphone /> },
  ];
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-800/70 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="font-semibold text-zinc-100">Crash</span>
            <span className="text-zinc-400" title={crash.ts}>
              {formatDateTime(crash.ts)}
            </span>
            <SymbolicationBadge state={crash.symbolication} />
            {!crash.fatal && <Badge tone="slate">Non-fatal</Badge>}
          </div>
          <p className="mt-0.5 truncate text-xs text-zinc-500">
            {[
              crash.version && `v${crash.version}${crash.buildVersion ? ` (${crash.buildVersion})` : ''}`,
              crash.deviceModel,
              crash.os && `${crash.os} ${crash.osVersion ?? ''}`.trim(),
              crash.viewName && `on ${crash.viewName}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ButtonLink size="sm" variant="ghost" to={sessionUrl} icon={<Route />}>
            Session
          </ButtonLink>
          {canWrite && crash.symbolication !== 'not_needed' && (
            <Button size="sm" icon={<RefreshCw />} loading={resymbolicate.isPending} onClick={() => resymbolicate.mutate()} title="Symbolicate again with the symbols uploaded so far">
              Re-symbolicate
            </Button>
          )}
        </div>
      </div>
      {crash.missingSymbols.length > 0 && <MissingSymbols crash={crash} />}
      <div className="px-4 pt-2">
        <Tabs tabs={tabs} value={tab} onChange={setTab} />
      </div>
      <div className="p-4">
        {tab === 'stack' && <StackView frames={crash.frames} />}
        {tab === 'threads' && <ThreadsView threads={crash.threads} />}
        {tab === 'breadcrumbs' && <BreadcrumbsView crash={crash} />}
        {tab === 'images' && <ImagesView crash={crash} />}
        {tab === 'raw' && (
          <div className="flex flex-col gap-3">
            <CodeBlock label="Stack trace (symbolicated)" code={crash.stack || '(empty)'} />
            {crash.rawStack !== crash.stack && <CodeBlock label="As reported by the SDK" code={crash.rawStack || '(empty)'} />}
          </div>
        )}
        {tab === 'context' && <ContextView crash={crash} />}
      </div>
    </Card>
  );
}

function MissingSymbols({ crash }: { crash: MobileCrash }) {
  return (
    <div className="border-b border-amber-500/20 bg-amber-500/[0.05] px-4 py-3">
      <div className="flex items-start gap-2.5">
        <FileWarning className="mt-0.5 size-4 shrink-0 text-amber-300" />
        <div className="min-w-0 flex-1 text-[13px]">
          <p className="font-medium text-amber-100">
            {crash.missingSymbols.length === 1 ? 'Symbols are missing for one image' : `Symbols are missing for ${crash.missingSymbols.length} images`}
          </p>
          <ul className="mt-1.5 flex flex-col gap-1 text-xs text-zinc-400">
            {crash.missingSymbols.map((m, i) => (
              <li key={i} className="flex flex-wrap items-center gap-x-2">
                <Badge tone="amber">{SYMBOL_KIND_LABELS[m.kind]}</Badge>
                <span className="font-mono text-zinc-200">{m.name ?? 'unknown'}</span>
                {m.debugId && <span className="font-mono text-zinc-500">{m.debugId}</span>}
                {m.arch && <span className="text-zinc-500">{m.arch}</span>}
                {(m.version || m.build) && (
                  <span className="text-zinc-500">
                    {m.version}
                    {m.build ? ` (${m.build})` : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-zinc-500">
            Upload them with <code className="font-mono text-zinc-300">datadog-ci</code>, the Gradle plugin or the{' '}
            <Link to="/mobile/symbols" className="text-accent-300 hover:underline">
              symbol files page
            </Link>
            ; this crash is re-symbolicated automatically.
          </p>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- frames

type FrameGroup = { app: true; frame: MobileFrame; index: number } | { app: false; frames: Array<{ frame: MobileFrame; index: number }> };

function groupFrames(frames: MobileFrame[]): FrameGroup[] {
  const out: FrameGroup[] = [];
  frames.forEach((frame, index) => {
    if (frame.inApp) out.push({ app: true, frame, index });
    else {
      const last = out[out.length - 1];
      if (last && !last.app) last.frames.push({ frame, index });
      else out.push({ app: false, frames: [{ frame, index }] });
    }
  });
  return out;
}

function StackView({ frames }: { frames: MobileFrame[] }) {
  const [full, setFull] = useState(false);
  const groups = useMemo(() => groupFrames(frames), [frames]);
  const firstApp = frames.findIndex((f) => f.inApp);
  const hasApp = firstApp >= 0;
  if (frames.length === 0) return <p className="text-xs text-zinc-500">The SDK did not report a stack trace for this crash.</p>;
  const rows: FrameGroup[] = full || !hasApp ? frames.map((frame, index) => ({ app: true, frame, index })) : groups;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>
          {frames.length} {frames.length === 1 ? 'frame' : 'frames'}
          {hasApp ? `, ${frames.filter((f) => f.inApp).length} in your app` : ''}
        </span>
        {hasApp && (
          <button type="button" onClick={() => setFull((v) => !v)} className="cursor-pointer text-accent-300 hover:underline">
            {full ? 'Collapse library frames' : 'Show all frames'}
          </button>
        )}
      </div>
      <ol className="overflow-hidden rounded-lg border border-zinc-800">
        {rows.map((g, gi) =>
          g.app ? (
            <FrameRow key={g.index} frame={g.frame} index={g.index} open={g.index === firstApp} />
          ) : (
            <CollapsedFrames key={`c${gi}`} frames={g.frames} />
          ),
        )}
      </ol>
    </div>
  );
}

function CollapsedFrames({ frames }: { frames: Array<{ frame: MobileFrame; index: number }> }) {
  const [open, setOpen] = useState(false);
  if (open)
    return (
      <>
        {frames.map(({ frame, index }) => (
          <FrameRow key={index} frame={frame} index={index} open={false} />
        ))}
      </>
    );
  return (
    <li className="border-b border-zinc-800/70 last:border-b-0">
      <button type="button" onClick={() => setOpen(true)} className="flex w-full cursor-pointer items-center gap-2 bg-zinc-950/40 px-3 py-1.5 text-left text-[11px] text-zinc-500 hover:text-zinc-300">
        <ChevronRight className="size-3" />
        {frames.length} library {frames.length === 1 ? 'frame' : 'frames'}
        <span className="truncate font-mono text-zinc-600">{[...new Set(frames.map((f) => f.frame.module).filter(Boolean))].slice(0, 3).join(', ')}</span>
      </button>
    </li>
  );
}

function frameLocation(f: MobileFrame): string | null {
  if (!f.file) return null;
  return `${f.file}${f.line !== null ? `:${f.line}` : ''}${f.line !== null && f.column !== null ? `:${f.column}` : ''}`;
}

function FrameRow({ frame: f, index, open: initiallyOpen }: { frame: MobileFrame; index: number; open: boolean }) {
  const [open, setOpen] = useState(initiallyOpen && Boolean(f.context));
  const location = frameLocation(f);
  const unresolved = !f.function && f.address;
  return (
    <li className={clsx('border-b border-zinc-800/70 last:border-b-0', f.inApp ? 'bg-zinc-900/40' : 'bg-zinc-950/40')}>
      <button
        type="button"
        onClick={() => f.context && setOpen((v) => !v)}
        className={clsx('flex w-full items-start gap-3 px-3 py-1.5 text-left font-mono text-xs', f.context ? 'cursor-pointer' : 'cursor-default', f.inApp && 'border-l-2 border-accent-500/60 pl-2.5')}
      >
        <span className="tabular w-6 shrink-0 text-right text-zinc-600">{index}</span>
        <span className="min-w-0 flex-1">
          <span className={clsx('break-all', f.inApp ? 'text-zinc-100' : 'text-zinc-400')}>
            {f.function ?? (unresolved ? <span className="text-amber-300/90">{f.address}</span> : <span className="text-zinc-500">&lt;unknown&gt;</span>)}
          </span>
          {f.inlined && <span className="ml-2 rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">inlined</span>}
          {f.symbolicated && <Sparkles className="ml-1.5 inline size-3 text-accent-300" aria-label="Symbolicated by Opsvorn" />}
          {(location || f.module) && (
            <span className="block truncate text-[11px] text-zinc-500">
              {location}
              {location && f.module ? ' · ' : ''}
              {f.module}
              {!f.function && f.offset !== null && f.offset !== undefined ? ` + ${f.offset}` : ''}
            </span>
          )}
        </span>
        {f.context && <ChevronRight className={clsx('mt-0.5 size-3.5 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />}
      </button>
      {open && f.context && <SourceContext context={f.context} />}
    </li>
  );
}

function SourceContext({ context }: { context: NonNullable<MobileFrame['context']> }) {
  const lines = [...context.pre, context.line, ...context.post];
  const at = context.pre.length;
  return (
    <pre className="overflow-x-auto border-t border-zinc-800/70 bg-zinc-950 py-1.5 font-mono text-[11px] leading-5">
      {lines.map((text, i) => (
        <div key={i} className={clsx('flex px-3', i === at ? 'bg-rose-500/10 text-zinc-100' : 'text-zinc-500')}>
          <span className="tabular mr-4 w-10 shrink-0 text-right text-zinc-600 select-none">{context.startLine + i}</span>
          <span className="whitespace-pre">{text}</span>
        </div>
      ))}
    </pre>
  );
}

function ThreadsView({ threads }: { threads: MobileThread[] }) {
  const sorted = useMemo(() => [...threads].sort((a, b) => Number(b.crashed) - Number(a.crashed)), [threads]);
  if (!threads.length) return <p className="text-xs text-zinc-500">The SDK only reported the crashed thread (see the stack trace).</p>;
  return (
    <div className="flex flex-col gap-2">
      {sorted.map((t, i) => (
        <details key={`${t.name}-${i}`} open={t.crashed} className="group rounded-lg border border-zinc-800">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs">
            <ChevronRight className="size-3.5 text-zinc-500 transition-transform group-open:rotate-90" />
            <span className={clsx('font-mono', t.crashed ? 'font-semibold text-rose-200' : 'text-zinc-300')}>{t.name}</span>
            {t.crashed && <Badge tone="rose">Crashed</Badge>}
            {t.state && <span className="text-zinc-500">{t.state}</span>}
            <span className="ml-auto text-zinc-600">{pluralize(t.frames.length, 'frame')}</span>
          </summary>
          <ol className="border-t border-zinc-800">
            {t.frames.map((f, j) => (
              <FrameRow key={j} frame={f} index={j} open={false} />
            ))}
          </ol>
        </details>
      ))}
    </div>
  );
}

const BREADCRUMB_META: Record<Breadcrumb['type'], { icon: ReactNode; tone: string }> = {
  view: { icon: <Route />, tone: 'text-sky-300' },
  action: { icon: <MousePointerClick />, tone: 'text-violet-300' },
  resource: { icon: <Globe />, tone: 'text-zinc-300' },
  error: { icon: <CircleAlert />, tone: 'text-rose-300' },
  long_task: { icon: <Hourglass />, tone: 'text-amber-300' },
  log: { icon: <ScrollText />, tone: 'text-zinc-400' },
};

function BreadcrumbsView({ crash }: { crash: MobileCrash }) {
  const end = Date.parse(crash.ts);
  if (!crash.breadcrumbs.length) return <p className="text-xs text-zinc-500">No views, actions or requests were recorded in this session before the crash.</p>;
  return (
    <ol className="relative flex flex-col">
      {crash.breadcrumbs.map((b, i) => {
        const meta = BREADCRUMB_META[b.type];
        const before = (end - Date.parse(b.ts)) / 1000;
        return (
          <li key={i} className="flex items-start gap-3 py-1.5 text-xs">
            <span className="tabular w-16 shrink-0 text-right text-zinc-500" title={formatDateTime(b.ts)}>
              {before > 0 ? `−${before < 10 ? before.toFixed(1) : Math.round(before)}s` : '0s'}
            </span>
            <span className={clsx('mt-0.5 shrink-0 [&_svg]:size-3.5', meta.tone)}>{meta.icon}</span>
            <span className="min-w-0 flex-1">
              <span className={clsx('break-words', b.type === 'error' ? 'text-rose-200' : 'text-zinc-200')}>{b.title}</span>
              {b.detail && <span className="block truncate text-zinc-500">{b.detail}</span>}
            </span>
          </li>
        );
      })}
      <li className="flex items-center gap-3 py-1.5 text-xs">
        <span className="tabular w-16 shrink-0 text-right font-medium text-rose-300">crash</span>
        <span className="shrink-0 text-rose-300 [&_svg]:size-3.5">
          <CircleAlert />
        </span>
        <span className="font-mono text-rose-200">{crash.errorType}</span>
      </li>
    </ol>
  );
}

function ImagesView({ crash }: { crash: MobileCrash }) {
  const [all, setAll] = useState(false);
  const images = all ? crash.binaryImages : crash.binaryImages.filter((b) => !b.isSystem);
  if (!crash.binaryImages.length) return <p className="text-xs text-zinc-500">No binary images were reported (only native iOS and NDK crashes have them).</p>;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>
          {pluralize(crash.binaryImages.length, 'image')}, {crash.binaryImages.filter((b) => !b.isSystem).length} from your app
        </span>
        <button type="button" onClick={() => setAll((v) => !v)} className="cursor-pointer text-accent-300 hover:underline">
          {all ? 'Only app images' : 'Show system images'}
        </button>
      </div>
      <div className="overflow-hidden rounded-lg border border-zinc-800">
        <Table>
          <THead>
            <TH>Image</TH>
            <TH>UUID / build id</TH>
            <TH>Arch</TH>
            <TH>Load address</TH>
            <TH>Symbols</TH>
          </THead>
          <tbody>
            {images.map((b, i) => (
              <TR key={`${b.name}-${i}`}>
                <TD className="font-mono text-xs text-zinc-200">{b.name}</TD>
                <TD className="font-mono text-[11px] text-zinc-400">{b.uuid ?? '—'}</TD>
                <TD className="text-xs text-zinc-400">{b.arch ?? '—'}</TD>
                <TD className="font-mono text-[11px] text-zinc-500">{b.loadAddress ?? '—'}</TD>
                <TD>{b.isSystem ? <span className="text-xs text-zinc-600">system</span> : b.symbolicated ? <Badge tone="emerald">Found</Badge> : <Badge tone="amber">Missing</Badge>}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

function ContextView({ crash }: { crash: MobileCrash }) {
  const extra = (o: Record<string, unknown>) =>
    Object.entries(o)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]): [string, ReactNode] => [k, <span className="font-mono text-xs break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>]);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <DescriptionList
        items={[
          ['Version', crash.version ? `${crash.version}${crash.buildVersion ? ` (${crash.buildVersion})` : ''}` : '—'],
          ['Environment', crash.env ?? '—'],
          ['Service', crash.service ?? '—'],
          ['Platform', crash.platform],
          ['Device', [crash.deviceBrand, crash.deviceModel].filter(Boolean).join(' ') || '—'],
          ['Device type', crash.deviceType ?? '—'],
          ['OS', crash.os ? `${crash.os} ${crash.osVersion ?? ''}`.trim() : '—'],
          ['Architecture', crash.arch ?? '—'],
          ['Country', crash.country ?? '—'],
          ['User', crash.userId ?? '—'],
          ['Session', <span className="font-mono text-xs break-all">{crash.sessionId}</span>],
          ['View', crash.viewName ?? '—'],
          crash.buildId ? ['Build id', <span className="font-mono text-xs break-all">{crash.buildId}</span>] : null,
          crash.eventId ? ['Event id', <span className="font-mono text-xs break-all">{crash.eventId}</span>] : null,
        ]}
      />
      <div className="flex flex-col gap-4">
        {Object.keys(crash.state).length > 0 && (
          <div>
            <h4 className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">App state</h4>
            <DescriptionList items={extra(crash.state)} />
          </div>
        )}
        {Object.keys(crash.meta).length > 0 && (
          <div>
            <h4 className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Error attributes</h4>
            <DescriptionList items={extra(crash.meta)} />
          </div>
        )}
      </div>
    </div>
  );
}
