import { clsx } from 'clsx';
import { ArrowLeft, Biohazard, FileText, Link2, Siren } from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { ENTITY_TYPE_LABELS, ENTITY_TYPES, type SiemEntityDetail, type SiemEntityType } from '@shared/siem';
import { CopyButton, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useEntity } from './api';
import {
  EntityChip,
  ENTITY_ICONS,
  LogSamples,
  logsUrl,
  RuleTypeBadge,
  SecurityHeader,
  SeverityBadge,
  SeverityDot,
  SEVERITIES_DESC,
  SEVERITY_STYLE,
  signalPath,
  SignalStatusBadge,
} from './common';

const PRESETS = ['1h', '4h', '1d', '7d', '30d'];

export default function EntityDetailPage() {
  const params = useParams();
  const [search] = useSearchParams();
  const type = (ENTITY_TYPES as readonly string[]).includes(params.type ?? '') ? (params.type as SiemEntityType) : undefined;
  const value = params.value ?? (search.get('value') || undefined);
  const range = useTimeRange('7d');
  const entity = useEntity(type, value, range.from, range.to);
  useDocumentTitle(value ? `${value} · Investigator` : 'Investigator');

  return (
    <div>
      <SecurityHeader tab="entities" actions={<TimeRangePicker value={range} presets={PRESETS} />} />
      {!type || !value ? (
        <EmptyState title="Unknown entity" description="Entity links look like /security/entities/ip?value=203.0.113.7." />
      ) : entity.error && !entity.data ? (
        <ErrorState error={entity.error} onRetry={() => void entity.refetch()} />
      ) : !entity.data ? (
        <LoadingState />
      ) : (
        <EntityView e={entity.data} from={range.from} to={range.to} onZoom={range.setAbsolute} stale={entity.isPlaceholderData} />
      )}
    </div>
  );
}

