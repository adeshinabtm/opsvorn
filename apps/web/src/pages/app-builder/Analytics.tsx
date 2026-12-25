import type { AppUsageTotals } from '@shared/appbuilder';
import { BarChart3, Eye, MousePointerClick, TriangleAlert, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Card, CardHeader } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useAnalytics } from './api';
import { AppBuilderNav, appHref } from './common';

type Days = '7' | '30' | '90';

const rate = (errors: number, runs: number) => (runs ? `${((errors / runs) * 100).toFixed(errors / runs < 0.1 ? 1 : 0)}%` : '—');

export default function AnalyticsPage() {
  useDocumentTitle('App usage');
  const [days, setDays] = useState<Days>('30');
  const data = useAnalytics({ days: Number(days) });
  const a = data.data;
  const series = useMemo(() => {
    const ds = a?.days ?? [];
    const pts = (f: (d: AppUsageTotals) => number) => ds.map((d) => [Date.parse(`${d.day}T00:00:00Z`), f(d)] as [number, number]);
    return [
      { key: 'views', label: 'Views', points: pts((d) => d.views) },
      { key: 'actions', label: 'Actions', points: pts((d) => d.actionRuns) },
      { key: 'errors', label: 'Failed runs', points: pts((d) => d.actionErrors + d.queryErrors), color: '#fb7185' },
    ];
  }, [a]);
  const t = a?.totals;
  return (
    <>
      <PageHeader
        title="Usage"
        description="Which apps people use, how often their actions run and fail, and who uses them. Covers the apps you can edit."
        back={{ to: '/app-builder', label: 'Apps' }}
        actions={
          <SegmentedControl<Days>
            value={days}
            onChange={setDays}
            options={[
              { value: '7', label: '7 days' },
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
            ]}
          />
        }
      />
      <AppBuilderNav />
      {data.isLoading ? (
        <LoadingState />
      ) : data.error && !a ? (
        <ErrorState error={data.error} onRetry={() => void data.refetch()} />
      ) : !a || !t ? null : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Views" value={formatNumber(t.views)} icon={<Eye />} />
            <Stat label="People" value={formatNumber(t.users)} icon={<Users />} />
            <Stat label="Actions run" value={formatNumber(t.actionRuns)} icon={<MousePointerClick />} sub={pluralize(t.queryRuns, 'read')} />
            <Stat
              label="Action failure rate"
              value={rate(t.actionErrors, t.actionRuns)}
              icon={<TriangleAlert />}
              tone={t.actionErrors ? 'amber' : 'neutral'}
              sub={`reads ${rate(t.queryErrors, t.queryRuns)}`}
            />
          </div>
          <Card>
            <CardHeader title="Daily activity" icon={<BarChart3 />} />
            <div className="p-4">
              <TimeseriesChart series={series} type="bars" height={200} format={formatNumber} />
            </div>
          </Card>
          <div className="grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader title="Apps" />
              {!a.apps.length ? (
                <EmptyState compact title="No usage yet" />
              ) : (
                <Table>
                  <THead>
                    <TH>App</TH>
                    <TH className="text-right">Views</TH>
                    <TH className="text-right">People</TH>
                    <TH className="text-right">Actions</TH>
                    <TH className="text-right">Failed</TH>
                    <TH className="text-right">Reads</TH>
                    <TH>Last used</TH>
                  </THead>
                  <tbody>
                    {a.apps.map((x) => (
                      <TR key={x.appId}>
                        <TD>
                          <Link to={appHref(x.appId)} className="text-zinc-200 hover:text-zinc-50">
                            {x.name}
                          </Link>
                        </TD>
                        <TD className="tabular text-right">{formatNumber(x.views)}</TD>
                        <TD className="tabular text-right">{formatNumber(x.users)}</TD>
                        <TD className="tabular text-right">{formatNumber(x.actionRuns)}</TD>
                        <TD className="tabular text-right">{x.actionErrors ? <span className="text-rose-300">{formatNumber(x.actionErrors)}</span> : '0'}</TD>
                        <TD className="tabular text-right text-zinc-400">
                          {formatNumber(x.queryRuns)}
                          {x.queryErrors > 0 && <span className="ml-1 text-rose-300">({x.queryErrors} failed)</span>}
                        </TD>
                        <TD className="text-zinc-400">
                          <RelativeTime value={x.lastUsed} fallback="never" />
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
            <Card>
              <CardHeader title="Top people" />
              {!a.users.length ? (
                <EmptyState compact title="Nobody yet" />
              ) : (
                <Table>
                  <THead>
                    <TH>Person</TH>
                    <TH className="text-right">Views</TH>
                    <TH className="text-right">Runs</TH>
                  </THead>
                  <tbody>
                    {a.users.slice(0, 15).map((u) => (
                      <TR key={u.userId}>
                        <TD className="text-zinc-200">{u.name}</TD>
                        <TD className="tabular text-right">{formatNumber(u.views)}</TD>
                        <TD className="tabular text-right">{formatNumber(u.runs)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
