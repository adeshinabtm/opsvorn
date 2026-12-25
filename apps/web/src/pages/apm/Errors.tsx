import { Bug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { serviceLabel, type ErrorIssueStatus } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader, Tabs } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink, Card } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useApmServices, useErrorIssues } from './api';
import { IssueTable } from './issues';
import { ApmNav, EnvSelect, useParam } from './util';

type StatusTab = ErrorIssueStatus | 'all';
const STATUS_TABS: StatusTab[] = ['open', 'resolved', 'ignored', 'all'];
const SORTS = [
  { value: 'count', label: 'Most occurrences' },
  { value: 'last_seen', label: 'Last seen' },
  { value: 'first_seen', label: 'First seen' },
];

export default function Errors() {
  useDocumentTitle('Error tracking');
  const range = useTimeRange('1d');
  const [statusParam, setStatus] = useParam('status', 'open');
  const status = (STATUS_TABS as string[]).includes(statusParam) ? (statusParam as StatusTab) : 'open';
  const [env, setEnv] = useParam('env');
  const [service, setService] = useParam('service');
  const [sort, setSort] = useParam('sort', 'count');
  const [qParam, setQParam] = useParam('q');
  const [search, setSearch] = useState(qParam);
  const debounced = useDebounced(search.trim(), 250);
  useEffect(() => {
    if (debounced !== qParam) setQParam(debounced || null);
  }, [debounced]);

  const services = useApmServices({ from: range.from, to: range.to, env: env || null });
  const q = useErrorIssues({ from: range.from, to: range.to, status, env: env || null, service: service || null, q: qParam || undefined, sort, limit: 200 });
  const counts = q.data?.counts;
  const serviceOptions = [
    { value: '', label: 'All services' },
    ...[...new Set([...(services.data?.services.map((s) => s.service) ?? []), ...(service ? [service] : [])])].sort().map((s) => ({ value: s, label: serviceLabel(s) })),
  ];
  const filtered = Boolean(service || qParam);

  return (
    <>
      <PageHeader
        title="Error tracking"
        description="Errors from traces, grouped into issues by service, error type and the in-app frames of the stack trace. A resolved issue that happens again is reopened as a regression."
        actions={
          <>
            <EnvSelect value={env} onChange={setEnv} />
            <TimeRangePicker value={range} />
            <ButtonLink to="/errors" size="sm" title="One inbox for APM, RUM, logs, mobile and SDK errors">All error sources</ButtonLink>
          </>
        }
      />
      <ApmNav />
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <Tabs<StatusTab>
          className="border-b-0"
          value={status}
          onChange={setStatus}
          tabs={STATUS_TABS.map((s) => ({
            value: s,
            label: s === 'all' ? 'All' : s[0]!.toUpperCase() + s.slice(1),
            count: counts ? (s === 'all' ? counts.open + counts.resolved + counts.ignored : counts[s]) : undefined,
          }))}
        />
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search type, message, resource…" />
          <Select inputSize="sm" className="w-48" value={service} onChange={(e) => setService(e.target.value)} options={serviceOptions} aria-label="Service" />
          <Select inputSize="sm" className="w-44" value={sort} onChange={(e) => setSort(e.target.value)} options={SORTS} aria-label="Sort" />
        </div>
      </div>
      <Card className="overflow-hidden">
        {q.isLoading ? (
          <LoadingState label="Loading issues…" />
        ) : q.error || !q.data ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : !q.data.issues.length ? (
          <EmptyState
            icon={<Bug />}
            title={filtered ? 'No issues match these filters' : status === 'open' ? 'No open issues in this time range' : `No ${status === 'all' ? '' : `${status} `}issues in this time range`}
            description={
              filtered
                ? 'Try another service or search term, or widen the time range.'
                : 'Error spans with exception events (exception.type, exception.message, exception.stacktrace) or an error status are grouped into issues automatically.'
            }
          />
        ) : (
          <IssueTable issues={q.data.issues} showStatus={status === 'all'} />
        )}
      </Card>
    </>
  );
}
