// Certificate inventory: every TLS endpoint with its grade, expiry and trust state, plus the
// expiry horizon, grade mix and issuers at a glance.
import {
  CERT_GRADES,
  CERT_STATUS_LABELS,
  CERT_STATUSES,
  DAY_MS,
  formatDaysLeft,
  formatHostPort,
  GRADE_RANK,
  TLS_VERSION_LABELS,
  type CertEndpoint,
  type CertGrade,
  type CertListResponse,
  type CertStatus,
  type CertSummary,
  type TlsVersion,
} from '@shared/certs';
import { clsx } from 'clsx';
import { CalendarClock, Download, Ellipsis, Globe, Pause, Play, Plus, Radar, RefreshCw, ShieldAlert, ShieldCheck, ShieldX, Trash2, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { BulkBar, EmptyState, QueryState, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, Select } from '../../components/form';
import { LocationTag } from '../../components/location';
import { Menu } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useCertList, useDeleteEndpoints, useDiscover, useScanEndpoints } from './api';
import { AddEndpointModal, ImportModal } from './dialogs';
import { CertsHeader, CertStatusBadge, endpointName, ExpiryCell, GRADE_BAR, GradeBadge, Label, SortTH, UnownedLabel, useParam, type Sort } from './util';

const SORT_KEYS = ['name', 'grade', 'status', 'expiry', 'issuer', 'service', 'scanned'] as const;
type SortKey = (typeof SORT_KEYS)[number];
const DEFAULT_DIR: Record<SortKey, 'asc' | 'desc'> = { name: 'asc', grade: 'asc', status: 'desc', expiry: 'asc', issuer: 'asc', service: 'asc', scanned: 'desc' };
const STATUS_RANK: Record<CertStatus, number> = { ok: 0, pending: 1, warning: 2, error: 3, critical: 4 };

const EXPIRY_FILTERS = [
  { value: 'expired', label: 'Expired' },
  { value: '7', label: 'Within 7 days' },
  { value: '14', label: 'Within 14 days' },
  { value: '30', label: 'Within 30 days' },
  { value: '60', label: 'Within 60 days' },
  { value: '90', label: 'Within 90 days' },
];

function matchesExpiry(e: CertEndpoint, f: string, now: number): boolean {
  if (!f) return true;
  if (e.notAfter === null) return false;
  if (f === 'expired') return e.notAfter <= now;
  const days = Number(f);
  return e.notAfter > now && e.notAfter - now <= days * DAY_MS;
}

