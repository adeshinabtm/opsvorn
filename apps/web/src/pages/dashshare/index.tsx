import { Ban, CalendarClock, Camera, ExternalLink, History, Link2, ListChecks, Pause, Pencil, Play, Plus, RotateCcw, Send, Settings2, Share2, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, Route, Routes, useNavigate, useSearchParams } from 'react-router';
import {
  describeSchedule,
  SHARE_MODE_LABELS,
  type DashboardReport,
  type DeletedDashboard,
  type GraphSnapshot,
  type ReportDelivery,
  type ShareKind,
  type ShareLink,
  type ShareMode,
  type ShareStatus,
  type SharingPolicy,
} from '@shared/dashshare';
import { BulkBar, CopyButton, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Menu, type MenuItem } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatLatency, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { dashboardKeys, useDashboard } from '../dashboards/api';
import NotFound from '../NotFound';
import { dashshareApi, LINK_KEYS, REPORT_KEYS, shareKeys, useDeletedDashboards, useDeliveries, useReports, useSharingPolicy, useShareLinks, useSnapshots, type BulkRevokeInput } from './api';
import { audienceText, DeliveryBadge, ExpiryText, KindBadge, LinkStatusBadge, ModeBadge, rangeLabel } from './parts';
import ReportEditor from './ReportEditor';
import ShareDialog from './ShareDialog';

const TABS = ['links', 'reports', 'snapshots', 'deleted', 'policy'] as const;
type Tab = (typeof TABS)[number];
const isTab = (t: string | null): t is Tab => (TABS as readonly (string | null)[]).includes(t);

/** /dashboard-sharing: every share link, embed, report and snapshot, deleted dashboards and the sharing policy. */
export default function DashboardSharingPage() {
  return (
    <Routes>
      <Route index element={<SharingHome />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

function SharingHome() {
  useDocumentTitle('Sharing & reports');
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: Tab = isTab(raw) ? raw : 'links';
  const links = useShareLinks();
  const reports = useReports();
  const snapshots = useSnapshots();
  const deleted = useDeletedDashboards();
  const setTab = (t: Tab) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (t === 'links') next.delete('tab');
      else next.set('tab', t);
      return next;
    });

  const active = links.data?.filter((l) => l.status === 'active').length;
  return (
    <>
      <PageHeader
        title="Sharing & reports"
        icon={<Share2 />}
        description="Dashboards shared outside Opsvorn: public, password and invite-only links, embeds, scheduled reports and snapshots. Everything here can be revoked."
      />
      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'links', label: 'Links & embeds', icon: <Link2 />, count: active ?? null },
          { value: 'reports', label: 'Reports', icon: <CalendarClock />, count: reports.data?.length ?? null },
          { value: 'snapshots', label: 'Snapshots', icon: <Camera />, count: snapshots.data?.length ?? null },
          { value: 'deleted', label: 'Deleted dashboards', icon: <History />, count: deleted.data?.length || null },
          { value: 'policy', label: 'Policy', icon: <ShieldCheck /> },
        ]}
      />
      {tab === 'links' && <LinksTab links={links} />}
      {tab === 'reports' && <ReportsTab reports={reports} />}
      {tab === 'snapshots' && <SnapshotsTab snapshots={snapshots} />}
      {tab === 'deleted' && <DeletedTab deleted={deleted} />}
      {tab === 'policy' && <PolicyTab links={links.data ?? []} />}
    </>
  );
}

interface Loaded<T> {
  data: T | undefined;
  isPending: boolean;
  error: Error | null;
  refetch: () => unknown;
}

// ---------------------------------------------------------------- links

const STATUS_ORDER: Record<ShareStatus, number> = { active: 0, disabled: 1, expired: 2, revoked: 3 };

