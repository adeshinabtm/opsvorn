import { clsx } from 'clsx';
import {
  Activity,
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  FileUp,
  Pencil,
  Play,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatMs, formatPct, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useLocations, useMonitors } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { ImportResult, MonitorListItem, MonitorStatus, MonitorType } from '../../lib/types';
import { BulkBar, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { MONITOR_TYPE_GROUPS, MONITOR_TYPE_META, MonitorTypeIcon, ResultStrip, STATUS_META, StatusDot, uptimeColor } from '../../components/status';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ManagedByCodeBadge } from '../../components/ManagedByCode';
import { formatMonitorValue, isTelemetryMonitorType, type GroupStatus } from '@shared/monitorquery';
import { GROUP_STATUS_META } from './query/parts';
import { monitorDetection } from './query/TelemetryDetail';
import { KumaImportSummary } from './KumaImport';
import { downloadText, monitorTarget } from './util';

type StatusFilter = 'all' | MonitorStatus;
const STATUS_FILTERS: MonitorStatus[] = ['down', 'degraded', 'up', 'maintenance', 'paused', 'pending'];

/** The type filter also takes a whole group: "synthetic" or "telemetry". */
const TYPE_KINDS = ['synthetic', 'telemetry'] as const;

function matchesType(m: MonitorListItem, type: string): boolean {
  if (!type) return true;
  if (type === 'telemetry') return isTelemetryMonitorType(m.type);
  if (type === 'synthetic') return !isTelemetryMonitorType(m.type);
  return m.type === type;
}

type LastEvaluation = { value: number | null; unit: string | null; level: GroupStatus; waitMs?: number };
const lastEvaluationOf = (m: MonitorListItem) => (m as MonitorListItem & { lastEvaluation?: LastEvaluation | null }).lastEvaluation ?? null;

const SOURCE_LABELS: Record<string, string> = { metric: 'Metrics', log: 'Logs', apm: 'Traces', event: 'Events', error_tracking: 'Errors', composite: 'Monitors' };

/** A telemetry monitor's latest evaluated value, in place of a latency. */
function LastValue({ m }: { m: MonitorListItem }) {
  const e = lastEvaluationOf(m);
  if (!e) return <span className="text-zinc-600">—</span>;
  const tone = e.level === 'ok' ? 'text-zinc-300' : GROUP_STATUS_META[e.level].text;
  const title = e.waitMs ? `Last evaluation waited ${formatMs(e.waitMs)} for a database connection` : undefined;
  if (m.type === 'composite') return <span className={tone} title={title}>{e.level === 'alert' ? 'Condition met' : 'Not met'}</span>;
  if (m.type === 'error_tracking')
    return e.value === null ? <span className="text-zinc-500" title={title}>No issues</span> : <span className={tone} title={title}>{`${e.value.toLocaleString()} ${e.value === 1 ? 'error' : 'errors'}`}</span>;
  return <span className={tone} title={title}>{formatMonitorValue(e.value, monitorDetection(m), e.unit)}</span>;
}

function ImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [yaml, setYaml] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dry = useAction((text: string) => api.importMonitors(text, true), { onSuccess: (r) => setPreview(r) });
  const apply = useAction((text: string) => api.importMonitors(text, false), {
    invalidate: ['monitors', 'overview'],
    onSuccess: (r) => {
      if (r.applied) {
        toast.success('Monitors imported', { description: `${r.create.length} created, ${r.update.length} updated` });
        close();
      } else setPreview(r);
    },
  });
  const close = () => {
    setYaml('');
    setPreview(null);
    onClose();
  };
  const canApply = preview && !preview.errors.length && preview.create.length + preview.update.length > 0;
  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<Upload />}
      title="Import monitors"
      description="Paste or upload an Opsvorn YAML export or an Uptime Kuma JSON backup. Monitors are matched by name: existing ones are updated, new ones are created. Services, channels and dependencies are referenced by name."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button onClick={() => dry.mutate(yaml)} loading={dry.isPending} disabled={!yaml.trim()}>
            Preview
          </Button>
          <Button variant="primary" onClick={() => apply.mutate(yaml)} loading={apply.isPending} disabled={!canApply}>
            Import
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className="text-xs text-zinc-500">
            YAML with a top-level <code className="text-zinc-300">monitors:</code> list, or a Kuma backup (Settings → Backup → Export)
          </span>
          <Button size="xs" variant="ghost" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
            Upload file
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".yaml,.yml,.json,text/yaml,application/yaml,application/json"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setYaml(await f.text());
              setPreview(null);
              e.target.value = '';
            }}
          />
        </div>
        <Textarea
          mono
          rows={14}
          value={yaml}
          onChange={(e) => {
            setYaml(e.target.value);
            setPreview(null);
          }}
          placeholder={'version: 1\nmonitors:\n  - name: Marketing site\n    type: http\n    intervalSeconds: 60\n    config:\n      url: https://example.com'}
        />
        {preview && (
          <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-xs">
            <div className="flex flex-wrap gap-2">
              <Badge tone="emerald">{preview.create.length} to create</Badge>
              <Badge tone="sky">{preview.update.length} to update</Badge>
              {preview.errors.length > 0 && <Badge tone="rose">{pluralize(preview.errors.length, 'error')}</Badge>}
              {preview.kuma && <Badge tone="violet">Uptime Kuma{preview.kuma.version ? ` ${preview.kuma.version}` : ''} backup</Badge>}
            </div>
            {preview.kuma && <KumaImportSummary summary={preview.kuma} updates={preview.update} />}
            {!preview.kuma && preview.create.length > 0 && (
              <div className="text-zinc-400">
                <span className="text-zinc-500">Create:</span> {preview.create.join(', ')}
              </div>
            )}
            {!preview.kuma && preview.update.length > 0 && (
              <div className="text-zinc-400">
                <span className="text-zinc-500">Update:</span> {preview.update.join(', ')}
              </div>
            )}
            {preview.errors.map((e, i) => (
              <div key={i} className="text-rose-300">
                <span className="font-medium">{e.name}:</span> {e.error}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default function MonitorList() {
  useDocumentTitle('Monitors');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const query = useMonitors();
  const locations = useLocations();
  const [params, setParams] = useSearchParams();
  const status = (params.get('status') as StatusFilter) || 'all';
  const type = params.get('type') ?? '';
  const tag = params.get('tag') ?? '';
  const [search, setSearch] = useState(params.get('q') ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [importOpen, setImportOpen] = useState(false);

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  const monitors = useMemo(() => query.data ?? [], [query.data]);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: monitors.length };
    for (const m of monitors) c[m.status] = (c[m.status] ?? 0) + 1;
    return c;
  }, [monitors]);
  const allTags = useMemo(() => [...new Set(monitors.flatMap((m) => m.tags))].sort(), [monitors]);
  const usedTypes = useMemo(() => [...new Set(monitors.map((m) => m.type))], [monitors]);
  const locationNames = useMemo(() => new Map((locations.data ?? []).map((l) => [l.id, l.name])), [locations.data]);
  const localLocation = locations.data?.find((l) => l.local);

  const nameOf = useMemo(() => {
    const names = new Map(monitors.map((m) => [m.id, m.name]));
    return (id: string) => names.get(id);
  }, [monitors]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return monitors.filter((m) => {
      if (status !== 'all' && m.status !== status) return false;
      if (!matchesType(m, type)) return false;
      if (tag && !m.tags.includes(tag)) return false;
      if (q) {
        const hay = `${m.name} ${m.description} ${monitorTarget(m, nameOf)} ${m.tags.join(' ')} ${m.serviceName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [monitors, status, type, tag, search]);

  const hasTelemetry = filtered.some((m) => isTelemetryMonitorType(m.type));
  const onlyTelemetry = hasTelemetry && filtered.every((m) => isTelemetryMonitorType(m.type));
  const valueHeader = !hasTelemetry ? 'Latency' : onlyTelemetry ? 'Value' : 'Latency / value';
  const uptimeHeader = !hasTelemetry ? 'Uptime 24h' : onlyTelemetry ? 'OK 24h' : 'Uptime / OK 24h';
  const sourceHeader = !hasTelemetry ? 'Locations' : onlyTelemetry ? 'Source' : 'Locations / source';

  const selectedIds = [...selected].filter((id) => monitors.some((m) => m.id === id));
  const allSelected = filtered.length > 0 && filtered.every((m) => selected.has(m.id));
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const bulk = useAction(({ ids, action }: { ids: string[]; action: 'pause' | 'resume' | 'delete' | 'run' }) => api.bulkMonitors(ids, action), {
    invalidate: ['monitors', 'overview', 'monitor'],
    success: (r, v) =>
      v.action === 'run' ? `Queued ${pluralize(r.affected, 'check')}` : `${titleFor(v.action)} ${pluralize(r.affected, 'monitor')}`,
    onSuccess: (_r, v) => v.action === 'delete' && setSelected(new Set()),
  });
  const single = useAction(
    ({ id, action }: { id: string; action: 'pause' | 'resume' | 'run' }): Promise<unknown> =>
      action === 'pause' ? api.pauseMonitor(id) : action === 'resume' ? api.resumeMonitor(id) : api.runMonitor(id),
    {
    invalidate: ['monitors', 'overview', 'monitor'],
    success: (_r, v) => (v.action === 'run' ? 'Check queued' : v.action === 'pause' ? 'Monitor paused' : 'Monitor resumed'),
  });
  const remove = useAction((id: string) => api.deleteMonitor(id), { invalidate: ['monitors', 'overview'], success: 'Monitor deleted' });

  const exportYaml = async (ids?: string[]) => {
    try {
      const text = await api.exportMonitors(ids);
      downloadText('opsvorn-monitors.yaml', text, 'application/yaml');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const confirmBulkDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${pluralize(selectedIds.length, 'monitor')}?`,
      message: 'Their check history, events and SLO data will be permanently removed. Open alerts stay in place.',
      confirmLabel: 'Delete',
      danger: true,
      typeToConfirm: selectedIds.length > 3 ? 'delete' : undefined,
    });
    if (ok) bulk.mutate({ ids: selectedIds, action: 'delete' });
  };

  const rowMenu = (m: MonitorListItem) => {
    const items: MenuItem[] = [{ label: 'Open', icon: <Activity />, href: `/monitors/${m.id}` }];
    if (canEdit) {
      items.push({ label: 'Edit', icon: <Pencil />, href: `/monitors/${m.id}/edit` });
      items.push({ label: 'Duplicate', icon: <Copy />, href: `/monitors/new?clone=${m.id}` });
      if (m.type !== 'heartbeat' && m.enabled)
        items.push({ label: isTelemetryMonitorType(m.type) ? 'Evaluate now' : 'Run now', icon: <Play />, onClick: () => single.mutate({ id: m.id, action: 'run' }) });
      items.push(
        m.enabled
          ? { label: 'Pause', icon: <CirclePause />, onClick: () => single.mutate({ id: m.id, action: 'pause' }) }
          : { label: 'Resume', icon: <CirclePlay />, onClick: () => single.mutate({ id: m.id, action: 'resume' }) },
      );
    }
    items.push({ label: 'Export YAML', icon: <Download />, onClick: () => void exportYaml([m.id]) });
    if (canEdit) {
      items.push('divider', {
        label: 'Delete',
        icon: <Trash2 />,
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Delete “${m.name}”?`,
            message: 'Check history and events for this monitor will be permanently removed.',
            confirmLabel: 'Delete',
            danger: true,
          });
          if (ok) remove.mutate(m.id);
        },
      });
    }
    return (
      <Menu
        trigger={({ toggle: t }) => (
          <IconButton
            label="Monitor actions"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              t();
            }}
          >
            <EllipsisVertical />
          </IconButton>
        )}
        items={items}
      />
    );
  };

  const header = (
    <PageHeader
      title="Monitors"
      description="Synthetic checks from your locations and query monitors over your metrics, logs, traces and errors."
      actions={
        <>
          {canEdit && (
            <Button icon={<Upload />} onClick={() => setImportOpen(true)}>
              Import
            </Button>
          )}
          <Button icon={<Download />} onClick={() => void exportYaml()} disabled={!monitors.length}>
            Export
          </Button>
          {canEdit && (
            <ButtonLink to="/monitors/new" variant="primary" icon={<Plus />}>
              Create monitor
            </ButtonLink>
          )}
        </>
      }
    />
  );

  return (
    <>
      {header}
      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} />
      {query.isLoading ? (
        <LoadingState />
      ) : query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : monitors.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Activity />}
            title="No monitors yet"
            description="Monitors check your websites, APIs, servers and cron jobs from one or more locations and alert you when something breaks."
            action={
              canEdit && (
                <>
                  <ButtonLink to="/monitors/new" variant="primary" icon={<Plus />}>
                    Create monitor
                  </ButtonLink>
                  <Button icon={<Upload />} onClick={() => setImportOpen(true)}>
                    Import
                  </Button>
                </>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
            <SegmentedControl<StatusFilter>
              value={status}
              onChange={(v) => setParam('status', v)}
              options={[
                { value: 'all', label: 'All', count: counts.all },
                ...STATUS_FILTERS.filter((s) => counts[s] || s === status).map((s) => ({
                  value: s as StatusFilter,
                  label: STATUS_META[s].label,
                  count: counts[s] ?? 0,
                  icon: <span className={clsx('size-1.5 rounded-full', STATUS_META[s].dot)} />,
                })),
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                value={search}
                onChange={(v) => {
                  setSearch(v);
                  setParam('q', v);
                }}
                placeholder="Search monitors…"
                className="w-full sm:w-60"
              />
              <Select inputSize="md" value={type} onChange={(e) => setParam('type', e.target.value)} placeholder="All types" className="w-40" aria-label="Monitor type">
                {MONITOR_TYPE_GROUPS.map((g, i) => {
                  const used = g.types.filter((t) => usedTypes.includes(t));
                  if (!used.length) return null;
                  return (
                    <optgroup key={g.label} label={g.label}>
                      {used.length > 1 && <option value={TYPE_KINDS[i]}>All {i === 0 ? 'synthetics' : 'telemetry'}</option>}
                      {used.map((t) => (
                        <option key={t} value={t}>
                          {MONITOR_TYPE_META[t].label}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </Select>
              {allTags.length > 0 && (
                <Select
                  value={tag}
                  onChange={(e) => setParam('tag', e.target.value)}
                  placeholder="All tags"
                  aria-label="Monitor tag"
                  options={allTags.map((t) => ({ value: t, label: `#${t}` }))}
                  className="w-36"
                />
              )}
            </div>
          </div>

          <Card>
            {filtered.length === 0 ? (
              <EmptyState
                compact
                title="No monitors match your filters"
                description="Try a different search, status or tag."
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      setSearch('');
                      setParams(new URLSearchParams(), { replace: true });
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Table>
                <THead>
                  {canEdit && (
                    <TH className="w-8">
                      <Checkbox
                        ariaLabel="Select all"
                        checked={allSelected}
                        indeterminate={!allSelected && filtered.some((m) => selected.has(m.id))}
                        onChange={(v) => setSelected(v ? new Set(filtered.map((m) => m.id)) : new Set())}
                      />
                    </TH>
                  )}
                  <TH>Monitor</TH>
                  <TH priority={2} className="hidden md:table-cell">Type</TH>
                  <TH className="hidden xl:table-cell">Last 24h</TH>
                  <TH className="hidden text-right sm:table-cell">{uptimeHeader}</TH>
                  <TH className="hidden text-right sm:table-cell">{valueHeader}</TH>
                  <TH priority={3} className="hidden lg:table-cell">{sourceHeader}</TH>
                  <TH priority={2} className="hidden md:table-cell">Checked</TH>
                  <TH className="w-10" />
                </THead>
                <tbody>
                  {filtered.map((m) => (
                    <TR key={m.id} onClick={() => navigate(`/monitors/${m.id}`)} selected={selected.has(m.id)}>
                      {canEdit && (
                        <TD onClick={(e) => e.stopPropagation()}>
                          <Checkbox ariaLabel={`Select ${m.name}`} checked={selected.has(m.id)} onChange={() => toggle(m.id)} />
                        </TD>
                      )}
                      <TD className="w-full max-w-0 sm:min-w-80">
                        <div className="flex items-center gap-3">
                          <StatusDot status={m.status} />
                          <div className="min-w-0">
                            <div className="flex min-w-0 items-center gap-2">
                              <Link
                                to={`/monitors/${m.id}`}
                                onClick={(e) => e.stopPropagation()}
                                className={clsx('min-w-0 truncate font-medium hover:underline', m.enabled ? 'text-zinc-100' : 'text-zinc-400')}
                              >
                                {m.name}
                              </Link>
                              <ManagedByCodeBadge kind="Monitor" id={m.id} />
                              {m.tags.length > 0 && (
                                // Tags give way before the name does and fade out where they overflow.
                                <span className="hidden min-w-0 shrink-[100] items-center gap-1 overflow-hidden [mask-image:linear-gradient(to_right,black_80%,transparent)] sm:flex">
                                  {m.tags.slice(0, 3).map((t) => (
                                    <button
                                      key={t}
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setParam('tag', t);
                                      }}
                                      className="shrink-0 cursor-pointer rounded bg-zinc-800/80 px-1.5 py-px text-[10px] text-zinc-400 hover:text-zinc-100"
                                    >
                                      #{t}
                                    </button>
                                  ))}
                                </span>
                              )}
                            </div>
                            <div className="truncate text-xs text-zinc-500">
                              {m.uptime24h !== null && (
                                <span className={clsx('tabular mr-2 sm:hidden', uptimeColor(m.uptime24h))}>{formatPct(m.uptime24h, m.uptime24h === 100 ? 0 : 2)}</span>
                              )}
                              {monitorTarget(m, nameOf)}
                              {m.lastMessage && m.status !== 'paused' && (m.status !== 'up' || isTelemetryMonitorType(m.type)) ? (
                                <span className={clsx('ml-2', m.status === 'up' ? 'text-zinc-500' : STATUS_META[m.status]?.text)}>· {m.lastMessage}</span>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      </TD>
                      <TD priority={2} className="hidden md:table-cell">
                        <span className="flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-400">
                          <MonitorTypeIcon type={m.type as MonitorType} className="size-3.5" />
                          {MONITOR_TYPE_META[m.type]?.label}
                        </span>
                      </TD>
                      <TD className="hidden xl:table-cell">
                        <ResultStrip points={m.recent} slots={40} />
                      </TD>
                      <TD className={clsx('tabular hidden text-right whitespace-nowrap sm:table-cell', uptimeColor(m.uptime24h))}>
                        {m.uptime24h === null ? '—' : formatPct(m.uptime24h, m.uptime24h === 100 ? 0 : 2)}
                      </TD>
                      <TD className="tabular hidden text-right whitespace-nowrap text-zinc-300 sm:table-cell">
                        {isTelemetryMonitorType(m.type) ? <LastValue m={m} /> : m.type === 'heartbeat' ? '—' : formatMs(m.lastLatencyMs)}
                      </TD>
                      <TD priority={3} className="hidden lg:table-cell">
                        {m.type === 'heartbeat' ? (
                          <span className="text-xs text-zinc-600">Push</span>
                        ) : isTelemetryMonitorType(m.type) ? (
                          <span className="text-xs text-zinc-600">{SOURCE_LABELS[m.type]}</span>
                        ) : (
                          <div className="flex max-w-48 flex-wrap gap-1">
                            {(m.locations.length ? m.locations : [localLocation?.id ?? 'local']).slice(0, 3).map((l) => (
                              <Badge key={l} tone="neutral">
                                {locationNames.get(l) ?? l}
                              </Badge>
                            ))}
                            {m.locations.length > 3 && <Badge tone="neutral">+{m.locations.length - 3}</Badge>}
                          </div>
                        )}
                      </TD>
                      <TD priority={2} className="hidden text-xs text-zinc-500 md:table-cell">
                        <RelativeTime value={m.type === 'heartbeat' ? m.lastHeartbeatAt : m.lastCheckAt} fallback="Never" />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>{rowMenu(m)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
          <div className="mt-2 px-1 text-xs text-zinc-600">
            Showing {filtered.length} of {pluralize(monitors.length, 'monitor')}
          </div>
          {canEdit && (
            <BulkBar count={selectedIds.length} onClear={() => setSelected(new Set())}>
              <Button size="sm" icon={<Play />} onClick={() => bulk.mutate({ ids: selectedIds, action: 'run' })} disabled={bulk.isPending}>
                Run now
              </Button>
              <Button size="sm" icon={<CirclePause />} onClick={() => bulk.mutate({ ids: selectedIds, action: 'pause' })} disabled={bulk.isPending}>
                Pause
              </Button>
              <Button size="sm" icon={<CirclePlay />} onClick={() => bulk.mutate({ ids: selectedIds, action: 'resume' })} disabled={bulk.isPending}>
                Resume
              </Button>
              <Button size="sm" icon={<Download />} onClick={() => void exportYaml(selectedIds)}>
                Export
              </Button>
              <Button size="sm" variant="danger" icon={<Trash2 />} onClick={() => void confirmBulkDelete()} disabled={bulk.isPending}>
                Delete
              </Button>
            </BulkBar>
          )}
        </>
      )}
    </>
  );
}

function titleFor(action: string) {
  return action === 'pause' ? 'Paused' : action === 'resume' ? 'Resumed' : action === 'delete' ? 'Deleted' : 'Updated';
}
