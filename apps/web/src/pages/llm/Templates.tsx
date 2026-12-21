import { clsx } from 'clsx';
import { FileText } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import { formatUsd, type LlmTemplateStat } from '@shared/llm';
import { formatSearchTerm } from '@shared/search';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Card, Spinner } from '../../components/ui';
import { formatCompact, formatDateTime, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { formatDur, formatErrorRate, sortRows, Sparkline } from '../apm/util';
import { useLlmTemplates } from './api';
import {
  AppCell,
  Cost,
  LLM_RANGE,
  LlmFilterBar,
  LlmNav,
  ModelChip,
  SortHeader,
  TokensCell,
  useLlmFilters,
  useLlmLink,
  useLlmParam,
  useSortParam,
  versionLabel,
} from './util';

const SORT_VALUE: Record<string, (t: LlmTemplateStat) => string | number | null> = {
  name: (t) => t.name.toLowerCase(),
  calls: (t) => t.calls,
  errors: (t) => (t.calls ? t.errors / t.calls : null),
  input: (t) => t.avgInputTokens,
  output: (t) => t.avgOutputTokens,
  avg_cost: (t) => t.avgCostUsd,
  cost: (t) => t.costUsd,
  p95: (t) => t.p95Ms,
  last: (t) => t.last,
};

export default function Templates() {
  useDocumentTitle('LLM Observability · Prompt templates');
  const range = useTimeRange(LLM_RANGE);
  const { filters } = useLlmFilters();
  const q = useLlmTemplates({ from: range.from, to: range.to, filters });
  const [filter, setFilter] = useLlmParam('filter');
  const [sort, setSort] = useSortParam('cost:desc');
  const navigate = useNavigate();
  const link = useLlmLink();

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = (q.data?.templates ?? []).filter(
      (t) => !needle || t.name.toLowerCase().includes(needle) || t.templateId.toLowerCase().includes(needle) || t.mlApp.toLowerCase().includes(needle),
    );
    const get = SORT_VALUE[sort.field] ?? SORT_VALUE.cost!;
    return sortRows(list, { key: sort.field, dir: sort.dir }, (t) => get(t));
  }, [q.data, filter, sort]);
  const totalCost = rows.reduce((s, t) => s + t.costUsd, 0);

  return (
    <>
      <PageHeader
        title="Prompt templates"
        description="Prompts your code builds from a template, with their volume, size, latency and cost. Compare versions, and click one to see its calls."
        actions={
          <>
            <LlmFilterBar range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <LlmNav />
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data?.templates.length ? (
        <Card>
          <EmptyState
            icon={<FileText />}
            title="No prompt templates in this time range"
            description={
              <>
                Model calls are grouped by the template name they report (<span className="font-mono text-zinc-400">traceloop.prompt.key</span>,{' '}
                <span className="font-mono text-zinc-400">llm.prompt_template.name</span> or <span className="font-mono text-zinc-400">gen_ai.prompt.name</span>
                ), or else by the text of their system prompt with numbers masked.
              </>
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 px-4 py-2.5">
            <SearchInput value={filter} onChange={(v) => setFilter(v)} placeholder="Filter by name, id or app" className="w-full sm:w-72" />
            <span className="text-xs text-zinc-500">
              <span className="tabular font-semibold text-zinc-200">{rows.length}</span> {rows.length === 1 ? 'template' : 'templates'} ·{' '}
              <span className="tabular font-medium text-zinc-300">{formatUsd(totalCost)}</span>
            </span>
            {q.isFetching && <Spinner className="ml-auto size-3.5" />}
          </div>
          {!rows.length ? (
            <EmptyState compact icon={<FileText />} title="No template matches the filter" />
          ) : (
            <Table>
              <THead>
                <SortHeader field="name" sort={sort} onSort={setSort} defaultDir="asc" also={{ field: 'last', label: 'Last call', defaultDir: 'desc' }}>
                  Template
                </SortHeader>
                <TH>App · models</TH>
                <SortHeader field="calls" sort={sort} onSort={setSort} className="text-right" also={{ field: 'errors', label: 'Errors' }}>
                  Calls
                </SortHeader>
                <SortHeader field="input" sort={sort} onSort={setSort} className="text-right" also={{ field: 'output', label: 'Out' }}>
                  Avg in
                </SortHeader>
                <SortHeader field="p95" sort={sort} onSort={setSort} className="text-right">
                  p95
                </SortHeader>
                <SortHeader field="avg_cost" sort={sort} onSort={setSort} className="text-right">
                  Avg cost
                </SortHeader>
                <SortHeader field="cost" sort={sort} onSort={setSort} className="text-right">
                  Cost
                </SortHeader>
                <TH className="text-right">Trend</TH>
              </THead>
              <tbody>
                {rows.map((t) => (
                  <TR
                    key={`${t.templateId}-${t.version}-${t.mlApp}`}
                    onClick={() => navigate(link('/llm/interactions', { scope: 'calls', q: formatSearchTerm('template_id', t.templateId) }))}
                  >
                    <TD className="w-full max-w-0 min-w-56">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-zinc-100" title={t.name}>
                          {t.name}
                        </span>
                        {t.version && (
                          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px font-mono text-[10.5px] text-zinc-300">{versionLabel(t.version)}</span>
                        )}
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                        {t.templateId !== t.name && (
                          <>
                            <span className="truncate font-mono" title={t.templateId}>
                              {t.templateId}
                            </span>
                            <span className="text-zinc-700">·</span>
                          </>
                        )}
                        <span className="shrink-0 whitespace-nowrap" title={formatDateTime(t.last)}>
                          last call {relativeTime(t.last)}
                        </span>
                      </div>
                    </TD>
                    <TD>
                      <AppCell app={t.mlApp}>
                        <div className="flex min-w-0 items-center gap-1.5 text-xs">
                          <ModelChip model={t.models[0]} className="text-zinc-400" />
                          {t.models.length > 1 && (
                            <span className="shrink-0 text-[11px] text-zinc-500" title={t.models.join(', ')}>
                              +{t.models.length - 1}
                            </span>
                          )}
                        </div>
                      </AppCell>
                    </TD>
                    <TD className="text-right whitespace-nowrap">
                      <div className="tabular">{formatCompact(t.calls)}</div>
                      <div className={clsx('tabular mt-0.5 text-xs', t.errors ? 'text-rose-300' : 'text-zinc-500')}>
                        {t.calls ? `${formatErrorRate((t.errors / t.calls) * 100)} errors` : '—'}
                      </div>
                    </TD>
                    <TD className="text-right">
                      <TokensCell
                        input={t.avgInputTokens === null ? null : Math.round(t.avgInputTokens)}
                        output={t.avgOutputTokens === null ? null : Math.round(t.avgOutputTokens)}
                      />
                    </TD>
                    <TD className="tabular text-right">{formatDur(t.p95Ms)}</TD>
                    <TD className="text-right">
                      <Cost value={t.avgCostUsd} precise />
                    </TD>
                    <TD className="tabular text-right font-medium text-zinc-100">{formatUsd(t.costUsd)}</TD>
                    <TD className="text-right">
                      <Sparkline points={t.costSeries} color="#fbbf24" width={88} className="ml-auto" />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      )}
    </>
  );
}