function LinksTab({ links }: { links: Loaded<ShareLink[]> }) {
  const canShare = useCan('responder');
  const isAdmin = useCan('admin');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<ShareStatus | ''>('');
  const [kind, setKind] = useState<ShareKind | ''>('');
  const [mode, setMode] = useState<ShareMode | ''>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [manage, setManage] = useState<string | null>(null);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (links.data ?? [])
      .filter((l) => (!status || l.status === status) && (!kind || l.kind === kind) && (!mode || l.mode === mode))
      .filter(
        (l) =>
          !needle ||
          [l.name, l.dashboard?.title ?? '', l.createdBy?.name ?? '', l.tokenPrefix, ...l.invitees].some((s) => s.toLowerCase().includes(needle)),
      )
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.createdAt.localeCompare(a.createdAt));
  }, [links.data, q, status, kind, mode]);
  const revocable = rows.filter((l) => l.status !== 'revoked');
  const picked = revocable.filter((l) => selected.has(l.id));

  const revoke = useAction((body: BulkRevokeInput) => dashshareApi.bulkRevoke(body), {
    invalidate: LINK_KEYS,
    success: (r) => (r.revoked ? `${pluralize(r.revoked, 'link')} revoked` : 'Nothing to revoke'),
    onSuccess: () => setSelected(new Set()),
  });
  const remove = useAction((id: string) => dashshareApi.deleteLink(id), { invalidate: LINK_KEYS, success: 'Link deleted' });

  const askRevoke = async (body: BulkRevokeInput, what: string, typeToConfirm?: string) => {
    const ok = await confirmDialog({
      title: `Revoke ${what}?`,
      message: 'Anyone opening these links or embeds sees a “revoked” page from now on. This can’t be undone: share again to give access back.',
      confirmLabel: 'Revoke',
      danger: true,
      ...(typeToConfirm ? { typeToConfirm } : {}),
    });
    if (ok) revoke.mutate(body);
  };
  const askDelete = async (l: ShareLink) => {
    const ok = await confirmDialog({
      title: `Delete “${l.name || 'Untitled link'}”?`,
      message: 'The link stops working and its view log is deleted.',
      confirmLabel: 'Delete link',
      danger: true,
    });
    if (ok) remove.mutate(l.id);
  };

  const revokeAll: MenuItem[] = [
    { label: 'Every public link', icon: <Link2 />, onClick: () => void askRevoke({ all: true, mode: 'public' }, 'every public link', 'revoke') },
    { label: 'Every embed', icon: <ExternalLink />, onClick: () => void askRevoke({ all: true, kind: 'embed' }, 'every embed', 'revoke') },
    'divider',
    { label: 'Every link and embed', icon: <Ban />, danger: true, onClick: () => void askRevoke({ all: true }, 'every link and embed', 'revoke all') },
  ];

  if (links.isPending) return <LoadingState />;
  if (links.error) return <ErrorState error={links.error} onRetry={() => void links.refetch()} />;
  if (!links.data?.length)
    return (
      <Card>
        <EmptyState
          icon={<Share2 />}
          title="Nothing is shared yet"
          description="Open a dashboard and press Share to create a public, password or invite-only link, or an embed for your wiki or status page."
          action={
            <Link to="/dashboards" className="text-[13px] text-accent-300 hover:text-accent-200 hover:underline">
              Go to dashboards
            </Link>
          }
        />
      </Card>
    );

  const allPicked = revocable.length > 0 && picked.length === revocable.length;
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search links, dashboards, owners, invitees…" className="sm:w-80" />
        <Select
          inputSize="sm"
          aria-label="Status"
          value={status}
          onChange={(e) => setStatus(e.target.value as ShareStatus | '')}
          options={[
            { value: '', label: 'Any status' },
            { value: 'active', label: 'Active' },
            { value: 'expired', label: 'Expired' },
            { value: 'revoked', label: 'Revoked' },
            { value: 'disabled', label: 'Disabled by policy' },
          ]}
          className="w-44"
        />
        <Select
          inputSize="sm"
          aria-label="Kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as ShareKind | '')}
          options={[
            { value: '', label: 'Links and embeds' },
            { value: 'link', label: 'Links' },
            { value: 'embed', label: 'Embeds' },
          ]}
          className="w-40"
        />
        <Select
          inputSize="sm"
          aria-label="Access"
          value={mode}
          onChange={(e) => setMode(e.target.value as ShareMode | '')}
          options={[{ value: '', label: 'Any access' }, ...(['public', 'password', 'invite'] as const).map((m) => ({ value: m, label: SHARE_MODE_LABELS[m] }))]}
          className="w-48"
        />
        <span className="text-xs text-zinc-500">{pluralize(rows.length, 'link')}</span>
        {isAdmin && (
          <div className="ml-auto">
            <Menu
              items={revokeAll}
              width="w-56"
              trigger={({ open, toggle }) => (
                <Button size="sm" variant="secondary" icon={<Ban className="text-rose-400" />} onClick={toggle} aria-expanded={open}>
                  Revoke all…
                </Button>
              )}
            />
          </div>
        )}
      </div>

      <Card className="overflow-hidden">
        {rows.length ? (
          <Table>
            <THead>
              {canShare && (
                <TH className="w-8 pr-0">
                  <Checkbox
                    ariaLabel="Select all"
                    checked={allPicked}
                    indeterminate={picked.length > 0 && !allPicked}
                    disabled={!revocable.length}
                    onChange={(v) => setSelected(v ? new Set(revocable.map((l) => l.id)) : new Set())}
                  />
                </TH>
              )}
              <TH>Link</TH>
              <TH>Access</TH>
              <TH className="hidden lg:table-cell">Created by</TH>
              <TH className="text-right">Views</TH>
              <TH className="hidden md:table-cell">Last viewed</TH>
              <TH>Expires</TH>
              <TH>Status</TH>
              {canShare && <TH className="w-24" />}
            </THead>
            <tbody>
              {rows.map((l) => (
                <TR key={l.id} selected={selected.has(l.id)}>
                  {canShare && (
                    <TD className="pr-0">
                      <Checkbox
                        ariaLabel={`Select ${l.name || l.tokenPrefix}`}
                        checked={selected.has(l.id)}
                        disabled={l.status === 'revoked'}
                        onChange={(v) =>
                          setSelected((cur) => {
                            const next = new Set(cur);
                            if (v) next.add(l.id);
                            else next.delete(l.id);
                            return next;
                          })
                        }
                      />
                    </TD>
                  )}
                  <TD className="max-w-0 min-w-56">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-zinc-200">{l.name || 'Untitled link'}</span>
                      <KindBadge kind={l.kind} />
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                      {l.dashboard ? (
                        <Link to={`/dashboards/${l.dashboard.id}`} className="truncate hover:text-accent-200">
                          {l.dashboard.title}
                        </Link>
                      ) : (
                        <span className="truncate italic">Deleted dashboard</span>
                      )}
                      <span className="shrink-0 font-mono text-zinc-600">{l.tokenPrefix}…</span>
                    </div>
                  </TD>
                  <TD>
                    <div className="flex flex-col items-start gap-0.5">
                      <ModeBadge mode={l.mode} />
                      {l.mode === 'invite' && <span className="max-w-48 truncate text-[11px] text-zinc-500" title={l.invitees.join(', ')}>{audienceText(l)}</span>}
                    </div>
                  </TD>
                  <TD className="hidden lg:table-cell">
                    <div className="text-xs text-zinc-300">{l.createdBy?.name ?? '—'}</div>
                    <RelativeTime value={l.createdAt} className="text-[11px] text-zinc-500" />
                  </TD>
                  <TD className="tabular text-right text-xs text-zinc-300">{l.views.toLocaleString()}</TD>
                  <TD className="hidden text-xs text-zinc-400 md:table-cell">
                    <RelativeTime value={l.lastViewedAt} fallback="Never" />
                  </TD>
                  <TD className="text-xs">
                    <ExpiryText link={l} />
                  </TD>
                  <TD>
                    <LinkStatusBadge status={l.status} />
                  </TD>
                  {canShare && (
                    <TD className="text-right whitespace-nowrap">
                      <IconButton label={l.dashboard ? 'Manage on the dashboard' : 'The dashboard was deleted'} disabled={!l.dashboard} onClick={() => setManage(l.dashboardId)}>
                        <Settings2 />
                      </IconButton>
                      {l.status === 'revoked' ? (
                        <IconButton label="Delete" onClick={() => void askDelete(l)}>
                          <Trash2 />
                        </IconButton>
                      ) : (
                        <IconButton label="Revoke" onClick={() => void askRevoke({ ids: [l.id] }, `“${l.name || 'Untitled link'}”`)}>
                          <Ban />
                        </IconButton>
                      )}
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact title="No links match" description="Try another search or filter." />
        )}
      </Card>

      <BulkBar count={picked.length} onClear={() => setSelected(new Set())}>
        <Button size="sm" variant="danger" icon={<Ban />} loading={revoke.isPending} onClick={() => void askRevoke({ ids: picked.map((l) => l.id) }, pluralize(picked.length, 'link'))}>
          Revoke
        </Button>
      </BulkBar>
      {manage && <ManageLinks dashboardId={manage} onClose={() => setManage(null)} />}
    </>
  );
}

/** The dashboard's share dialog, opened from the Sharing page. */
function ManageLinks({ dashboardId, onClose }: { dashboardId: string; onClose: () => void }) {
  const d = useDashboard(dashboardId);
  if (!d.data) return null;
  return <ShareDialog open onClose={onClose} dashboard={d.data} />;
}

// ---------------------------------------------------------------- reports

function ReportsTab({ reports }: { reports: Loaded<DashboardReport[]> }) {
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState<DashboardReport | 'new' | null>(null);
  const [history, setHistory] = useState<DashboardReport | null>(null);

  const send = useAction((r: DashboardReport) => dashshareApi.sendReport(r.id), {
    invalidate: REPORT_KEYS,
    success: (d) => (d.status === 'ok' ? 'Report sent' : d.status === 'partial' ? 'Report sent, with errors: see its history' : ''),
    onSuccess: (d) => {
      if (d.status === 'failed') setHistory(reports.data?.find((r) => r.id === d.reportId) ?? null);
    },
  });
  const toggle = useAction((r: DashboardReport) => dashshareApi.updateReport(r.id, { enabled: !r.enabled }), {
    invalidate: REPORT_KEYS,
    success: (r) => (r.enabled ? `“${r.name}” resumed` : `“${r.name}” paused`),
  });
  const remove = useAction((r: DashboardReport) => dashshareApi.deleteReport(r.id), { invalidate: REPORT_KEYS, success: 'Report deleted' });
  const askDelete = async (r: DashboardReport) => {
    const ok = await confirmDialog({ title: `Delete “${r.name}”?`, message: 'The schedule and its delivery history are deleted.', confirmLabel: 'Delete report', danger: true });
    if (ok) remove.mutate(r);
  };

  if (reports.isPending) return <LoadingState />;
  if (reports.error) return <ErrorState error={reports.error} onRetry={() => void reports.refetch()} />;
  const list = reports.data ?? [];
  return (
    <>
      <div className="mb-3 flex items-center gap-2">
        <p className="text-xs text-zinc-500">Reports email a PDF and image of a dashboard, or post it to channels, on a schedule.</p>
        {canEdit && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')} className="ml-auto">
            New report
          </Button>
        )}
      </div>
      <Card className="overflow-hidden">
        {list.length ? (
          <Table>
            <THead>
              <TH>Report</TH>
              <TH>Schedule</TH>
              <TH className="hidden lg:table-cell">Sends to</TH>
              <TH>Next</TH>
              <TH>Last delivery</TH>
              <TH className="w-36" />
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id}>
                  <TD className="max-w-0 min-w-52">
                    <button type="button" onClick={() => setHistory(r)} className="block max-w-full cursor-pointer truncate text-left text-[13px] font-medium text-zinc-200 hover:text-accent-200">
                      {r.name}
                    </button>
                    <div className="truncate text-[11px] text-zinc-500">
                      {r.dashboard ? (
                        <Link to={`/dashboards/${r.dashboard.id}`} className="hover:text-accent-200">
                          {r.dashboard.title}
                        </Link>
                      ) : (
                        <span className="italic">Deleted dashboard</span>
                      )}{' '}
                      · {rangeLabel(r.range).toLowerCase()}
                      {Object.keys(r.variables).length > 0 && ` · ${Object.entries(r.variables).map(([k, v]) => `$${k}=${v}`).join(' ')}`}
                    </div>
                  </TD>
                  <TD className="text-xs text-zinc-300">
                    {describeSchedule(r.schedule)}
                    {!r.enabled && (
                      <Badge tone="slate" className="ml-1.5">
                        Paused
                      </Badge>
                    )}
                  </TD>
                  <TD className="hidden text-xs text-zinc-400 lg:table-cell">
                    <span title={r.recipients.join(', ') || undefined}>
                      {[r.recipients.length && pluralize(r.recipients.length, 'email'), r.channelIds.length && pluralize(r.channelIds.length, 'channel')].filter(Boolean).join(', ') || '—'}
                    </span>
                  </TD>
                  <TD className="text-xs text-zinc-400">{r.enabled ? <RelativeTime value={r.nextRunAt} /> : '—'}</TD>
                  <TD>
                    {r.lastStatus ? (
                      <button type="button" onClick={() => setHistory(r)} className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200">
                        <DeliveryBadge status={r.lastStatus} title={r.lastError ?? undefined} />
                        <RelativeTime value={r.lastRunAt} />
                      </button>
                    ) : (
                      <span className="text-xs text-zinc-500">Not sent yet</span>
                    )}
                  </TD>
                  <TD className="text-right whitespace-nowrap">
                    <IconButton label="Delivery history" onClick={() => setHistory(r)}>
                      <ListChecks />
                    </IconButton>
                    {canEdit && (
                      <>
                        <IconButton label="Send now" disabled={send.isPending} onClick={() => send.mutate(r)}>
                          <Send />
                        </IconButton>
                        <IconButton label={r.enabled ? 'Pause' : 'Resume'} onClick={() => toggle.mutate(r)}>
                          {r.enabled ? <Pause /> : <Play />}
                        </IconButton>
                        <IconButton label="Edit" onClick={() => setEditing(r)}>
                          <Pencil />
                        </IconButton>
                        <IconButton label="Delete" onClick={() => void askDelete(r)}>
                          <Trash2 />
                        </IconButton>
                      </>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState
            icon={<CalendarClock />}
            title="No scheduled reports"
            description="Send a dashboard to people or channels every day, week or month: a PDF and image with the range and variables you choose."
            action={
              canEdit && (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  New report
                </Button>
              )
            }
          />
        )}
      </Card>
      <ReportEditor open={editing !== null} onClose={() => setEditing(null)} report={editing === 'new' ? null : editing} />
      <DeliveriesDrawer report={history} onClose={() => setHistory(null)} />
    </>
  );
}

function DeliveriesDrawer({ report, onClose }: { report: DashboardReport | null; onClose: () => void }) {
  const deliveries = useDeliveries(report?.id ?? null);
  return (
    <Drawer open={report !== null} onClose={onClose} size="lg" title={report ? `Deliveries: ${report.name}` : 'Deliveries'} description={report ? describeSchedule(report.schedule) : undefined}>
      {deliveries.isPending ? (
        <LoadingState />
      ) : deliveries.error ? (
        <ErrorState error={deliveries.error} onRetry={() => void deliveries.refetch()} />
      ) : !deliveries.data?.length ? (
        <EmptyState compact icon={<ListChecks />} title="Not sent yet" description="Deliveries show up here after the first scheduled run or a manual send." />
      ) : (
        <ol className="flex flex-col gap-2">
          {deliveries.data.map((d) => (
            <DeliveryItem key={d.id} d={d} />
          ))}
        </ol>
      )}
    </Drawer>
  );
}

function DeliveryItem({ d }: { d: ReportDelivery }) {
  // Channel failures are listed per channel above; show only the other problems.
  const problems = d.error
    ?.split(' · ')
    .filter((e) => !(d.channels.length && /^\d+ of \d+ channels failed: /.test(e)))
    .join(' · ');
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <DeliveryBadge status={d.status} />
        <span className="text-[13px] text-zinc-200" title={formatDateTime(d.at, { year: 'numeric', second: '2-digit' })}>
          {formatDateTime(d.at)}
        </span>
        <span className="text-[11px] text-zinc-500">
          {d.trigger === 'manual' ? 'Sent manually' : 'On schedule'} · {d.renderer === 'browser' ? 'browser render' : 'SVG render'} · {formatLatency(d.durationMs)}
        </span>
        {d.imageUrl && (
          <a href={d.imageUrl} target="_blank" rel="noreferrer noopener" className="ml-auto inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
            <Camera className="size-3.5" />
            Image as sent
          </a>
        )}
      </div>
      <div className="mt-1 text-xs text-zinc-400">
        {d.emailed > 0 && <span>Emailed {pluralize(d.emailed, 'person', 'people')}. </span>}
        {d.channels.map((c) => (
          <span key={c.channelId} className={c.ok ? 'text-zinc-400' : 'text-rose-300'}>
            {c.name}: {c.ok ? 'posted' : (c.error ?? 'failed')}.{' '}
          </span>
        ))}
        {d.attachments.length > 0 && <span className="text-zinc-500">Attached {d.attachments.join(', ')}.</span>}
      </div>
      {problems && <p className="mt-1 text-xs break-words text-rose-300">{problems}</p>}
    </li>
  );
}

// ---------------------------------------------------------------- snapshots

function SnapshotsTab({ snapshots }: { snapshots: Loaded<GraphSnapshot[]> }) {
  const canEdit = useCan('responder');
  const remove = useAction((id: string) => dashshareApi.deleteSnapshot(id), { invalidate: [shareKeys.snapshots], success: 'Snapshot deleted' });
  const askDelete = async (s: GraphSnapshot) => {
    const ok = await confirmDialog({ title: 'Delete this snapshot?', message: 'Its image link stops working, including in messages it was posted to.', confirmLabel: 'Delete', danger: true });
    if (ok) remove.mutate(s.id);
  };
  if (snapshots.isPending) return <LoadingState />;
  if (snapshots.error) return <ErrorState error={snapshots.error} onRetry={() => void snapshots.refetch()} />;
  if (!snapshots.data?.length)
    return (
      <Card>
        <EmptyState
          icon={<Camera />}
          title="No snapshots"
          description="Use “Send snapshot…” in a dashboard’s menu to post an image of a graph, with its time range and a link back, to a channel. Images stay available for 30 days."
        />
      </Card>
    );
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {snapshots.data.map((s) => (
        <Card key={s.id} className="flex flex-col overflow-hidden">
          <a href={s.url} target="_blank" rel="noreferrer noopener" className="block aspect-[16/9] overflow-hidden border-b border-zinc-800 bg-zinc-950" title="Open the image">
            <img src={s.url} alt={s.title} loading="lazy" className="size-full object-contain" />
          </a>
          <div className="flex flex-1 flex-col gap-1 px-3 py-2.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-zinc-200">{s.title}</div>
                <Link to={`/dashboards/${s.dashboardId}`} className="block truncate text-[11px] text-zinc-500 hover:text-accent-200">
                  {s.dashboardTitle}
                </Link>
              </div>
              <Badge tone="slate">{s.format.toUpperCase()}</Badge>
            </div>
            <p className="text-[11px] text-zinc-500">
              {formatDateTime(s.from)} – {formatDateTime(s.to)}
            </p>
            <p className="text-[11px] text-zinc-500">
              {s.createdBy?.name ?? 'A report'} · <RelativeTime value={s.createdAt} /> · expires <RelativeTime value={s.expiresAt} />
            </p>
            {s.channels.length > 0 && (
              <p className="truncate text-[11px] text-zinc-500" title={s.channels.map((c) => `${c.name}: ${c.ok ? 'sent' : c.error}`).join('\n')}>
                Posted to {s.channels.map((c) => c.name).join(', ')}
                {s.channels.some((c) => !c.ok) && <span className="text-rose-300"> (some failed)</span>}
              </p>
            )}
            <div className="mt-auto flex items-center gap-1 pt-1">
              <CopyButton text={s.url} label="Copy image link" />
              {canEdit && (
                <IconButton label="Delete" className="ml-auto" onClick={() => void askDelete(s)}>
                  <Trash2 />
                </IconButton>
              )}
            </div>
          </div>
        </Card>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- deleted dashboards

function DeletedTab({ deleted }: { deleted: Loaded<DeletedDashboard[]> }) {
  const canRestore = useCan('responder');
  const navigate = useNavigate();
  const restore = useAction((d: DeletedDashboard) => dashshareApi.restoreDeleted(d.id), {
    invalidate: [dashboardKeys.list, shareKeys.deleted, LINK_KEYS[0]!, LINK_KEYS[1]!],
    success: (d) => `Restored “${d.title}”`,
    onSuccess: (d) => navigate(`/dashboards/${d.id}`),
  });
  if (deleted.isPending) return <LoadingState />;
  if (deleted.error) return <ErrorState error={deleted.error} onRetry={() => void deleted.refetch()} />;
  if (!deleted.data?.length)
    return (
      <Card>
        <EmptyState icon={<History />} title="No deleted dashboards" description="Deleted dashboards stay here for 30 days with their full version history, so they can be restored." />
      </Card>
    );
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <TH>Dashboard</TH>
          <TH>Deleted</TH>
          <TH className="text-right">Widgets</TH>
          <TH className="text-right">Versions</TH>
          <TH>Gone for good</TH>
          {canRestore && <TH className="w-28" />}
        </THead>
        <tbody>
          {deleted.data.map((d) => (
            <TR key={d.id}>
              <TD className="text-[13px] font-medium text-zinc-200">{d.title}</TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={d.deletedAt} /> by {d.deletedBy?.name ?? 'unknown'}
              </TD>
              <TD className="tabular text-right text-xs text-zinc-300">{d.widgetCount}</TD>
              <TD className="tabular text-right text-xs text-zinc-300">{d.versions}</TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={d.purgeAt} />
              </TD>
              {canRestore && (
                <TD className="text-right">
                  <Button size="sm" icon={<RotateCcw />} loading={restore.isPending && restore.variables?.id === d.id} onClick={() => restore.mutate(d)}>
                    Restore
                  </Button>
                </TD>
              )}
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

// ---------------------------------------------------------------- policy

function PolicyTab({ links }: { links: ShareLink[] }) {
  const policy = useSharingPolicy();
  if (policy.isPending) return <LoadingState />;
  if (policy.error) return <ErrorState error={policy.error} onRetry={() => void policy.refetch()} />;
  return <PolicyForm key={JSON.stringify(policy.data)} saved={policy.data} links={links} />;
}

function PolicyForm({ saved, links }: { saved: SharingPolicy; links: ShareLink[] }) {
  const isAdmin = useCan('admin');
  const [draft, setDraft] = useState<SharingPolicy>(saved);
  const [limit, setLimit] = useState<'none' | 'days'>(saved.maxExpiryDays ? 'days' : 'none');
  const save = useAction((p: SharingPolicy) => dashshareApi.savePolicy(p), { invalidate: [shareKeys.policy, ...LINK_KEYS], success: 'Sharing policy saved' });
  const live = links.filter((l) => !l.revokedAt && (!l.expiresAt || Date.parse(l.expiresAt) > Date.now()));
  const publicCount = live.filter((l) => l.mode === 'public').length;
  const embedCount = live.filter((l) => l.kind === 'embed').length;
  const neverExpire = live.filter((l) => !l.expiresAt).length;
  const next: SharingPolicy = { ...draft, maxExpiryDays: limit === 'none' ? 0 : Math.max(1, draft.maxExpiryDays || 30) };
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);

  const submit = async () => {
    const off: string[] = [];
    if (saved.publicLinks && !next.publicLinks && publicCount) off.push(pluralize(publicCount, 'public link'));
    if (saved.embeds && !next.embeds && embedCount) off.push(pluralize(embedCount, 'embed'));
    if (off.length) {
      const ok = await confirmDialog({
        title: 'Turn off sharing?',
        message: `${off.join(' and ')} stop working right away. They come back if you turn this on again; revoke them to end them for good.`,
        confirmLabel: 'Save policy',
        danger: true,
      });
      if (!ok) return;
    }
    save.mutate(next);
  };

  return (
    <Card className="max-w-2xl px-5 py-4">
      <div className="flex flex-col gap-5">
        {!isAdmin && <p className="rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">Only admins can change the sharing policy.</p>}
        <Toggle
          checked={draft.publicLinks}
          disabled={!isAdmin}
          onChange={(v) => setDraft({ ...draft, publicLinks: v })}
          label="Public links"
          description={`Links that work for anyone with the URL. Turning this off stops existing public links from working (${pluralize(publicCount, 'active link')} now); password and invite-only links keep working.`}
        />
        <Toggle
          checked={draft.embeds}
          disabled={!isAdmin}
          onChange={(v) => setDraft({ ...draft, embeds: v })}
          label="Embeds"
          description={`Let other sites show dashboards in an iframe, limited to each embed’s allowed origins (${pluralize(embedCount, 'active embed')} now).`}
        />
        <Field label="Longest expiry for new links" hint={neverExpire ? `${pluralize(neverExpire, 'existing link')} never expire${neverExpire === 1 ? 's' : ''}; the limit applies to new links and edits.` : 'Applies to new links and edits.'}>
          {!isAdmin ? (
            <p className="text-[13px] text-zinc-300">{saved.maxExpiryDays ? `At most ${pluralize(saved.maxExpiryDays, 'day')}` : 'No limit: links may never expire'}</p>
          ) : (
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl<'none' | 'days'>
              value={limit}
              onChange={(v) => {
                setLimit(v);
                if (v === 'days' && !draft.maxExpiryDays) setDraft({ ...draft, maxExpiryDays: 30 });
              }}
              options={[
                { value: 'none', label: 'No limit' },
                { value: 'days', label: 'At most' },
              ]}
            />
            {limit === 'days' && (
              <NumberInput
                value={draft.maxExpiryDays || 30}
                min={1}
                max={3650}
                suffix="days"
                onChange={(n) => setDraft({ ...draft, maxExpiryDays: Math.min(3650, Math.max(1, Math.round(n ?? 30))) })}
                className="w-36"
              />
            )}
          </div>
          )}
        </Field>
        {isAdmin && (
          <div className="flex justify-end gap-2 border-t border-zinc-800 pt-4">
            <Button variant="ghost" disabled={!dirty} onClick={() => (setDraft(saved), setLimit(saved.maxExpiryDays ? 'days' : 'none'))}>
              Reset
            </Button>
            <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => void submit()}>
              Save policy
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