function EntityView({ e, from, to, onZoom, stale }: { e: SiemEntityDetail; from: number; to: number; onZoom: (from: number, to: number) => void; stale: boolean }) {
  const navigate = useNavigate();
  const Icon = ENTITY_ICONS[e.type];
  const open = e.signals.filter((s) => s.status !== 'archived').length;
  const worst = SEVERITIES_DESC.find((s) => e.severityCounts[s] > 0);
  const logs = logsUrl(e.logsQuery, from, to);
  const signalsLink = `/security/signals?entity=${encodeURIComponent(`${e.type}:${e.value}`)}&status=all&from=${Math.floor(from)}&to=${Math.ceil(to)}`;
  const markers = e.signals.slice(0, 40).map((s) => ({ at: Date.parse(s.firstSeen), label: s.title, color: SEVERITY_STYLE[s.severity].color }));

  return (
    <div className={clsx('flex flex-col gap-4 transition-opacity', stale && 'opacity-70')}>
      <div className="flex flex-col gap-3">
        <Link to="/security/entities" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ArrowLeft className="size-3.5" /> Investigator
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300">
              <Icon className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-zinc-500">{ENTITY_TYPE_LABELS[e.type]}</span>
                {worst && <SeverityBadge severity={worst} />}
                {e.intel.length > 0 && (
                  <Badge tone="rose" icon={<Biohazard />}>
                    Threat intel match
                  </Badge>
                )}
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-2">
                <h2 className="truncate font-mono text-xl font-semibold tracking-tight text-zinc-50" title={e.value}>
                  {e.value}
                </h2>
                <CopyButton text={e.value} />
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ButtonLink to={signalsLink} size="sm" icon={<Siren />}>
              Signals
            </ButtonLink>
            <ButtonLink to={logs} size="sm" icon={<FileText />}>
              View logs
            </ButtonLink>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Signals" value={formatNumber(e.signals.length)} sub={open ? `${open} need triage` : 'None open'} tone={open ? 'amber' : undefined} icon={<Siren />} to={signalsLink} />
        <Stat label="Logs" value={formatNumber(e.logCount)} sub="Mentioning this entity in range" icon={<FileText />} to={logs} />
        <Stat label="First seen" value={e.firstSeen ? <RelativeTime value={e.firstSeen} /> : '—'} sub={e.firstSeen ? formatDateTime(e.firstSeen) : 'No logs in range'} />
        <Stat label="Last seen" value={e.lastSeen ? <RelativeTime value={e.lastSeen} /> : '—'} sub={e.lastSeen ? formatDateTime(e.lastSeen) : 'No logs in range'} />
      </div>

      <SectionCard
        title="Activity"
        description="Logs mentioning the entity, with signal openings marked"
        actions={
          <div className="flex items-center gap-3 text-[11px] text-zinc-500">
            {SEVERITIES_DESC.filter((s) => e.severityCounts[s] > 0).map((s) => (
              <span key={s} className="inline-flex items-center gap-1">
                <SeverityDot severity={s} /> {e.severityCounts[s]} {SEVERITY_STYLE[s].label.toLowerCase()}
              </span>
            ))}
          </div>
        }
      >
        <TimeseriesChart
          series={[{ key: 'logs', label: 'Logs', color: '#818cf8', points: e.histogram.map((h) => [h.t, h.count] as [number, number]) }]}
          type="bars"
          height={150}
          from={from}
          to={to}
          markers={markers}
          onZoom={onZoom}
          legend="none"
          emptyLabel="No logs mention this entity in range"
        />
      </SectionCard>

      {e.intel.length > 0 && (
        <Card className="border-rose-500/30 bg-rose-500/[0.05] p-4">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-rose-100">
            <Biohazard className="size-4" /> Listed in threat intel
          </div>
          <ul className="flex flex-col gap-1.5">
            {e.intel.map((m) => (
              <li key={`${m.listId}:${m.indicator}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-rose-100/90">
                <span className="font-mono">{m.indicator}</span>
                {m.threat && <Badge tone="rose">{m.threat}</Badge>}
                <span className="text-rose-200/60">in</span>
                <Link to={`/security/intel/${m.listId}`} className="text-rose-100 underline decoration-rose-400/40 underline-offset-2 hover:decoration-rose-300">
                  {m.listName}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Signals" icon={<Siren />} description={pluralize(e.signals.length, 'signal') + ' in range'} bodyClassName="p-0">
            {e.signals.length === 0 ? (
              <EmptyState compact title="No signals" description="No detection rule fired for this entity in the range." />
            ) : (
              <Table>
                <THead>
                  <TH className="w-24">Severity</TH>
                  <TH>Signal</TH>
                  <TH className="w-32">Status</TH>
                  <TH className="w-28">Last seen</TH>
                </THead>
                <tbody>
                  {e.signals.map((s) => (
                    <TR key={s.id} onClick={() => navigate(signalPath(s.id))} className="cursor-pointer">
                      <TD>
                        <SeverityBadge severity={s.severity} />
                      </TD>
                      <TD className="max-w-0">
                        <Link to={signalPath(s.id)} className="block truncate text-[13px] text-zinc-100 hover:text-zinc-50" title={s.title} onClick={(ev) => ev.stopPropagation()}>
                          {s.title}
                        </Link>
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-zinc-500">
                          <span className="truncate">{s.ruleName}</span>
                          <RuleTypeBadge type={s.ruleType} />
                        </div>
                      </TD>
                      <TD>
                        <SignalStatusBadge status={s.status} reason={s.archiveReason} />
                      </TD>
                      <TD className="text-xs text-zinc-400" title={formatDateTime(s.lastSeen)}>
                        <RelativeTime value={s.lastSeen} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>

          <SectionCard
            title="Recent logs"
            icon={<FileText />}
            bodyClassName="p-0"
            actions={
              <Link to={logs} className="text-xs text-accent-300 hover:text-accent-200">
                Open in Log Explorer
              </Link>
            }
          >
            <LogSamples logs={e.recentLogs} max={25} empty="No logs mention this entity in the range." />
            <div className="flex items-center gap-2 border-t border-zinc-800/70 px-4 py-2 text-[11px] text-zinc-500">
              <span>Search:</span>
              <code className="truncate font-mono text-zinc-400">{e.logsQuery}</code>
              <CopyButton text={e.logsQuery} size="xs" />
            </div>
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Related entities" icon={<Link2 />} description="Seen in the same signals">
            {e.related.length === 0 ? (
              <p className="text-xs text-zinc-500">No other entity shares a signal with this one in the range.</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {e.related.map((r) => (
                  <li key={`${r.type}:${r.value}`} className="flex items-center justify-between gap-2">
                    <EntityChip type={r.type} value={r.value} className="min-w-0" />
                    <span className="shrink-0 text-[11px] text-zinc-500 tabular">{pluralize(r.signals, 'signal')}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard title="Severity breakdown" icon={<Siren />}>
            <div className="flex flex-col gap-2">
              {SEVERITIES_DESC.map((s) => {
                const n = e.severityCounts[s];
                const max = Math.max(1, ...SEVERITIES_DESC.map((x) => e.severityCounts[x]));
                return (
                  <div key={s} className="flex items-center gap-2 text-xs">
                    <span className="flex w-16 items-center gap-1.5 text-zinc-400">
                      <SeverityDot severity={s} />
                      {SEVERITY_STYLE[s].label}
                    </span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800/80">
                      <div className="h-full rounded-full" style={{ width: `${(n / max) * 100}%`, background: SEVERITY_STYLE[s].color }} />
                    </div>
                    <span className={clsx('w-8 text-right tabular', n ? 'text-zinc-200' : 'text-zinc-600')}>{n}</span>
                  </div>
                );
              })}
            </div>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