export default function CertInventory() {
  useDocumentTitle('Certificates');
  const list = useCertList();
  const canEdit = useCan('responder');
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const scanAll = useScanEndpoints();
  const discover = useDiscover();

  return (
    <div>
      <CertsHeader
        tab="inventory"
        actions={
          canEdit && (
            <>
              <Button size="sm" icon={<Radar />} loading={discover.isPending} onClick={() => discover.mutate()} title="Find TLS endpoints in your monitors">
                Discover
              </Button>
              <Button size="sm" icon={<RefreshCw />} loading={scanAll.isPending} onClick={() => scanAll.mutate(undefined)}>
                Rescan all
              </Button>
              <Menu
                trigger={({ toggle }) => (
                  <Button size="sm" icon={<Ellipsis />} onClick={toggle} aria-label="More actions">
                    More
                  </Button>
                )}
                items={[
                  { label: 'Import endpoints…', icon: <Upload />, onClick: () => setImporting(true) },
                  { label: 'Export CSV', icon: <Download />, onClick: () => window.open('/api/v1/certificates/export', '_self') },
                ]}
              />
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                Add endpoint
              </Button>
            </>
          )
        }
      />
      <QueryState query={list}>
        {(data) =>
          data.endpoints.length ? (
            <InventoryBody data={data} canEdit={canEdit} />
          ) : (
            <Card>
              <EmptyState
                icon={<ShieldCheck />}
                title="No certificates yet"
                description="Add the TLS endpoints you serve, import a list, or discover them from your monitors, API tests and browser tests. Opsvorn grades each one, tracks its chain and pages before anything expires."
                action={
                  canEdit && (
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                        Add endpoint
                      </Button>
                      <Button icon={<Upload />} onClick={() => setImporting(true)}>
                        Import
                      </Button>
                      <Button icon={<Radar />} loading={discover.isPending} onClick={() => discover.mutate()}>
                        Discover from monitors
                      </Button>
                    </div>
                  )
                }
              />
            </Card>
          )
        }
      </QueryState>
      <AddEndpointModal open={adding} onClose={() => setAdding(false)} />
      <ImportModal open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}

function InventoryBody({ data, canEdit }: { data: CertListResponse; canEdit: boolean }) {
  const navigate = useNavigate();
  const [query, setQuery] = useParam('q');
  const [status, setStatus] = useParam('status');
  const [grade, setGrade] = useParam('grade');
  const [issuer, setIssuer] = useParam('issuer');
  const [service, setService] = useParam('service');
  const [expiry, setExpiry] = useParam('expiry');
  const [rawSort, setSortKey] = useParam('sort', 'expiry');
  const [rawDir, setDir] = useParam('dir', '');
  const [text, setText] = useState(query);
  const debounced = useDebounced(text, 200);
  useEffect(() => {
    if (debounced.trim() !== query) setQuery(debounced.trim());
    // Only the debounced input drives the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const sortKey: SortKey = (SORT_KEYS as readonly string[]).includes(rawSort) ? (rawSort as SortKey) : 'expiry';
  const sort: Sort<SortKey> = { key: sortKey, dir: rawDir === 'asc' || rawDir === 'desc' ? rawDir : DEFAULT_DIR[sortKey] };
  const onSort = (k: SortKey) => {
    if (k === sort.key) setDir(sort.dir === 'asc' ? 'desc' : 'asc');
    else {
      setSortKey(k);
      setDir(null);
    }
  };

  const now = Date.now();
  const services = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of data.endpoints) if (e.serviceId && e.serviceName) m.set(e.serviceId, e.serviceName);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [data.endpoints]);

  const rows = useMemo(() => {
    const q = query.toLowerCase();
    const filtered = data.endpoints.filter((e) => {
      if (status === 'untrusted') {
        if (!e.enabled || !e.trustProblem) return false;
      } else if (status && e.status !== status) return false;
      if (grade && (grade === 'none' ? e.grade !== null : e.grade !== grade)) return false;
      if (issuer && e.issuer !== issuer) return false;
      if (service && (service === 'none' ? e.serviceId !== null : e.serviceId !== service)) return false;
      if (!matchesExpiry(e, expiry, now)) return false;
      if (!q) return true;
      return [e.host, e.label, e.servername, e.issuer, e.subject, e.serviceName, ...e.tags].some((v) => v?.toLowerCase().includes(q));
    });
    const val = (e: CertEndpoint): string | number | null => {
      switch (sort.key) {
        case 'name':
          return endpointName(e).toLowerCase();
        case 'grade':
          return e.grade ? -GRADE_RANK[e.grade] : null;
        case 'status':
          return STATUS_RANK[e.status];
        case 'expiry':
          return e.notAfter;
        case 'issuer':
          return e.issuer?.toLowerCase() ?? null;
        case 'service':
          return e.serviceName?.toLowerCase() ?? null;
        case 'scanned':
          return e.lastScanAt;
      }
    };
    const mul = sort.dir === 'asc' ? 1 : -1;
    return filtered.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      // Missing values always sort last.
      if (va === null || vb === null) return va === vb ? 0 : va === null ? 1 : -1;
      const c = va < vb ? -1 : va > vb ? 1 : 0;
      return c * mul || endpointName(a).localeCompare(endpointName(b));
    });
  }, [data.endpoints, query, status, grade, issuer, service, expiry, sort.key, sort.dir, now]);

  const filtering = Boolean(query || status || grade || issuer || service || expiry);
  const clearFilters = () => {
    setText('');
    setQuery(null);
    setStatus(null);
    setGrade(null);
    setIssuer(null);
    setService(null);
    setExpiry(null);
  };

  const visibleIds = rows.map((r) => r.id);
  const selectedVisible = visibleIds.filter((id) => selected.has(id));
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <>
      <SummaryStats summary={data.summary} />
      <Overview summary={data.summary} endpoints={data.endpoints} onExpiry={setExpiry} onGrade={setGrade} onIssuer={setIssuer} expiry={expiry} grade={grade} issuer={issuer} />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
          <SearchInput value={text} onChange={setText} placeholder="Search host, issuer, service, tag…" className="sm:w-auto sm:max-w-72 sm:min-w-48 sm:flex-1" />
          <Select
            inputSize="sm"
            className="w-36"
            aria-label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            placeholder="Any status"
            options={[
              ...CERT_STATUSES.map((s) => ({ value: s, label: `${CERT_STATUS_LABELS[s]} (${data.summary.byStatus[s]})` })),
              { value: 'untrusted', label: `Untrusted (${data.summary.untrusted})` },
            ]}
          />
          <Select
            inputSize="sm"
            className="w-32"
            aria-label="Grade"
            value={grade}
            onChange={(e) => setGrade(e.target.value)}
            placeholder="Any grade"
            options={[...CERT_GRADES.map((g) => ({ value: g, label: `Grade ${g}` })), { value: 'none', label: 'Not graded' }]}
          />
          <Select inputSize="sm" className="w-36" aria-label="Expiry" value={expiry} onChange={(e) => setExpiry(e.target.value)} placeholder="Any expiry" options={EXPIRY_FILTERS} />
          <Select
            inputSize="sm"
            className="w-36"
            aria-label="Issuer"
            value={issuer}
            onChange={(e) => setIssuer(e.target.value)}
            placeholder="Any issuer"
            options={data.summary.issuers.map((i) => ({ value: i.issuer, label: `${i.issuer} (${i.count})` }))}
          />
          {services.length > 0 && (
            <Select
              inputSize="sm"
              className="w-40"
              aria-label="Service"
              value={service}
              onChange={(e) => setService(e.target.value)}
              placeholder="Any service"
              options={[...services.map(([id, name]) => ({ value: id, label: name })), { value: 'none', label: 'Default service' }]}
            />
          )}
          {filtering && (
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              Clear
            </Button>
          )}
          <span className="tabular ml-auto text-xs text-zinc-500">
            {filtering ? `${rows.length} of ${data.endpoints.length}` : pluralize(data.endpoints.length, 'endpoint')}
          </span>
        </div>
        {rows.length ? (
          <Table>
            <THead>
              {canEdit && (
                <TH className="w-8">
                  <Checkbox
                    ariaLabel="Select all"
                    checked={selectedVisible.length > 0 && selectedVisible.length === visibleIds.length}
                    indeterminate={selectedVisible.length > 0 && selectedVisible.length < visibleIds.length}
                    onChange={(on) => setSelected(on ? new Set(visibleIds) : new Set())}
                  />
                </TH>
              )}
              <SortTH k="name" label="Endpoint" sort={sort} onSort={onSort} />
              <SortTH k="grade" label="Grade" sort={sort} onSort={onSort} />
              <SortTH k="status" label="Status" sort={sort} onSort={onSort} />
              <SortTH k="expiry" label="Expires" sort={sort} onSort={onSort} />
              <SortTH priority={2} k="issuer" label="Issuer" sort={sort} onSort={onSort} />
              <TH priority={3}>Protocol</TH>
              <SortTH k="service" label="Service" sort={sort} onSort={onSort} />
              <SortTH k="scanned" label="Scanned" sort={sort} onSort={onSort} className="text-right" />
            </THead>
            <tbody>
              {rows.map((e) => (
                <EndpointRow key={e.id} e={e} canEdit={canEdit} selected={selected.has(e.id)} onSelect={(on) => toggle(e.id, on)} onOpen={() => navigate(`/certificates/${e.id}`)} />
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState
            compact
            icon={<ShieldCheck />}
            title="No endpoints match these filters"
            action={
              <Button size="sm" onClick={clearFilters}>
                Clear filters
              </Button>
            }
          />
        )}
      </Card>
      {canEdit && <SelectionBar ids={selectedVisible} endpoints={data.endpoints} onClear={() => setSelected(new Set())} />}
    </>
  );
}

function EndpointRow({ e, canEdit, selected, onSelect, onOpen }: { e: CertEndpoint; canEdit: boolean; selected: boolean; onSelect: (on: boolean) => void; onOpen: () => void }) {
  const hostPort = formatHostPort(e.host, e.port);
  const note = e.trustProblem ?? (e.status === 'error' || e.status === 'pending' ? e.lastError : null) ?? e.issues[0] ?? null;
  const noteTone = e.trustProblem ? 'text-rose-300/90' : e.status === 'error' ? 'text-orange-300/90' : 'text-zinc-500';
  return (
    <TR onClick={onOpen} selected={selected} className={clsx(!e.enabled && 'opacity-60')}>
      {canEdit && (
        <TD className="w-8" onClick={(ev) => ev.stopPropagation()}>
          <Checkbox ariaLabel={`Select ${hostPort}`} checked={selected} onChange={onSelect} />
        </TD>
      )}
      <TD className="max-w-72">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-zinc-100">{endpointName(e)}</span>
          {e.source === 'monitor' && (
            <span title={e.orphaned ? 'Discovered from a monitor that was deleted' : 'Discovered from monitors'} className="shrink-0 text-zinc-600">
              <Radar className="size-3" />
            </span>
          )}
          {!e.enabled && <Badge tone="slate">Paused</Badge>}
          {e.orphaned && <Badge tone="amber">Monitor deleted</Badge>}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
          {e.label ? <span className="truncate font-mono">{hostPort}</span> : e.servername && e.servername !== e.host ? <span className="truncate font-mono">SNI {e.servername}</span> : null}
          <LocationTag id={e.scannedFrom} className="max-w-40" />
          {e.tags.slice(0, 2).map((t) => (
            <span key={t} className="shrink-0 rounded bg-zinc-800/80 px-1 py-px text-[10px] text-zinc-400">
              {t}
            </span>
          ))}
          {e.tags.length > 2 && <span className="shrink-0 text-[10px]">+{e.tags.length - 2}</span>}
        </div>
      </TD>
      <TD>
        <GradeBadge grade={e.grade} title={e.score !== null ? `Grade ${e.grade} · score ${e.score}/100` : undefined} />
      </TD>
      <TD className="max-w-72">
        <CertStatusBadge status={e.status} />
        {note && (
          <div className={clsx('mt-1 truncate text-[11px]', noteTone)} title={note}>
            {note}
          </div>
        )}
      </TD>
      <TD>
        <ExpiryCell notAfter={e.notAfter} />
      </TD>
      <TD priority={2} className="max-w-48">
        <span className="block truncate text-zinc-300" title={e.issuer ?? undefined}>
          {e.issuer ?? <span className="text-zinc-600">—</span>}
        </span>
      </TD>
      <TD priority={3} className="whitespace-nowrap text-zinc-400">{e.protocol ? (TLS_VERSION_LABELS[e.protocol as TlsVersion] ?? e.protocol) : <span className="text-zinc-600">—</span>}</TD>
      <TD className="max-w-40">
        {e.serviceName ? <span className="block truncate text-zinc-300">{e.serviceName}</span> : <UnownedLabel short className="block truncate" />}
      </TD>
      <TD className="text-right whitespace-nowrap text-zinc-500">
        {e.lastScanAt ? <span title={new Date(e.lastScanAt).toLocaleString()}>{relativeTime(e.lastScanAt)}</span> : e.enabled ? 'Queued' : '—'}
      </TD>
    </TR>
  );
}

function SelectionBar({ ids, endpoints, onClear }: { ids: string[]; endpoints: CertEndpoint[]; onClear: () => void }) {
  const scan = useScanEndpoints();
  const remove = useDeleteEndpoints(onClear);
  const setEnabled = useAction(
    async ({ ids: list, enabled }: { ids: string[]; enabled: boolean }) => {
      for (const id of list) await http.patch(`/certificates/${id}`, { enabled });
      return list.length;
    },
    { invalidate: [['certs']], success: (n, v) => `${v.enabled ? 'Resumed' : 'Paused'} ${pluralize(n, 'endpoint')}`, onSuccess: onClear },
  );
  const chosen = endpoints.filter((e) => ids.includes(e.id));
  const anyPaused = chosen.some((e) => !e.enabled);
  const discovered = chosen.filter((e) => e.source === 'monitor' && !e.orphaned).length;
  return (
    <BulkBar count={ids.length} onClear={onClear}>
      <Button size="sm" icon={<RefreshCw />} loading={scan.isPending} onClick={() => scan.mutate(ids)}>
        Rescan
      </Button>
      <Button size="sm" icon={anyPaused ? <Play /> : <Pause />} loading={setEnabled.isPending} onClick={() => setEnabled.mutate({ ids, enabled: anyPaused })}>
        {anyPaused ? 'Resume' : 'Pause'}
      </Button>
      <Button
        size="sm"
        variant="danger"
        icon={<Trash2 />}
        loading={remove.isPending}
        onClick={async () => {
          const ok = await confirmDialog({
            title: `Remove ${pluralize(ids.length, 'endpoint')}?`,
            message:
              discovered > 0
                ? `Their alerts are resolved and history deleted. ${pluralize(discovered, 'endpoint')} discovered from monitors will be ignored by discovery from now on.`
                : 'Their alerts are resolved and their scan history deleted.',
            confirmLabel: 'Remove',
            danger: true,
          });
          if (ok) remove.mutate(ids);
        }}
      >
        Remove
      </Button>
    </BulkBar>
  );
}

// ------------------------------------------------------------------------------------ summary

function SummaryStats({ summary: s }: { summary: CertSummary }) {
  const domainsDue = s.domains.expired + s.domains.expiring30;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Stat
        label="Expired"
        value={s.expired}
        tone={s.expired ? 'rose' : 'emerald'}
        icon={<ShieldX />}
        sub={s.expired ? 'Clients reject these' : 'Nothing expired'}
        to={s.expired ? '?expiry=expired' : undefined}
      />
      <Stat label="Due in 7 days" value={s.expiring7} tone={s.expiring7 ? 'rose' : 'neutral'} icon={<CalendarClock />} sub="Paging range" to={s.expiring7 ? '?expiry=7' : undefined} />
      <Stat
        label="Due in 30 days"
        value={s.expiring30}
        tone={s.expiring30 ? 'amber' : 'neutral'}
        icon={<CalendarClock />}
        sub={s.expiring30 ? 'Renew soon' : 'Nothing due this month'}
        to={s.expiring30 ? '?expiry=30' : undefined}
      />
      <Stat
        label="Trust failures"
        value={s.untrusted}
        tone={s.untrusted ? 'rose' : 'emerald'}
        icon={<ShieldAlert />}
        sub={s.untrusted ? 'Fail validation' : 'Every chain validates'}
        to={s.untrusted ? '?status=untrusted' : undefined}
      />
      <Stat
        label="Next expiry"
        value={s.nextExpiry ? formatDaysLeft(s.nextExpiry.notAfter).replace(' left', '') : '—'}
        tone={s.nextExpiry && s.nextExpiry.notAfter - Date.now() <= 7 * DAY_MS ? 'rose' : s.nextExpiry && s.nextExpiry.notAfter - Date.now() <= 30 * DAY_MS ? 'amber' : 'neutral'}
        icon={<CalendarClock />}
        sub={s.nextExpiry ? formatHostPort(s.nextExpiry.host, s.nextExpiry.port) : 'No certificates scanned yet'}
        to={s.nextExpiry ? `/certificates/${s.nextExpiry.id}` : undefined}
      />
      <Stat
        label="Domains expiring"
        value={domainsDue}
        tone={s.domains.expired ? 'rose' : domainsDue ? 'amber' : 'neutral'}
        icon={<Globe />}
        sub={`${pluralize(s.domains.total, 'domain')} tracked${s.domains.errors ? ` · ${s.domains.errors} lookup errors` : ''}`}
        to="/certificates/domains"
      />
    </div>
  );
}

