// One issue: header with triage actions, event volume, the event browser and its tabs, and a
// sidebar with ownership, suspect commits, tags, releases, alerts and linked telemetry.
import { clsx } from 'clsx';
import {
  Activity,
  Archive,
  ArrowLeft,
  BellRing,
  Briefcase,
  CircleCheck,
  ClipboardCopy,
  EyeOff,
  Fingerprint,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequestArrow,
  Link2,
  MessageSquare,
  MoreHorizontal,
  PackageCheck,
  Plus,
  RotateCcw,
  Siren,
  Split,
  Tags,
  Trash2,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { copyText, EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Checkbox, Field, Input, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Avatar, Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatDateTime, formatNumber, pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { errorsApi, useAssignees, useIssue, useIssueEvents, useIssueUsers, useSimilar } from './api';
import { EventViewer } from './EventView';
import { assigneeText, issueHref, issueRef, LevelMark, NewBadges, PRIORITY, PriorityBadge, SOURCE_LABELS, SourceBadges, StatusBadge, useParam } from './common';
import type { ActivityItem, IssueDetail, IssuePatch, SuspectCommit, Writeup } from './types';

type DetailTab = 'details' | 'events' | 'users' | 'similar' | 'fingerprints' | 'activity';

export default function IssuePage() {
  const { ref = '' } = useParams();
  const detail = useIssue(ref);
  const location = useLocation();
  const back = (location.state as { back?: string } | null)?.back ?? '/errors';
  useDocumentTitle(detail.data ? `${issueRef(detail.data.issue.shortId)} ${detail.data.issue.title}` : ref);
  return (
    <div>
      <Link to={back} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
        <ArrowLeft className="size-3.5" />
        Issues
      </Link>
      {detail.error && !detail.data ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : !detail.data ? (
        <LoadingState />
      ) : (
        <IssueView d={detail.data} issueKey={ref} />
      )}
    </div>
  );
}

function IssueView({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const issue = d.issue;
  const [tab, setTab] = useParam('tab', 'details');
  const [which, setWhich] = useParam('event', 'latest');
  const users = d.issue.userCount;
  const tabs: Array<{ value: DetailTab; label: string; count?: number | null; icon?: React.ReactNode }> = [
    { value: 'details', label: 'Details' },
    { value: 'events', label: 'Events', count: issue.count },
    { value: 'users', label: 'Users', count: users || null },
    { value: 'similar', label: 'Similar' },
    { value: 'fingerprints', label: 'Fingerprints', count: d.fingerprints.length },
    { value: 'activity', label: 'Activity', count: d.activity.filter((a) => a.kind === 'comment').length || null },
  ];
  const current = (tabs.some((t) => t.value === tab) ? tab : 'details') as DetailTab;

  return (
    <>
      {issue.mergedIntoId && (
        <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          This issue was merged.{' '}
          <Link className="underline" to={`/errors/issues/${issue.mergedIntoId}`}>
            Open the issue it was merged into
          </Link>
        </div>
      )}
      <IssueHeader d={d} issueKey={issueKey} />
      <VolumeRow d={d} />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0">
          <Tabs tabs={tabs} value={current} onChange={(v) => setTab(v)} className="mb-4" />
          {current === 'details' && <EventViewer issueRef={issueKey} which={which} onNavigate={(w) => setWhich(w)} suspects={d.suspectCommits} />}
          {current === 'events' && (
            <EventsTab
              d={d}
              issueKey={issueKey}
              onOpen={(id) => {
                setWhich(id);
                setTab('details');
              }}
            />
          )}
          {current === 'users' && <UsersTab issueKey={issueKey} />}
          {current === 'similar' && <SimilarTab issueKey={issueKey} />}
          {current === 'fingerprints' && <FingerprintsTab d={d} issueKey={issueKey} />}
          {current === 'activity' && <ActivityTab d={d} issueKey={issueKey} />}
        </div>
        <Sidebar d={d} issueKey={issueKey} />
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------- header

function IssueHeader({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const issue = d.issue;
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
      <div className="flex min-w-0 flex-1 gap-3">
        <LevelMark level={issue.level} className="w-1.5" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <span className="font-mono text-zinc-400">{issueRef(issue.shortId)}</span>
            <Badge tone="neutral">{issue.service}</Badge>
            {issue.platform && <span>{issue.platform}</span>}
            <SourceBadges sources={issue.sources} />
          </div>
          <h1 className="mt-1.5 text-xl font-semibold tracking-tight break-words text-zinc-50">
            {issue.errorType ? <span className="text-rose-200">{issue.errorType}</span> : issue.title}
            {issue.errorType && issue.message && <span className="font-normal text-zinc-300">: {issue.message}</span>}
          </h1>
          {issue.culprit && <div className="mt-1 truncate font-mono text-xs text-zinc-500">{issue.culprit}</div>}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <StatusBadge issue={issue} />
            <NewBadges issue={issue} />
            {issue.handled === false && <Badge tone="rose">Unhandled</Badge>}
            <span className="mx-1 h-3 w-px bg-zinc-800" />
            <PriorityBadge priority={issue.priority} />
            <span className="mx-1 h-3 w-px bg-zinc-800" />
            <span className="flex items-center gap-1.5 text-xs text-zinc-400">
              {issue.assignee ? <Avatar name={assigneeText(issue.assignee, issue.assigneeName)} size="xs" /> : <UserRound className="size-3.5 text-zinc-600" />}
              {assigneeText(issue.assignee, issue.assigneeName)}
            </span>
          </div>
        </div>
      </div>
      <IssueActions d={d} issueKey={issueKey} />
    </div>
  );
}

function IssueActions({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const issue = d.issue;
  const canWrite = useCan('responder');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const assignees = useAssignees();
  const [versionOpen, setVersionOpen] = useState(false);
  const update = useAction((patch: IssuePatch) => errorsApi.update(issueKey, patch), { invalidate: [['errors']], success: 'Issue updated' });
  const openCase = useAction((kind: 'case' | 'incident') => errorsApi.openCase(issueKey, kind), {
    invalidate: [['errors', 'issue', issueKey]],
    success: (r, kind) => `${kind === 'case' ? 'Case' : 'Incident'} opened: ${r.link.title ?? r.link.id}`,
  });
  const remove = useAction(() => errorsApi.remove(issueKey), {
    invalidate: [['errors']],
    success: 'Issue deleted',
    onSuccess: () => navigate('/errors'),
  });
  const writeup = async (flavor: Writeup['flavor']) => {
    try {
      const w = await errorsApi.writeup(issueKey, flavor);
      const ok = await copyText(flavor === 'jira' ? `${w.title}\n\n${w.body}` : `## ${w.title}\n\n${w.body}`);
      if (!ok) throw new Error('Could not copy to the clipboard');
      toast.success(`Copied as ${flavor === 'github' ? 'a GitHub issue' : flavor === 'jira' ? 'a Jira issue' : 'Markdown'}`, w.newIssueUrl ? { href: w.newIssueUrl, description: 'Open a new GitHub issue with it' } : undefined);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const busy = update.isPending;
  const resolved = issue.status !== 'unresolved';
  const resolveItems: MenuItem[] = [
    { label: 'Resolve now', icon: <CircleCheck />, onClick: () => update.mutate({ resolve: { mode: 'now' } }) },
    { label: 'Resolve in the next release', icon: <PackageCheck />, hint: 'Comes back only from a newer release', onClick: () => update.mutate({ resolve: { mode: 'next_release' } }) },
    { label: 'Resolve in a version…', icon: <GitPullRequestArrow />, onClick: () => setVersionOpen(true) },
  ];
  const ignoreItems: MenuItem[] = [
    { label: 'Ignore forever', onClick: () => update.mutate({ ignore: null }) },
    'divider',
    { label: 'Until 100 more events', onClick: () => update.mutate({ ignore: { count: 100 } }) },
    { label: 'Until 1,000 more events', onClick: () => update.mutate({ ignore: { count: 1000 } }) },
    { label: 'Until 10 more users', onClick: () => update.mutate({ ignore: { users: 10 } }) },
    { label: 'Until 100 more users', onClick: () => update.mutate({ ignore: { users: 100 } }) },
    'divider',
    { label: 'For 1 hour', onClick: () => update.mutate({ ignore: { minutes: 60 } }) },
    { label: 'For 24 hours', onClick: () => update.mutate({ ignore: { minutes: 24 * 60 } }) },
    { label: 'For 7 days', onClick: () => update.mutate({ ignore: { minutes: 7 * 24 * 60 } }) },
    'divider',
    { label: 'Archive', icon: <Archive />, onClick: () => update.mutate({ status: 'archived' }) },
  ];
  const assignItems: MenuItem[] = [
    { label: 'Assign to me', icon: <UserRound />, onClick: () => update.mutate({ assignee: 'me' }) },
    ...(issue.assignee ? [{ label: 'Unassign', icon: <X />, onClick: () => update.mutate({ assignee: null }) } as MenuItem] : []),
  ];
  const teams = assignees.data?.teams ?? [];
  const people = assignees.data?.users ?? [];
  if (teams.length || people.length) assignItems.push('divider');
  for (const t of teams) assignItems.push({ label: `#${t}`, onClick: () => update.mutate({ assignee: `team:${t}` }) });
  for (const u of people.slice(0, 30)) assignItems.push({ label: u.name, hint: u.email, onClick: () => update.mutate({ assignee: `user:${u.id}` }) });
  const moreItems: MenuItem[] = [
    { label: 'Copy as GitHub issue', icon: <ClipboardCopy />, onClick: () => void writeup('github') },
    { label: 'Copy as Jira issue', icon: <ClipboardCopy />, onClick: () => void writeup('jira') },
    { label: 'Copy as Markdown', icon: <ClipboardCopy />, onClick: () => void writeup('markdown') },
    { label: 'Copy link', icon: <Link2 />, onClick: () => void copyText(window.location.origin + issueHref(issue)).then((ok) => ok && toast.success('Link copied')) },
  ];
  if (canWrite) {
    moreItems.push('divider');
    moreItems.push({ label: 'Open a case', icon: <Briefcase />, onClick: () => openCase.mutate('case') });
    moreItems.push({ label: 'Declare an incident', icon: <Siren />, onClick: () => openCase.mutate('incident') });
  }
  if (isAdmin) {
    moreItems.push('divider');
    moreItems.push({
      label: 'Delete issue',
      icon: <Trash2 />,
      danger: true,
      onClick: async () => {
        const ok = await confirmDialog({
          title: `Delete ${issueRef(issue.shortId)}?`,
          message: 'The issue and its stored events are deleted. New events with the same fingerprint start a new issue.',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (ok) remove.mutate();
      },
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {canWrite &&
        (resolved ? (
          <Button size="sm" icon={<RotateCcw />} disabled={busy} onClick={() => update.mutate({ status: 'unresolved' })}>
            Unresolve
          </Button>
        ) : (
          <>
            <Button size="sm" variant="primary" icon={<CircleCheck />} disabled={busy} onClick={() => update.mutate({ resolve: { mode: 'now' } })}>
              Resolve
            </Button>
            <Menu
              width="w-72"
              trigger={({ toggle }) => (
                <Button size="sm" disabled={busy} onClick={toggle} aria-label="More ways to resolve">
                  <PackageCheck className="size-3.5" />
                  Resolve in…
                </Button>
              )}
              items={resolveItems.slice(1)}
            />
            <Menu
              width="w-56"
              trigger={({ toggle }) => (
                <Button size="sm" icon={<EyeOff />} disabled={busy} onClick={toggle}>
                  Ignore
                </Button>
              )}
              items={ignoreItems}
            />
          </>
        ))}
      {canWrite && (
        <Menu
          width="w-64"
          trigger={({ toggle }) => (
            <Button size="sm" icon={<UserRound />} disabled={busy} onClick={toggle}>
              Assign
            </Button>
          )}
          items={assignItems}
        />
      )}
      {canWrite && (
        <Menu
          width="w-44"
          trigger={({ toggle }) => (
            <Button size="sm" disabled={busy} onClick={toggle}>
              <span className={clsx('size-2 rounded-full', PRIORITY[issue.priority].dot)} />
              Priority
            </Button>
          )}
          items={(['high', 'medium', 'low'] as const).map((p) => ({
            label: `${PRIORITY[p].label}${p === issue.priority ? ' (current)' : ''}`,
            onClick: () => update.mutate({ priority: p }),
          }))}
        />
      )}
      <Menu
        width="w-60"
        trigger={({ toggle }) => (
          <Button size="sm" variant="ghost" onClick={toggle} aria-label="More actions">
            <MoreHorizontal className="size-4" />
          </Button>
        )}
        items={moreItems}
      />
      <ResolveVersionModal
        open={versionOpen}
        onClose={() => setVersionOpen(false)}
        releases={d.releases.map((r) => r.release)}
        onSubmit={(version) => {
          update.mutate({ resolve: { mode: 'in_version', version } });
          setVersionOpen(false);
        }}
      />
    </div>
  );
}

function ResolveVersionModal({ open, onClose, releases, onSubmit }: { open: boolean; onClose: () => void; releases: string[]; onSubmit: (v: string) => void }) {
  const [version, setVersion] = useState('');
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Resolve in a version"
      description="The fix ships in this version: events from it or any newer release reopen the issue, older releases don't."
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!version.trim()} onClick={() => onSubmit(version.trim())}>
            Resolve
          </Button>
        </>
      }
    >
      <Field label="Version" hint={releases.length ? `Seen so far: ${releases.slice(0, 5).join(', ')}` : undefined}>
        <Input autoFocus mono value={version} onChange={(e) => setVersion(e.target.value)} placeholder="2.15.0" list="err-release-options" />
        <datalist id="err-release-options">
          {releases.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </Field>
    </Modal>
  );
}

// ------------------------------------------------------------------------------- volume

function VolumeRow({ d }: { d: IssueDetail }) {
  const issue = d.issue;
  const [span, setSpan] = useState<'24h' | '30d'>('24h');
  const stats = span === '24h' ? d.stats24h : d.stats30d;
  const points = useMemo<Array<[number, number | null]>>(() => stats.map((s) => [s.ts, s.count]), [stats]);
  const inSpan = stats.reduce((a, s) => a + s.count, 0);
  return (
    <div className="mb-5 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
      <div className="grid grid-cols-2 gap-3">
        <Stat label="Events" value={formatNumber(issue.count)} sub={`${formatCompact(inSpan)} in the last ${span === '24h' ? '24 hours' : '30 days'}`} />
        <Stat label="Users" value={formatNumber(issue.userCount)} sub={issue.envs.length ? issue.envs.slice(0, 3).join(', ') : undefined} tone={issue.userCount > 0 ? 'amber' : 'neutral'} />
        <Stat label="First seen" value={<span className="text-base">{relativeTime(issue.firstSeenAt)}</span>} sub={issue.firstRelease ? `in ${issue.firstRelease}` : formatDateTime(issue.firstSeenAt)} />
        <Stat label="Last seen" value={<span className="text-base">{relativeTime(issue.lastSeenAt)}</span>} sub={issue.lastRelease ? `in ${issue.lastRelease}` : formatDateTime(issue.lastSeenAt)} />
      </div>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-3 pt-2 pb-1">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-400">Events</span>
          <SegmentedControl
            size="sm"
            value={span}
            onChange={setSpan}
            options={[
              { value: '24h', label: '24h' },
              { value: '30d', label: '30d' },
            ]}
          />
        </div>
        <TimeseriesChart series={[{ key: 'events', label: 'Events', points, color: '#fb7185' }]} type="bars" height={132} legend="none" emptyLabel="No events in this period" />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------- tabs

function EventsTab({ d, issueKey, onOpen }: { d: IssueDetail; issueKey: string; onOpen: (id: string) => void }) {
  const [env, setEnv] = useState('');
  const [release, setRelease] = useState('');
  const [source, setSource] = useState('');
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const events = useIssueEvents(issueKey, { cursor, env: env || undefined, release: release || undefined, source: source || undefined });
  const reset = () => setCursors([null]);
  const rows = events.data?.events ?? [];
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-2">
        <Select inputSize="sm" className="w-44" value={env} onChange={(e) => (setEnv(e.target.value), reset())} placeholder="All environments" options={d.envs.map((e) => ({ value: e.env, label: `${e.env || '(none)'} · ${formatCompact(e.count)}` }))} />
        <Select inputSize="sm" className="w-44" value={release} onChange={(e) => (setRelease(e.target.value), reset())} placeholder="All releases" options={d.releases.map((r) => ({ value: r.release, label: `${r.release} · ${formatCompact(r.count)}` }))} />
        <Select inputSize="sm" className="w-36" value={source} onChange={(e) => (setSource(e.target.value), reset())} placeholder="All sources" options={d.issue.sources.map((s) => ({ value: s, label: SOURCE_LABELS[s] ?? s }))} />
      </div>
      {events.error && !events.data ? (
        <ErrorState error={events.error} onRetry={() => void events.refetch()} />
      ) : !events.data ? (
        <LoadingState />
      ) : rows.length === 0 ? (
        <EmptyState compact title="No events match" description="Stored events are pruned after the retention period; counts keep the history." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH>Time</TH>
              <TH>Message</TH>
              <TH>Release</TH>
              <TH>Env</TH>
              <TH>User</TH>
              <TH>Source</TH>
            </THead>
            <tbody>
              {rows.map((e) => (
                <TR key={e.id} onClick={() => onOpen(e.id)}>
                  <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(e.ts, { second: '2-digit' })}>
                    {relativeTime(e.ts)}
                  </TD>
                  <TD className="w-full max-w-0 min-w-56">
                    <div className="truncate text-zinc-200">{e.message ?? '—'}</div>
                    {e.url && <div className="truncate font-mono text-[11px] text-zinc-500">{e.url}</div>}
                  </TD>
                  <TD className="font-mono text-xs text-zinc-300">{e.release ?? '—'}</TD>
                  <TD className="text-xs text-zinc-400">{e.env || '—'}</TD>
                  <TD className="max-w-40 truncate text-xs text-zinc-400">{e.user ? (e.user.email ?? e.user.username ?? e.user.id) : '—'}</TD>
                  <TD>
                    <Badge tone="neutral">{SOURCE_LABELS[e.source] ?? e.source}</Badge>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          <div className="flex items-center justify-end gap-1 border-t border-zinc-800 px-3 py-2">
            <Button size="xs" variant="ghost" disabled={cursors.length < 2} onClick={() => setCursors((c) => c.slice(0, -1))}>
              Newer
            </Button>
            <Button size="xs" variant="ghost" disabled={!events.data.next} onClick={() => setCursors((c) => [...c, events.data!.next])}>
              Older
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function UsersTab({ issueKey }: { issueKey: string }) {
  const users = useIssueUsers(issueKey);
  if (users.error && !users.data) return <ErrorState error={users.error} onRetry={() => void users.refetch()} />;
  if (!users.data) return <LoadingState />;
  if (!users.data.users.length) return <EmptyState compact icon={<Users />} title="No identified users" description="Events carry no user id, email or username, or the error happened in the backend." />;
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800">
      <Table>
        <THead>
          <TH>User</TH>
          <TH className="text-right">First seen</TH>
          <TH className="text-right">Last seen</TH>
        </THead>
        <tbody>
          {users.data.users.map((u) => (
            <TR key={u.userKey}>
              <TD>
                <span className="flex items-center gap-2 text-zinc-200">
                  <Avatar name={u.display} size="xs" />
                  <span className="min-w-0">
                    <span className="block truncate">{u.display}</span>
                    {u.id && u.id !== u.display && <span className="block truncate font-mono text-[11px] text-zinc-500">{u.id}</span>}
                  </span>
                </span>
              </TD>
              <TD className="text-right text-xs text-zinc-500">{relativeTime(u.firstSeenAt)}</TD>
              <TD className="text-right text-xs text-zinc-400">{relativeTime(u.lastSeenAt)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function SimilarTab({ issueKey }: { issueKey: string }) {
  const similar = useSimilar(issueKey);
  const canWrite = useCan('responder');
  const merge = useAction((other: string) => errorsApi.merge([issueKey, other], issueKey), {
    invalidate: [['errors']],
    success: (r) => `Merged into ${issueRef(r.target.shortId)}`,
  });
  if (similar.error && !similar.data) return <ErrorState error={similar.error} onRetry={() => void similar.refetch()} />;
  if (!similar.data) return <LoadingState />;
  if (!similar.data.issues.length) return <EmptyState compact icon={<Split />} title="No similar issues" description="Issues of the same service with a similar stack trace or message show up here." />;
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800">
      <Table>
        <THead>
          <TH>Issue</TH>
          <TH className="text-right">Stack</TH>
          <TH className="text-right">Message</TH>
          <TH className="text-right">Events</TH>
          {canWrite && <TH />}
        </THead>
        <tbody>
          {similar.data.issues.map((s) => (
            <TR key={s.issue.id}>
              <TD className="w-full max-w-0 min-w-48">
                <Link to={issueHref(s.issue)} className="block truncate font-medium text-zinc-100 hover:text-accent-200">
                  <span className="mr-2 font-mono text-[11px] text-zinc-500">{issueRef(s.issue.shortId)}</span>
                  {s.issue.title}
                </Link>
                <div className="truncate font-mono text-[11px] text-zinc-500">{s.issue.culprit}</div>
              </TD>
              <TD className="text-right">
                <Score value={s.frames} />
              </TD>
              <TD className="text-right">
                <Score value={s.message} />
              </TD>
              <TD className="text-right tabular text-zinc-300">{formatCompact(s.issue.count)}</TD>
              {canWrite && (
                <TD className="text-right">
                  <Button
                    size="xs"
                    icon={<GitMerge />}
                    disabled={merge.isPending}
                    onClick={async () => {
                      const ok = await confirmDialog({ title: `Merge ${issueRef(s.issue.shortId)} into this issue?`, message: 'Its events and fingerprints move here. You can unmerge later.', confirmLabel: 'Merge' });
                      if (ok) merge.mutate(s.issue.id);
                    }}
                  >
                    Merge
                  </Button>
                </TD>
              )}
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function Score({ value }: { value: number | null }) {
  if (value === null) return <span className="text-xs text-zinc-600">—</span>;
  const pct = Math.round(value * 100);
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-1.5 w-14 overflow-hidden rounded-full bg-zinc-800">
        <span className={clsx('block h-full rounded-full', pct >= 80 ? 'bg-emerald-400' : pct >= 50 ? 'bg-amber-400' : 'bg-zinc-500')} style={{ width: `${pct}%` }} />
      </span>
      <span className="w-8 text-right text-xs tabular text-zinc-300">{pct}%</span>
    </span>
  );
}

function FingerprintsTab({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const canWrite = useCan('responder');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const unmerge = useAction(() => errorsApi.unmerge(issueKey, [...picked]), {
    invalidate: [['errors']],
    success: (r) => `Split into ${r.issues.map((i) => issueRef(i.shortId)).join(', ')}`,
    onSuccess: () => setPicked(new Set()),
  });
  const canUnmerge = picked.size > 0 && picked.size < d.fingerprints.length;
  return (
    <div>
      <p className="mb-3 text-xs text-zinc-500">
        Events with the same fingerprint group into one issue. Merged issues bring their fingerprints along; pick fingerprints to split them back out into their own issues.
      </p>
      <div className="overflow-hidden rounded-xl border border-zinc-800">
        <Table>
          <THead>
            {canWrite && <TH className="w-8" />}
            <TH>Fingerprint</TH>
            <TH>Came from</TH>
            <TH className="text-right">Events</TH>
            <TH className="text-right">Last seen</TH>
          </THead>
          <tbody>
            {d.fingerprints.map((f) => (
              <TR key={f.fingerprint} selected={picked.has(f.fingerprint)}>
                {canWrite && (
                  <TD>
                    <Checkbox
                      checked={picked.has(f.fingerprint)}
                      ariaLabel={`Select fingerprint ${f.fingerprint}`}
                      onChange={() =>
                        setPicked((prev) => {
                          const n = new Set(prev);
                          if (n.has(f.fingerprint)) n.delete(f.fingerprint);
                          else n.add(f.fingerprint);
                          return n;
                        })
                      }
                    />
                  </TD>
                )}
                <TD>
                  <span className="block max-w-[22rem] truncate font-mono text-xs text-zinc-200" title={f.fingerprint}>
                    {f.fingerprint}
                  </span>
                </TD>
                <TD className="w-full max-w-0 min-w-40 truncate text-xs text-zinc-400">{f.own ? 'This issue' : f.origin ? `${issueRef(f.origin.shortId)} ${f.origin.title}` : 'Merged'}</TD>
                <TD className="text-right tabular text-zinc-300">{formatCompact(f.count)}</TD>
                <TD className="text-right text-xs text-zinc-500">{f.lastSeenAt ? relativeTime(f.lastSeenAt) : '—'}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </div>
      {canWrite && d.fingerprints.length > 1 && (
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" icon={<Split />} disabled={!canUnmerge || unmerge.isPending} onClick={() => unmerge.mutate()}>
            Unmerge {picked.size || ''}
          </Button>
          {picked.size > 0 && picked.size >= d.fingerprints.length && <span className="text-xs text-amber-300">Leave at least one fingerprint on this issue.</span>}
        </div>
      )}
    </div>
  );
}

const ACTIVITY_ICONS: Record<string, React.ReactNode> = {
  first_seen: <Fingerprint />,
  regression: <RotateCcw />,
  resolved: <CircleCheck />,
  unresolved: <RotateCcw />,
  ignored: <EyeOff />,
  unignored: <RotateCcw />,
  archived: <Archive />,
  assigned: <UserRound />,
  priority: <Activity />,
  merged: <GitMerge />,
  unmerged: <Split />,
  alert: <BellRing />,
  link: <Link2 />,
  comment: <MessageSquare />,
  release: <PackageCheck />,
};

function ActivityTab({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const me = useUser();
  const isAdmin = useCan('admin');
  const [text, setText] = useState('');
  const comment = useAction(() => errorsApi.comment(issueKey, text.trim()), {
    invalidate: [['errors', 'issue', issueKey]],
    onSuccess: () => setText(''),
  });
  return (
    <div>
      <div className="mb-5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3">
        <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a comment: what you found, who is on it, a workaround…" maxLength={10_000} />
        <div className="mt-2 flex justify-end">
          <Button size="sm" variant="primary" icon={<MessageSquare />} disabled={!text.trim() || comment.isPending} onClick={() => comment.mutate()}>
            Comment
          </Button>
        </div>
      </div>
      {d.activity.length === 0 ? (
        <EmptyState compact title="No activity yet" />
      ) : (
        <ol className="relative space-y-3 border-l border-zinc-800 pl-5">
          {d.activity.map((a) => (
            <ActivityRow key={a.id} a={a} issueKey={issueKey} canEdit={a.kind === 'comment' && (a.userId === me.id || isAdmin)} />
          ))}
        </ol>
      )}
    </div>
  );
}

function ActivityRow({ a, issueKey, canEdit }: { a: ActivityItem; issueKey: string; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(a.text);
  const save = useAction(() => errorsApi.editComment(issueKey, a.id, draft.trim()), {
    invalidate: [['errors', 'issue', issueKey]],
    onSuccess: () => setEditing(false),
  });
  const remove = useAction(() => errorsApi.deleteComment(issueKey, a.id), { invalidate: [['errors', 'issue', issueKey]] });
  const isComment = a.kind === 'comment';
  return (
    <li className="relative">
      <span
        className={clsx(
          'absolute top-0.5 -left-[1.95rem] flex size-5 items-center justify-center rounded-full border bg-zinc-950 [&_svg]:size-3',
          a.kind === 'regression' || a.kind === 'alert' ? 'border-orange-500/50 text-orange-300' : a.kind === 'resolved' ? 'border-emerald-500/50 text-emerald-300' : 'border-zinc-700 text-zinc-400',
        )}
      >
        {ACTIVITY_ICONS[a.kind] ?? <Activity />}
      </span>
      <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className="font-medium text-zinc-200">{a.actor}</span>
        <span className="text-zinc-500" title={formatDateTime(a.ts, { second: '2-digit' })}>
          {relativeTime(a.ts)}
          {a.editedAt ? ' (edited)' : ''}
        </span>
        {canEdit && !editing && (
          <span className="ml-auto flex gap-2">
            <button type="button" className="text-zinc-500 hover:text-zinc-200" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              type="button"
              className="text-zinc-500 hover:text-rose-300"
              onClick={async () => {
                if (await confirmDialog({ title: 'Delete this comment?', confirmLabel: 'Delete', danger: true })) remove.mutate();
              }}
            >
              Delete
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <div className="mt-1.5">
          <Textarea rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <div className="mt-1.5 flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="xs" variant="primary" disabled={!draft.trim() || save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
          </div>
        </div>
      ) : (
        <p className={clsx('mt-0.5 text-[13px] break-words whitespace-pre-wrap', isComment ? 'rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-zinc-200' : 'text-zinc-400')}>{a.text}</p>
      )}
    </li>
  );
}

// ------------------------------------------------------------------------------- sidebar

function Sidebar({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  return (
    <aside className="space-y-4">
      <OwnershipCard d={d} />
      {d.suspectCommits.length > 0 && <SuspectCommits commits={d.suspectCommits} />}
      <TelemetryLinks d={d} issueKey={issueKey} />
      {d.alerts.length > 0 && <AlertsCard d={d} />}
      <TagsCard d={d} />
      <ReleasesCard d={d} />
      {d.merged.length > 0 && (
        <SectionCard title="Merged issues" icon={<GitMerge />} bodyClassName="p-3">
          <ul className="space-y-1 text-xs">
            {d.merged.map((m) => (
              <li key={m.id} className="truncate text-zinc-400">
                <span className="mr-1.5 font-mono text-zinc-500">{issueRef(m.shortId)}</span>
                {m.title}
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
    </aside>
  );
}

const OWNER_REASON: Record<string, string> = { rule: 'Ownership rule', codeowners: 'CODEOWNERS', service: 'Service owner' };

function OwnershipCard({ d }: { d: IssueDetail }) {
  const o = d.owners;
  const owners = o?.owners ?? [];
  const name = (owner: string) => o?.names[owner] ?? (owner.startsWith('team:') ? `#${owner.slice(5)}` : owner.replace(/^user:/, ''));
  return (
    <SectionCard title="Ownership" icon={<UserRound />} bodyClassName="p-3">
      <div className="text-xs">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-zinc-500">Assignee</span>
          <span className="flex items-center gap-1.5 text-zinc-200">
            {d.issue.assignee && <Avatar name={assigneeText(d.issue.assignee, d.issue.assigneeName)} size="xs" />}
            {assigneeText(d.issue.assignee, d.issue.assigneeName)}
          </span>
        </div>
        {owners.length > 0 ? (
          <>
            <div className="mb-1 text-zinc-500">Suggested owners</div>
            <div className="flex flex-wrap gap-1.5">
              {owners.map((x) => (
                <Badge key={x} tone="accent">
                  {name(x)}
                </Badge>
              ))}
            </div>
            {o?.reason && (
              <div className="mt-2 text-[11px] text-zinc-500">
                {OWNER_REASON[o.reason] ?? o.reason}
                {o.rule ? (
                  <>
                    {': '}
                    <span className="font-mono text-zinc-400">
                      {o.rule.kind}:{o.rule.pattern}
                    </span>
                  </>
                ) : null}
              </div>
            )}
          </>
        ) : (
          <p className="text-zinc-500">
            No ownership rule matches.{' '}
            <Link to="/errors/settings/ownership" className="text-accent-300 hover:text-accent-200">
              Add rules or import CODEOWNERS
            </Link>
          </p>
        )}
      </div>
    </SectionCard>
  );
}

function SuspectCommits({ commits }: { commits: SuspectCommit[] }) {
  return (
    <SectionCard title="Suspect commits" description="Recent commits touching files in this stack trace" icon={<GitCommitHorizontal />} bodyClassName="divide-y divide-zinc-800/70">
      {commits.slice(0, 4).map((c) => (
        <div key={c.sha} className="px-3 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            {c.url ? (
              <a href={c.url} target="_blank" rel="noreferrer" className="font-mono text-accent-300 hover:text-accent-200">
                {c.sha.slice(0, 7)}
              </a>
            ) : (
              <span className="font-mono text-zinc-300">{c.sha.slice(0, 7)}</span>
            )}
            <Badge tone="violet">{c.release}</Badge>
          </div>
          <div className="mt-1 line-clamp-2 text-zinc-200">{c.message ?? '(no message)'}</div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {c.author ?? 'unknown author'}
            {c.ts ? ` · ${relativeTime(c.ts)}` : ''}
          </div>
          {c.matched.length > 0 && (
            <div className="mt-1 truncate font-mono text-[11px] text-amber-300/80" title={c.matched.map((m) => m.file).join('\n')}>
              {c.matched[0]!.file}
              {c.matched[0]!.line != null ? `:${c.matched[0]!.line}` : ''}
              {c.matched.length > 1 ? ` +${c.matched.length - 1}` : ''}
            </div>
          )}
        </div>
      ))}
    </SectionCard>
  );
}

function TelemetryLinks({ d, issueKey }: { d: IssueDetail; issueKey: string }) {
  const canWrite = useCan('responder');
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const add = useAction(() => errorsApi.addLink(issueKey, { kind: 'ticket', url: url.trim(), title: title.trim() || undefined }), {
    invalidate: [['errors', 'issue', issueKey]],
    success: 'Link added',
    onSuccess: () => {
      setAdding(false);
      setUrl('');
      setTitle('');
    },
  });
  const removeLink = useAction((l: { kind: string; id: string }) => errorsApi.removeLink(issueKey, l.kind, l.id), { invalidate: [['errors', 'issue', issueKey]] });
  const t = d.links;
  const items: Array<{ to: string; label: string }> = [];
  if (t.apm) items.push({ to: t.apm, label: 'APM error group' });
  for (const r of t.rum.slice(0, 2)) items.push({ to: r, label: 'RUM error' });
  for (const id of t.traces.slice(0, 3)) items.push({ to: `/apm/traces/${id}`, label: `Trace ${id.slice(0, 8)}` });
  if (t.logs) items.push({ to: t.logs, label: 'Related logs' });
  for (const id of t.replays.slice(0, 3)) items.push({ to: `/rum/sessions/${id}`, label: `Session ${id.slice(0, 8)}` });
  const tickets = d.issue.links;
  return (
    <SectionCard
      title="Linked"
      icon={<Link2 />}
      bodyClassName="p-3"
      actions={
        canWrite ? (
          <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setAdding(true)}>
            Link
          </Button>
        ) : undefined
      }
    >
      {items.length === 0 && tickets.length === 0 ? (
        <p className="text-xs text-zinc-500">No traces, sessions, logs or tickets yet.</p>
      ) : (
        <ul className="space-y-1.5 text-xs">
          {items.map((l) => (
            <li key={l.to + l.label}>
              <Link to={l.to} className="text-accent-300 hover:text-accent-200">
                {l.label}
              </Link>
            </li>
          ))}
          {tickets.map((l) => (
            <li key={`${l.kind}:${l.id}`} className="group flex items-center gap-1.5">
              <Badge tone={l.kind === 'incident' ? 'rose' : l.kind === 'case' ? 'amber' : 'sky'}>{l.kind}</Badge>
              {/^https?:/.test(l.url) ? (
                <a href={l.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-accent-300 hover:text-accent-200">
                  {l.title ?? l.url}
                </a>
              ) : (
                <Link to={l.url} className="min-w-0 flex-1 truncate text-accent-300 hover:text-accent-200">
                  {l.title ?? l.url}
                </Link>
              )}
              {canWrite && (
                <button type="button" aria-label="Remove link" className="text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-rose-300" onClick={() => removeLink.mutate(l)}>
                  <X className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="Link a ticket"
        description="A GitHub issue, Jira ticket or any URL tracking the fix."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!/^https?:\/\/\S+$/.test(url.trim()) || add.isPending} onClick={() => add.mutate()}>
              Add link
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="URL">
            <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/acme/shop/issues/1234" />
          </Field>
          <Field label="Title" hint="Optional">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="acme/shop#1234" />
          </Field>
        </div>
      </Modal>
    </SectionCard>
  );
}

function AlertsCard({ d }: { d: IssueDetail }) {
  return (
    <SectionCard title="Alerts" icon={<BellRing />} bodyClassName="divide-y divide-zinc-800/70">
      {d.alerts.slice(0, 5).map((a) => (
        <div key={`${a.ruleId}:${a.firedAt}`} className="flex items-center gap-2 px-3 py-2 text-xs">
          <span className={clsx('size-2 shrink-0 rounded-full', a.open ? 'bg-rose-400' : 'bg-zinc-600')} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-zinc-200">{a.ruleName}</div>
            <div className="text-[11px] text-zinc-500">
              {a.open ? 'Firing' : 'Resolved'} · {relativeTime(a.firedAt)}
              {a.serviceId ? ' · paged' : ''}
            </div>
          </div>
          {a.alertId != null && (
            <Link to={`/alerts/${a.alertId}`} className="text-accent-300 hover:text-accent-200">
              Alert
            </Link>
          )}
        </div>
      ))}
    </SectionCard>
  );
}

function TagsCard({ d }: { d: IssueDetail }) {
  if (!d.tags.length) return null;
  return (
    <SectionCard title="Tags" icon={<Tags />} bodyClassName="space-y-3 p-3">
      {d.tags.slice(0, 8).map((t) => (
        <div key={t.key}>
          <div className="mb-1 flex items-baseline justify-between text-xs">
            <span className="font-mono text-zinc-300">{t.key}</span>
            <span className="text-[11px] text-zinc-600">{pluralize(t.values.length, 'value')}</span>
          </div>
          <div className="space-y-0.5">
            {t.values.slice(0, 3).map((v) => (
              <div key={v.value} className="relative overflow-hidden rounded px-1.5 py-0.5 text-[11px]">
                <div className="absolute inset-y-0 left-0 bg-accent-500/15" style={{ width: `${Math.max(2, v.pct)}%` }} />
                <div className="relative flex justify-between gap-2">
                  <span className="truncate text-zinc-300">{v.value}</span>
                  <span className="shrink-0 tabular text-zinc-500">{Math.round(v.pct)}%</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </SectionCard>
  );
}

function ReleasesCard({ d }: { d: IssueDetail }) {
  if (!d.releases.length && !d.envs.length) return null;
  return (
    <SectionCard title="Releases and environments" icon={<PackageCheck />} bodyClassName="p-3 text-xs">
      {d.releases.length > 0 && (
        <ul className="mb-3 space-y-1">
          {d.releases.slice(0, 6).map((r) => (
            <li key={r.release} className="flex items-center justify-between gap-2">
              <Link to={`/errors/releases/detail?service=${encodeURIComponent(d.issue.service)}&version=${encodeURIComponent(r.release)}`} className="truncate font-mono text-accent-300 hover:text-accent-200">
                {r.release}
              </Link>
              <span className="shrink-0 text-zinc-500">
                {formatCompact(r.count)} · {relativeTime(r.lastSeenAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1.5">
        {d.envs.map((e) => (
          <Badge key={e.env} tone="neutral">
            {e.env || '(none)'} · {formatCompact(e.count)}
          </Badge>
        ))}
      </div>
    </SectionCard>
  );
}
