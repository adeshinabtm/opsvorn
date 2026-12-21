// Scheduled reports: a saved query run on a cron schedule and delivered to notification channels
// (Slack, email, webhooks…) as a table or CSV.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { CalendarClock, CircleCheck, CircleX, History, MinusCircle, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, formatMs, pluralize, timezones } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { explorerErrorText, KEY, useReportRuns, useReports, useSavedQueries, type Report } from './api';
import { CRON_PRESETS, describeCron, minutesText, ParamInputs, rangeOptions, useOwnerName, useRouteDraft } from './forms';
import { ExplorerHeader, StatusBadge, useParam } from './shared';
import { detectParams } from './sqlText';

export interface ReportDraft {
  queryId: string;
  name: string;
}

type RunResult = { status: string; rowCount: number; elapsedMs: number; error: string | null };

export default function Reports() {
  useDocumentTitle('Scheduled reports');
  const canWrite = useCan('responder');
  const reports = useReports();
  const queries = useSavedQueries();
  const channels = useChannels();
  const ownerName = useOwnerName();
  const draft = useRouteDraft<ReportDraft>('reportDraft');
  const [form, setForm] = useState<{ report: Report | null; draft: ReportDraft | null } | null>(draft ? { report: null, draft } : null);
  const [runsFor, setRunsFor] = useState<Report | null>(null);
  const [search, setSearch] = useParam('search');

  const queryName = useMemo(() => new Map((queries.data ?? []).map((q) => [q.id, q.name])), [queries.data]);
  const channelName = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.name])), [channels.data]);
  const all = reports.data ?? [];
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return all.filter((r) => !needle || `${r.name}\n${queryName.get(r.queryId) ?? ''}`.toLowerCase().includes(needle));
  }, [all, search, queryName]);

  const toggle = useAction((r: Report) => http.patch<Report>(`/explorer/reports/${r.id}`, { enabled: !r.enabled }), {
    invalidate: [[KEY, 'reports']],
    success: (r) => `${r.name} ${r.enabled ? 'resumed' : 'paused'}`,
  });
  const run = useAction((r: Report) => http.post<RunResult>(`/explorer/reports/${r.id}/run`), {
    invalidate: [[KEY, 'reports']],
    silent: true,
    onSuccess: (out, r) => {
      if (out.status === 'ok') toast.success(`${r.name}: ${pluralize(out.rowCount, 'row')} delivered in ${formatMs(out.elapsedMs)}`);
      else toast.error(`${r.name}: ${out.error ?? out.status}`);
    },
    onError: (err) => toast.error(explorerErrorText(err)),
  });
  const remove = useAction((r: Report) => http.del(`/explorer/reports/${r.id}`), { invalidate: [[KEY, 'reports']], success: (_, r) => `Deleted ${r.name}` });
  const askRemove = async (r: Report) => {
    if (await confirmDialog({ title: `Delete ${r.name}?`, message: 'The schedule and its run history are deleted. The saved query stays.', confirmLabel: 'Delete', danger: true }))
      remove.mutate(r);
  };

  return (
    <div>
      <ExplorerHeader
        tab="reports"
        actions={
          canWrite && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setForm({ report: null, draft: null })}>
              New report
            </Button>
          )
        }
      />
      {all.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search reports…" className="w-full sm:w-80" />
        </div>
      )}
      <Card>
        {reports.isLoading ? (
          <LoadingState />
        ) : !rows.length ? (
          <EmptyState
            icon={<CalendarClock />}
            title={all.length ? 'No reports match' : 'No scheduled reports yet'}
            description={
              all.length
                ? 'Try another search.'
                : 'Send the result of a saved query to Slack, email or a webhook on a schedule: a weekly error budget review, the daily top customers by latency, last month’s LLM spend.'
            }
            action={
              canWrite &&
              !all.length && (
                <Button variant="primary" icon={<Plus />} onClick={() => setForm({ report: null, draft: null })}>
                  New report
                </Button>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Report</TH>
              <TH>Schedule</TH>
              <TH>Delivery</TH>
              <TH>Last run</TH>
              <TH>Next run</TH>
              <TH>On</TH>
              <TH className="w-px" />
            </THead>
            <tbody>
              {rows.map((r) => {
                const running = run.isPending && run.variables?.id === r.id;
                return (
                  <TR key={r.id}>
                    <TD className="max-w-[20rem]">
                      <div className="truncate font-medium text-zinc-100">{r.name}</div>
                      <div className="truncate text-xs text-zinc-500">
                        <Link to={`/explorer?q=${r.queryId}`} className="hover:text-zinc-200 hover:underline">
                          {queryName.get(r.queryId) ?? 'Saved query'}
                        </Link>{' '}
                        · {ownerName(r.ownerId)}
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap">
                      <div className="text-zinc-200">{describeCron(r.cron)}</div>
                      <div className="text-xs text-zinc-500">
                        {r.timezone} · last {minutesText(r.rangeMinutes)}
                      </div>
                    </TD>
                    <TD className="max-w-[16rem]">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone={r.format === 'csv' ? 'sky' : 'neutral'}>{r.format === 'csv' ? 'CSV' : 'Table'}</Badge>
                        {r.channelIds.length ? (
                          r.channelIds.slice(0, 3).map((id) => <Badge key={id}>{channelName.get(id) ?? 'Channel'}</Badge>)
                        ) : (
                          <span className="text-xs text-amber-300/80">No channels</span>
                        )}
                        {r.channelIds.length > 3 && <span className="text-xs text-zinc-500">+{r.channelIds.length - 3}</span>}
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap">
                      {r.lastRunAt ? (
                        <div className="flex items-center gap-2">
                          <StatusBadge status={r.lastStatus ?? 'pending'} title={r.lastError ?? undefined} />
                          <span className="text-xs text-zinc-400">
                            <RelativeTime value={r.lastRunAt} />
                          </span>
                        </div>
                      ) : (
                        <span className="text-xs text-zinc-500">Never</span>
                      )}
                    </TD>
                    <TD className="whitespace-nowrap text-xs text-zinc-400">{r.enabled && r.nextRunAt ? <RelativeTime value={r.nextRunAt} /> : <span className="text-zinc-500">Paused</span>}</TD>
                    <TD>
                      <Toggle size="sm" checked={r.enabled} disabled={!canWrite || !r.canEdit || toggle.isPending} onChange={() => toggle.mutate(r)} label={<span className="sr-only">Enabled</span>} />
                    </TD>
                    <TD>
                      <div className="flex items-center justify-end gap-0.5">
                        {canWrite && r.canEdit && (
                          <Button size="xs" variant="ghost" icon={<Play />} loading={running} disabled={run.isPending} onClick={() => run.mutate(r)}>
                            Run now
                          </Button>
                        )}
                        <IconButton label="Run history" size="sm" onClick={() => setRunsFor(r)}>
                          <History />
                        </IconButton>
                        {canWrite && r.canEdit && (
                          <IconButton label="Edit" size="sm" onClick={() => setForm({ report: r, draft: null })}>
                            <Pencil />
                          </IconButton>
                        )}
                        {canWrite && r.canEdit && (
                          <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void askRemove(r)}>
                            <Trash2 />
                          </IconButton>
                        )}
                      </div>
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <ReportForm open={Boolean(form)} onClose={() => setForm(null)} report={form?.report ?? null} draft={form?.draft ?? null} />
      <RunsDrawer report={runsFor} onClose={() => setRunsFor(null)} channelName={(id) => channelName.get(id)} />
    </div>
  );
}

// ------------------------------------------------------------------ form

function ReportForm({ open, onClose, report, draft }: { open: boolean; onClose: () => void; report: Report | null; draft: ReportDraft | null }) {
  const qc = useQueryClient();
  const queries = useSavedQueries();
  const channels = useChannels();
  const zones = useMemo(() => timezones().map((z) => ({ value: z, label: z })), []);
  const [name, setName] = useState('');
  const [queryId, setQueryId] = useState('');
  const [cron, setCron] = useState('0 9 * * 1');
  const [timezone, setTimezone] = useState('UTC');
  const [rangeMinutes, setRangeMinutes] = useState(10080);
  const [format, setFormat] = useState<'table' | 'csv'>('table');
  const [maxRows, setMaxRows] = useState(50);
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [params, setParams] = useState<Record<string, string>>({});
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setName(report?.name ?? (draft ? `${draft.name} report` : ''));
    setQueryId(report?.queryId ?? draft?.queryId ?? '');
    setCron(report?.cron ?? '0 9 * * 1');
    setTimezone(report?.timezone ?? browserTimezone());
    setRangeMinutes(report?.rangeMinutes ?? 10080);
    setFormat(report?.format ?? 'table');
    setMaxRows(report?.maxRows ?? 50);
    setChannelIds(report?.channelIds ?? []);
    setParams(report?.params ?? {});
    setEnabled(report?.enabled ?? true);
  }, [open, report, draft]);

  const query = queries.data?.find((q) => q.id === queryId) ?? null;
  const paramNames = useMemo(() => (query ? detectParams(query.sql) : []), [query]);
  const cronText = describeCron(cron);
  const ready = Boolean(name.trim() && queryId && cron.trim());

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    // empty values fall back to the saved query's own values
    const overrides = Object.fromEntries(paramNames.filter((n) => params[n]?.trim()).map((n) => [n, params[n]!]));
    const body = { name: name.trim(), queryId, cron: cron.trim(), timezone, rangeMinutes, format, maxRows, channelIds, params: overrides, enabled };
    try {
      const saved = report ? await http.patch<Report>(`/explorer/reports/${report.id}`, body) : await http.post<Report>('/explorer/reports', body);
      toast.success(report ? `Saved ${saved.name}` : `Scheduled ${saved.name}`);
      void qc.invalidateQueries({ queryKey: [KEY, 'reports'] });
      onClose();
    } catch (err) {
      setError(explorerErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<CalendarClock />}
      title={report ? `Edit ${report.name}` : 'Schedule a report'}
      description="Runs a saved query with the owner's access and sends the result to notification channels."
      footer={
        <>
          {error && <p className="mr-auto max-w-[60%] text-xs break-words text-rose-300">{error}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void submit()}>
            {report ? 'Save' : 'Schedule'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required>
            <Input value={name} placeholder="Weekly error budget review" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label="Saved query"
            required
            aside={
              query && (
                <Link to={`/explorer?q=${query.id}`} className="text-xs text-zinc-500 hover:text-zinc-200">
                  Open
                </Link>
              )
            }
            hint={queries.data && !queries.data.length ? 'Save a query in the editor first.' : undefined}
          >
            <Select
              value={queryId}
              placeholder="Choose a saved query"
              onChange={(e) => setQueryId(e.target.value)}
              options={(queries.data ?? []).map((q) => ({ value: q.id, label: q.name }))}
            />
          </Field>
        </FormGrid>
        <ParamInputs names={paramNames} values={params} onChange={setParams} />

        <Field label="Schedule" required hint={cronText !== cron.trim() ? `${cronText} (${timezone})` : 'Cron: minute hour day-of-month month day-of-week'}>
          <Input value={cron} mono placeholder="0 9 * * 1" onChange={(e) => setCron(e.target.value)} />
        </Field>
        <div className="-mt-2 flex flex-wrap gap-1">
          {CRON_PRESETS.map((p) => (
            <button
              key={p.value}
              type="button"
              onClick={() => setCron(p.value)}
              className={clsx(
                'rounded-md border px-2 py-0.5 text-xs transition-colors',
                cron.trim() === p.value ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
        <FormGrid>
          <Field label="Time zone">
            <MultiSelect single options={zones} value={[timezone]} onChange={(v) => v[0] && setTimezone(v[0])} placeholder="UTC" />
          </Field>
          <Field label="Time range" hint="Up to the moment the report runs">
            <Select value={String(rangeMinutes)} onChange={(e) => setRangeMinutes(Number(e.target.value))} options={rangeOptions(rangeMinutes)} />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field
            label="Format"
            hint={format === 'csv' ? 'The message shows the first rows; the payload also carries up to 10,000 rows as CSV.' : 'The first rows as a text table in the message.'}
          >
            <SegmentedControl
              size="sm"
              value={format}
              onChange={(v) => setFormat(v)}
              options={[
                { value: 'table', label: 'Table' },
                { value: 'csv', label: 'CSV' },
              ]}
            />
          </Field>
          <Field label="Rows in the message">
            <NumberInput value={maxRows} min={1} max={500} onChange={(v) => setMaxRows(Math.min(500, Math.max(1, v ?? 50)))} />
          </Field>
        </FormGrid>
        <Field label="Deliver to" hint={channelIds.length ? undefined : 'Without channels the run is only recorded in the history.'}>
          <MultiSelect
            value={channelIds}
            onChange={setChannelIds}
            placeholder="Choose channels"
            emptyText="No notification channels; add one in Settings → Channels"
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.enabled ? c.type : `${c.type} · disabled` }))}
          />
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Paused reports keep their settings and can still be run by hand." />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ run history

function RunsDrawer({ report, onClose, channelName }: { report: Report | null; onClose: () => void; channelName: (id: string) => string | undefined }) {
  const runs = useReportRuns(report?.id ?? null);
  return (
    <Drawer open={Boolean(report)} onClose={onClose} size="lg" title={report ? `Runs of ${report.name}` : 'Runs'} description="The last 50 runs, newest first.">
      {runs.isLoading ? (
        <LoadingState />
      ) : !runs.data?.length ? (
        <EmptyState compact icon={<History />} title="No runs yet" description="Runs appear here when the schedule fires or someone runs the report by hand." />
      ) : (
        <ol className="space-y-2">
          {runs.data.map((run) => (
            <li key={run.id} className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <StatusBadge status={run.status} />
                <span className="text-zinc-300" title={formatDateTime(run.createdAt)}>
                  <RelativeTime value={run.createdAt} />
                </span>
                <Badge>{run.trigger === 'manual' ? 'Run by hand' : 'Scheduled'}</Badge>
                <span className="ml-auto text-zinc-500">
                  {pluralize(run.rowCount, 'row')} · {formatMs(run.elapsedMs)}
                </span>
              </div>
              {run.deliveries.length > 0 && (
                <ul className="mt-2 space-y-0.5">
                  {run.deliveries.map((d, i) => (
                    <li key={`${d.channelId}-${i}`} className="flex items-start gap-1.5 text-xs">
                      {d.skipped ? (
                        <MinusCircle className="mt-px size-3.5 shrink-0 text-zinc-500" />
                      ) : d.ok ? (
                        <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <CircleX className="mt-px size-3.5 shrink-0 text-rose-400" />
                      )}
                      <span className="text-zinc-300">{d.name || channelName(d.channelId) || 'Channel'}</span>
                      {d.skipped && <span className="text-zinc-500">skipped{d.error ? `: ${d.error}` : ''}</span>}
                      {!d.ok && !d.skipped && d.error && <span className="min-w-0 break-words text-rose-300/80">{d.error}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {run.error && run.deliveries.every((d) => d.ok) && <p className="mt-2 text-xs break-words text-rose-300">{run.error}</p>}
            </li>
          ))}
        </ol>
      )}
      {report && (
        <div className="mt-4">
          <ButtonLink to={`/explorer?q=${report.queryId}`} size="sm" variant="secondary" icon={<Play />}>
            Open the query
          </ButtonLink>
        </div>
      )}
    </Drawer>
  );
}