const HORIZON: Array<{ key: string; label: string; min: number; max: number; tone: string; filter: string }> = [
  { key: 'expired', label: 'Expired', min: -Infinity, max: 0, tone: 'bg-rose-500', filter: 'expired' },
  { key: '7', label: '≤ 7d', min: 0, max: 7, tone: 'bg-rose-400/80', filter: '7' },
  { key: '14', label: '8–14d', min: 7, max: 14, tone: 'bg-amber-400/80', filter: '14' },
  { key: '30', label: '15–30d', min: 14, max: 30, tone: 'bg-amber-300/70', filter: '30' },
  { key: '60', label: '31–60d', min: 30, max: 60, tone: 'bg-emerald-400/60', filter: '60' },
  { key: '90', label: '61–90d', min: 60, max: 90, tone: 'bg-emerald-400/60', filter: '90' },
  { key: 'later', label: '> 90d', min: 90, max: Infinity, tone: 'bg-emerald-500/50', filter: '' },
];

function Overview({
  summary,
  endpoints,
  expiry,
  grade,
  issuer,
  onExpiry,
  onGrade,
  onIssuer,
}: {
  summary: CertSummary;
  endpoints: CertEndpoint[];
  expiry: string;
  grade: string;
  issuer: string;
  onExpiry: (v: string | null) => void;
  onGrade: (v: string | null) => void;
  onIssuer: (v: string | null) => void;
}) {
  const now = Date.now();
  const buckets = HORIZON.map((b) => ({
    ...b,
    count: endpoints.filter((e) => {
      if (!e.enabled || e.notAfter === null) return false;
      const d = (e.notAfter - now) / DAY_MS;
      return d > b.min && d <= b.max;
    }).length,
  }));
  const peak = Math.max(1, ...buckets.map((b) => b.count));
  const graded = CERT_GRADES.reduce((n, g) => n + summary.byGrade[g], 0);
  const topIssuers = summary.issuers.slice(0, 5);
  const issuerPeak = Math.max(1, ...topIssuers.map((i) => i.count));

  return (
    <Card className="mb-4 grid grid-cols-1 divide-y divide-zinc-800/70 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
      <div className="p-4">
        <Label>Expiry horizon</Label>
        <div className="mt-3 flex h-28 items-end gap-2">
          {buckets.map((b) => {
            const active = b.filter !== '' && expiry === b.filter;
            return (
              <button
                key={b.key}
                type="button"
                disabled={!b.count || !b.filter}
                onClick={() => onExpiry(active ? null : b.filter)}
                title={`${pluralize(b.count, 'certificate')} ${b.key === 'expired' ? 'expired' : `expiring ${b.label}`}`}
                className={clsx('group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1', b.count && b.filter ? 'cursor-pointer' : 'cursor-default')}
              >
                <span className={clsx('tabular text-[11px]', b.count ? 'text-zinc-300' : 'text-zinc-600')}>{b.count}</span>
                <span
                  className={clsx('w-full rounded-t-sm transition-opacity', b.count ? b.tone : 'bg-zinc-800', active && 'ring-2 ring-accent-400', b.count && b.filter && 'group-hover:opacity-80')}
                  style={{ height: `${Math.max(3, (b.count / peak) * 76)}px` }}
                />
              </button>
            );
          })}
        </div>
        <div className="mt-1.5 flex gap-2">
          {buckets.map((b) => (
            <span key={b.key} className="min-w-0 flex-1 truncate text-center text-[10px] text-zinc-500">
              {b.label}
            </span>
          ))}
        </div>
      </div>
      <div className="p-4">
        <div className="flex items-center justify-between">
          <Label>Grades</Label>
          <span className="tabular text-[11px] text-zinc-500">{graded} graded</span>
        </div>
        <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-zinc-800">
          {CERT_GRADES.map((g) =>
            summary.byGrade[g] ? <div key={g} className={GRADE_BAR[g]} style={{ width: `${(summary.byGrade[g] / Math.max(1, graded)) * 100}%` }} title={`${g}: ${summary.byGrade[g]}`} /> : null,
          )}
        </div>
        <div className="mt-3 grid grid-cols-3 gap-1.5">
          {CERT_GRADES.map((g) => (
            <button
              key={g}
              type="button"
              disabled={!summary.byGrade[g]}
              onClick={() => onGrade(grade === g ? null : g)}
              className={clsx(
                'flex items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors',
                summary.byGrade[g] ? 'cursor-pointer hover:bg-zinc-800/60' : 'cursor-default opacity-50',
                grade === g && 'bg-zinc-800/80 ring-1 ring-zinc-700',
              )}
            >
              <GradeBadge grade={g as CertGrade} size="sm" />
              <span className="tabular text-xs text-zinc-300">{summary.byGrade[g]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="p-4">
        <Label>Issuers</Label>
        {topIssuers.length ? (
          <div className="mt-3 flex flex-col gap-1">
            {topIssuers.map((i) => (
              <button
                key={i.issuer}
                type="button"
                onClick={() => onIssuer(issuer === i.issuer ? null : i.issuer)}
                className={clsx('group relative flex cursor-pointer items-center justify-between gap-2 overflow-hidden rounded-md px-2 py-1 text-left', issuer === i.issuer && 'ring-1 ring-zinc-700')}
              >
                <span className="absolute inset-y-0 left-0 rounded-md bg-accent-500/10 group-hover:bg-accent-500/15" style={{ width: `${(i.count / issuerPeak) * 100}%` }} />
                <span className="relative truncate text-xs text-zinc-300">{i.issuer}</span>
                <span className="tabular relative text-xs text-zinc-400">{i.count}</span>
              </button>
            ))}
            {summary.issuers.length > topIssuers.length && <span className="px-2 text-[11px] text-zinc-500">+{summary.issuers.length - topIssuers.length} more</span>}
          </div>
        ) : (
          <p className="mt-3 text-xs text-zinc-500">Issuers appear after the first scans.</p>
        )}
      </div>
    </Card>
  );
}
