// Findings tab: what the scanner found, by rule, service and field, over time.
import type { SdsFindingsSummary } from '@shared/pipelines';
import { BookOpen, Boxes, EyeOff, FileSearch, ListChecks, ScanSearch, ScrollText, ShieldAlert } from 'lucide-react';
import { Link } from 'react-router';
import { CHART_COLORS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatCompact, formatNumber, formatPct, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { Meter, Num, pct } from '../pipelines/common';
import { useSdsFindings, useSdsRules } from './api';
import { ActionBadge, findingsLogsHref, type LogsRange, ruleLogsHref, SdsHeader, useSdsHref } from './common';

const PRESETS = ['4h', '1d', '2d', '7d', '30d'];

const ruleColor = (i: number) => CHART_COLORS[i % CHART_COLORS.length]!;

export function FindingsTab() {
  useDocumentTitle('Sensitive data findings');
  const href = useSdsHref();
  const range = useTimeRange('1d');
  const findings = useSdsFindings(range.from, range.to);
  const rules = useSdsRules();
  const data = findings.data;
  const logsRange: LogsRange = range.preset ?? { from: range.from, to: range.to };
  const enabled = rules.data?.filter((r) => r.enabled).length ?? 0;

  let body;
  if (findings.error && !data) body = <ErrorState error={findings.error} onRetry={() => void findings.refetch()} />;
  else if (!data) body = <LoadingState label="Loading findings" />;
  else if (data.total === 0)
    body = (
      <Card>
        {rules.data && rules.data.length === 0 ? (
          <EmptyState
            icon={<EyeOff />}
            title="Nothing is being scanned yet"
            description="Add rules from the library to find card numbers, secrets and personal data in logs and spans before they are stored."
            action={
              <ButtonLink to={href('library')} variant="primary" icon={<BookOpen />}>
                Browse the library
              </ButtonLink>
            }
          />
        ) : (
          <EmptyState
            icon={<ShieldAlert />}
            title="No findings in this range"
            description={`${enabled === 1 ? 'The enabled rule' : `The ${enabled} enabled rules`} found nothing sensitive in the logs and spans received. Try them on a sample in the scanner.`}
            action={
              <ButtonLink to={href('scanner')} icon={<ScanSearch />}>
                Open the scanner
              </ButtonLink>
            }
          />
        )}
      </Card>
    );
  else body = <Report data={data} range={range} logsRange={logsRange} enabled={enabled} />;

  return (
    <>
      <SdsHeader tab="findings" actions={<TimeRangePicker value={range} presets={PRESETS} />} />
      {body}
    </>
  );
}

function Report({
  data,
  range,
  logsRange,
  enabled,
}: {
  data: SdsFindingsSummary;
  range: ReturnType<typeof useTimeRange>;
  logsRange: LogsRange;
  enabled: number;
}) {
  const rules = useSdsRules();
  const known = new Map((rules.data ?? []).map((r) => [r.id, r]));
  const colorOf = new Map(data.series.map((s, i) => [s.ruleId, ruleColor(i)]));
  const signal = (s: string) => data.bySignal.find((x) => x.signal === s)?.count ?? 0;
  const topService = data.byService[0];
  const maxService = topService?.count ?? 0;
  const maxField = data.byField[0]?.count ?? 0;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Findings"
          icon={<ShieldAlert />}
          tone="accent"
          value={formatCompact(data.total)}
          sub={`${formatCompact(signal('logs'))} in logs · ${formatCompact(signal('spans'))} in spans`}
          to={findingsLogsHref(logsRange)}
        />
        <Stat label="Events changed" icon={<ScrollText />} value={formatCompact(data.events)} sub="logs and spans with a finding" />
        <Stat label="Rules matched" icon={<ListChecks />} value={formatNumber(data.byRule.length)} sub={`of ${enabled} enabled`} />
        <Stat
          label="Top service"
          icon={<Boxes />}
          value={<span className="block truncate">{topService?.service ?? '—'}</span>}
          sub={topService ? `${formatPct(pct(topService.count, data.total), 0)} of findings · ${pluralize(data.byService.length, 'service')}` : 'no service tagged'}
        />
      </div>
      <SectionCard title="Findings over time" description="Matches per rule, for the ten busiest rules" bodyClassName="px-2 pt-3 pb-2">
        <TimeseriesChart
          type="bars"
          stacked
          height={220}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          series={data.series.map((s, i) => ({ key: s.ruleId, label: s.ruleName, points: s.points, color: ruleColor(i) }))}
          format={(v) => formatNumber(v)}
          emptyLabel="No findings in this time range"
        />
      </SectionCard>
      <div className="grid items-start gap-4 xl:grid-cols-5">
        <SectionCard title="By rule" icon={<ListChecks />} description="Matches and the events they changed" bodyClassName="" className="xl:col-span-3">
          <Table>
            <THead>
              <TH>Rule</TH>
              <TH>Action</TH>
              <TH className="text-right">Findings</TH>
              <TH className="text-right">Events</TH>
              <TH className="w-32">Share</TH>
              <TH className="w-10">
                <span className="sr-only">Logs</span>
              </TH>
            </THead>
            <tbody>
              {data.byRule.map((r) => {
                const rule = known.get(r.ruleId);
                const share = pct(r.count, data.total);
                return (
                  <TR key={r.ruleId}>
                    <TD className="w-1/2 max-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: colorOf.get(r.ruleId) ?? '#52525b' }} />
                        {rule ? (
                          <Link to={`/sensitive-data/rules/${rule.id}`} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                            {rule.name}
                          </Link>
                        ) : (
                          <span className="truncate text-zinc-500 italic">{r.ruleName}</span>
                        )}
                        {rule && !rule.enabled && <Badge>Off</Badge>}
                      </div>
                    </TD>
                    <TD>
                      <ActionBadge action={rule?.action ?? r.action} />
                    </TD>
                    <TD className="text-right">
                      <Num value={r.count} className="text-violet-200" />
                    </TD>
                    <TD className="text-right">
                      <Num value={r.events} />
                    </TD>
                    <TD>
                      <div className="flex items-center gap-2">
                        <Meter percent={share} className="w-14" />
                        <span className="tabular text-[11px] text-zinc-400">{formatPct(share, 0)}</span>
                      </div>
                    </TD>
                    <TD className="text-right">
                      {rule && (
                        <Link
                          to={ruleLogsHref(rule.name, logsRange)}
                          className="inline-flex text-zinc-500 hover:text-zinc-200"
                          title="Logs this rule changed"
                          aria-label={`Logs ${rule.name} changed`}
                        >
                          <ScrollText className="size-3.5" />
                        </Link>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </SectionCard>
        <div className="flex flex-col gap-4 xl:col-span-2">
          <SectionCard title="By service" icon={<Boxes />} description="Where sensitive data comes from" bodyClassName="">
            <Table>
              <THead>
                <TH>Service</TH>
                <TH className="text-right">Findings</TH>
                <TH className="w-24">
                  <span className="sr-only">Share</span>
                </TH>
              </THead>
              <tbody>
                {data.byService.map((s) => (
                  <TR key={s.service}>
                    <TD className="w-1/2 max-w-0">
                      {s.service === '(none)' ? (
                        <span className="text-zinc-500 italic">No service</span>
                      ) : (
                        <Link to={findingsLogsHref(logsRange, 'service', s.service)} className="block truncate font-medium text-zinc-100 hover:text-accent-200" title="Logs with findings from this service">
                          {s.service}
                        </Link>
                      )}
                    </TD>
                    <TD className="text-right">
                      <Num value={s.count} />
                    </TD>
                    <TD>
                      <Meter percent={pct(s.count, maxService)} className="w-full" />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </SectionCard>
          <SectionCard title="By field" icon={<FileSearch />} description="Where in the event values were found" bodyClassName="">
            <Table>
              <THead>
                <TH>Field</TH>
                <TH className="text-right">Findings</TH>
                <TH className="w-24">
                  <span className="sr-only">Share</span>
                </TH>
              </THead>
              <tbody>
                {data.byField.map((f) => (
                  <TR key={f.field}>
                    <TD className="w-1/2 max-w-0">
                      <code className="block truncate font-mono text-[12px] text-zinc-300" title={f.field}>
                        {f.field}
                      </code>
                    </TD>
                    <TD className="text-right">
                      <Num value={f.count} />
                    </TD>
                    <TD>
                      <Meter percent={pct(f.count, maxField)} className="w-full" />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
