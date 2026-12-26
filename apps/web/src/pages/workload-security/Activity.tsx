import { Rows3 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { LogEntry } from '@shared/logs';
import { WORKLOAD_EVENTS, WORKLOAD_GROUPS } from '@shared/workload';
import { CodeBlock, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { formatBytes, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useLogSearch } from '../logs/api';
import { formatLogTime, logsUrl } from '../security/common';
import { useWorkloadOverview } from './api';
import { EVENT_ICON, eventLabel, eventOf, type FileFacts, type WorkloadEvent } from './common';

const NOT_REPORTS = 'source:workload -@evt.name:workload_report';

function queryFor(show: string, host: string, text: string): string {
  const names = WORKLOAD_EVENTS.filter((e) => e.group === show || e.name === show).map((e) => e.name);
  return [
    NOT_REPORTS,
    names.length ? `@evt.name:${names.length > 1 ? `(${names.join(' OR ')})` : names[0]}` : '',
    host ? `host:"${host.replace(/["\\]/g, '\\$&')}"` : '',
    text.trim() ? `(${text.trim()})` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export default function Activity() {
  useDocumentTitle('Activity · Workload protection');
  const range = useTimeRange('1d');
  const [params, setParams] = useSearchParams();
  const show = params.get('show') ?? '';
  const host = params.get('host') ?? '';
  const [text, setText] = useState(params.get('q') ?? '');
  const typed = useDebounced(text, 300);
  const [open, setOpen] = useState<LogEntry | null>(null);
  const overview = useWorkloadOverview(range.from, range.to);
  const query = queryFor(show, host, typed);
  const logs = useLogSearch({ query, from: range.from, to: range.to });
  const rows = logs.data?.pages.flatMap((p) => p.logs) ?? [];
  const hosts = [...new Set([...(overview.data?.hosts.map((h) => h.host) ?? []), ...(host ? [host] : [])])].sort();

  const change = (key: string, value: string) =>
    setParams(
      (p) => {
        if (value) p.set(key, value);
        else p.delete(key);
        return p;
      },
      { replace: true },
    );

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          className="w-full sm:w-52"
          aria-label="What happened"
          value={show}
          onChange={(e) => change('show', e.target.value)}
          options={[
            { value: '', label: 'Everything' },
            ...WORKLOAD_GROUPS.map((g) => ({ value: g.id, label: g.label })),
            ...WORKLOAD_EVENTS.filter((e) => e.group === 'files').map((e) => ({ value: e.name, label: e.label })),
          ]}
        />
        {hosts.length > 0 && (
          <Select
            className="w-full sm:w-52"
            aria-label="Machine"
            value={host}
            onChange={(e) => change('host', e.target.value)}
            options={[{ value: '', label: 'All machines' }, ...hosts.map((h) => ({ value: h, label: h }))]}
          />
        )}
        <SearchInput
          className="w-full sm:w-80"
          ariaLabel="Search the activity"
          placeholder="authorized_keys, @usr.name:root, …"
          value={text}
          onChange={(v) => {
            setText(v);
            change('q', v);
          }}
        />
        <div className="ml-auto">
          <TimeRangePicker value={range} />
        </div>
      </div>
      <Card>
        {logs.error && !logs.data ? (
          <ErrorState error={logs.error} onRetry={() => void logs.refetch()} />
        ) : !logs.data ? (
          <LoadingState />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<Rows3 />}
            title="Nothing found"
            description={show || host || typed ? 'Nothing the machines reported matches these filters.' : 'No machine reported anything in this time.'}
          />
        ) : (
          <>
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>What happened</TH>
                <TH priority={2}>Machine</TH>
                <TH priority={3}>User</TH>
              </THead>
              <tbody>
                {rows.map((log) => (
                  <Row key={log.id} log={log} onOpen={() => setOpen(log)} />
                ))}
              </tbody>
            </Table>
            {logs.hasNextPage && (
              <div className="border-t border-zinc-800/60 p-3 text-center">
                <Button size="sm" loading={logs.isFetchingNextPage} onClick={() => void logs.fetchNextPage()}>
                  Show older ones
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
      <Details log={open} onClose={() => setOpen(null)} />
    </>
  );
}

function Row({ log, onOpen }: { log: LogEntry; onOpen: () => void }) {
  const e = eventOf(log);
  const Icon = EVENT_ICON[e.evt?.name ?? 'process_start'] ?? Rows3;
  return (
    <TR onClick={onOpen}>
      <TD className="text-xs whitespace-nowrap text-zinc-400 tabular-nums">{formatLogTime(log.timestamp)}</TD>
      <TD>
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 text-zinc-500 [&_svg]:size-4" title={eventLabel(e.evt?.name)}>
            <Icon />
          </span>
          <div className="min-w-0">
            <div className="line-clamp-2 break-all text-zinc-100">{log.message}</div>
            <Notes e={e} />
          </div>
        </div>
      </TD>
      <TD priority={2} className="text-zinc-300">
        {log.host}
      </TD>
      <TD priority={3} className="text-zinc-400">
        {e.usr?.name ?? e.file?.owner ?? '—'}
      </TD>
    </TR>
  );
}

/** What makes an event worth a second look. */
function Notes({ e }: { e: WorkloadEvent }) {
  const notes: { text: string; bad?: boolean }[] = [];
  if (e.container?.id) notes.push({ text: 'In a container' });
  if (e.process?.deleted) notes.push({ text: 'Its file was deleted', bad: true });
  if (e.process?.from_temp) notes.push({ text: 'Runs from a temporary folder', bad: true });
  if (e.network?.destination?.ip) notes.push({ text: `Connected to ${e.network.destination.ip}`, bad: true });
  if (e.file?.setuid) notes.push({ text: 'Runs with the rights of its owner', bad: true });
  if (e.kernel?.unsigned) notes.push({ text: 'Not signed', bad: true });
  if (e.package_update) notes.push({ text: 'With a package update' });
  if ((e.repeated ?? 0) > 0) notes.push({ text: `${formatNumber(e.repeated)} more like it` });
  if (!notes.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {notes.map((n) => (
        <Badge key={n.text} tone={n.bad ? 'amber' : 'slate'}>
          {n.text}
        </Badge>
      ))}
    </div>
  );
}

const FILE_KIND: Record<string, string> = {
  accounts: 'Accounts and groups',
  login: 'Who may sign in',
  startup: 'Starts by itself',
  libraries: 'Loaded into every program',
  network: 'Names and addresses',
  programs: 'System program',
  own: 'On your own list',
};

function Details({ log, onClose }: { log: LogEntry | null; onClose: () => void }) {
  const e = log ? eventOf(log) : null;
  const at = log ? Date.parse(log.timestamp) : 0;
  const p = e?.process;
  const started = [...(p?.ancestors ?? [])].reverse();
  if (p?.name) started.push(p.name);
  return (
    <Drawer open={!!log} onClose={onClose} size="lg" title={eventLabel(e?.evt?.name)} description={log && `${log.host ?? 'Unknown machine'} · ${formatLogTime(log.timestamp)}`}>
      {log && e && (
        <div className="flex flex-col gap-5">
          <div>
            <p className="text-sm break-all text-zinc-100">{log.message}</p>
            <Notes e={e} />
          </div>
          {p?.command_line && <CodeBlock code={p.command_line} label="Command" wrap />}
          <dl className="grid gap-x-6 gap-y-3 text-[13px] sm:grid-cols-[9rem_1fr]">
            {started.length > 1 && <Fact name="Started by">{started.join(' › ')}</Fact>}
            {p?.executable && (
              <Fact name="Program file" mono>
                {p.executable}
              </Fact>
            )}
            {p?.folder && (
              <Fact name="In folder" mono>
                {p.folder}
              </Fact>
            )}
            {p?.parent_command_line && (
              <Fact name="Parent" mono>
                {p.parent_command_line}
              </Fact>
            )}
            {p?.pid !== undefined && <Fact name="Process">{`${p.pid}${p.terminal ? ', at a terminal' : ''}`}</Fact>}
            {e.usr?.name && <Fact name="User">{`${e.usr.name}${e.usr.login && e.usr.login !== e.usr.name ? `, signed in as ${e.usr.login}` : ''}`}</Fact>}
            {e.container?.id && (
              <Fact name="Container" mono>
                {e.container.id}
              </Fact>
            )}
            {e.network?.destination && <Fact name="Connected to" mono>{`${e.network.destination.ip}:${e.network.destination.port}`}</Fact>}
            {e.network?.local && <Fact name="Port">{`${e.network.local.ip}:${e.network.local.port}, reachable from ${e.network.reach ?? 'unknown'}`}</Fact>}
            {e.kernel?.module && (
              <Fact name="Module" mono>
                {e.kernel.module}
              </Fact>
            )}
            {e.file?.path && (
              <Fact name="File" mono>
                {e.file.path}
              </Fact>
            )}
            {e.file?.kind && <Fact name="Kind">{FILE_KIND[e.file.kind] ?? e.file.kind}</Fact>}
          </dl>
          {e.file && <FileChange now={e.file} before={e.file.before} deleted={e.evt?.name === 'file_delete'} />}
          {!!e.files?.paths?.length && <CodeBlock label={`${formatNumber(e.files.count)} files`} code={e.files.paths.join('\n')} />}
          <div className="flex flex-wrap gap-2">
            <ButtonLink size="sm" to={logsUrl(`source:workload host:"${log.host ?? ''}"`, at - 5 * 60_000, at + 5 * 60_000, log.id)}>
              Open in the logs
            </ButtonLink>
            {log.host && (
              <ButtonLink size="sm" to={`/security/entities/host?value=${encodeURIComponent(log.host)}`}>
                Investigate {log.host}
              </ButtonLink>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function Fact({ name, mono, children }: { name: string; mono?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className="text-zinc-500">{name}</dt>
      <dd className={mono ? 'font-mono text-xs break-all text-zinc-200' : 'break-words text-zinc-200'}>{children}</dd>
    </>
  );
}

const FACTS: { key: keyof FileFacts; name: string }[] = [
  { key: 'size', name: 'Size' },
  { key: 'mode', name: 'Rights' },
  { key: 'owner', name: 'Owner' },
  { key: 'group', name: 'Group' },
  { key: 'sha256', name: 'SHA-256' },
];

function FileChange({ now, before, deleted }: { now: FileFacts; before?: FileFacts; deleted?: boolean }) {
  const text = (f: FileFacts, key: keyof FileFacts) => (key === 'size' ? formatBytes(f.size) : (f[key] ?? '—'));
  const facts = FACTS.filter((f) => now[f.key] !== undefined || before?.[f.key] !== undefined);
  if (!facts.length) return null;
  return (
    <Table>
      <THead>
        <TH>File</TH>
        {before && <TH>Before</TH>}
        <TH>{deleted ? 'When it was deleted' : 'Now'}</TH>
      </THead>
      <tbody>
        {facts.map((f) => (
          <TR key={f.key}>
            <TD className="text-zinc-400">{f.name}</TD>
            {before && <TD className="font-mono text-xs break-all text-zinc-400">{text(before, f.key)}</TD>}
            <TD className={before && before[f.key] !== now[f.key] ? 'font-mono text-xs break-all text-amber-300' : 'font-mono text-xs break-all text-zinc-200'}>{text(now, f.key)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

