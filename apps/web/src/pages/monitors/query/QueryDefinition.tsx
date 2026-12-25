// Step 1 of a query monitor: the queries it evaluates and the formula that combines them. Metric
// queries reuse the metrics explorer's builder; log and span queries are a search, a measure and
// a group-by. Without a formula exactly one query is evaluated (the one with the open eye).
import { clsx } from 'clsx';
import { CopyPlus, Eye, EyeOff, Plus, Sigma, Trash2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { tryParseMetricExpression } from '@shared/metrics-query';
import { MAX_MONITOR_QUERIES, MONITOR_QUERY_SOURCE, type QueryMonitorType } from '@shared/monitorquery';
import { formulaRefs, MEASURE_AGGS, parseFormula, type MeasureAgg, type NamedQuery } from '@shared/query';
import { tryParseSearch } from '@shared/search';
import { Select, TagInput, Toggle } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';
import { Keyword } from '../../metrics/builder';
import { ErrorCaret } from '../../metrics/parts';
import { QueryRowEditor, RowBadge } from '../../metrics/QueryEditor';
import { draftQuery, nextName, withQueries, type DraftIssue, type QueryDraft } from './model';
import { codeInputClass, IssueList } from './parts';

type EventSource = 'logs' | 'spans' | 'events';

const GROUP_SUGGESTIONS: Record<EventSource, string[]> = {
  events: ['service', 'host', 'source', 'env', 'kind', 'alert_type', 'version'],
  logs: ['service', 'host', 'status', 'env', 'source', '@http.status_code'],
  spans: ['service', 'resource_name', 'operation_name', 'env', 'host', 'peer_service', 'version', '@http.status_code'],
};
const FIELD_SUGGESTIONS = ['@duration', '@http.status_code'];
const SEARCH_PLACEHOLDER: Record<EventSource, string> = {
  events: 'kind:deployment service:checkout alert_type:error',
  logs: 'service:payments status:error',
  spans: 'service:checkout env:prod',
};

function aggLabel(agg: MeasureAgg, source: EventSource): string {
  if (agg === 'count') return `count of ${source}`;
  if (agg === 'cardinality') return 'unique values of';
  if (agg === 'error_rate') return 'error rate';
  return `${agg} of`;
}

function EventQueryRow({
  query: q,
  source,
  hidden,
  canRemove,
  canDuplicate,
  autoFocus,
  fieldInvalid,
  onChange,
  onToggleHidden,
  onRemove,
  onDuplicate,
}: {
  query: NamedQuery;
  source: EventSource;
  hidden: boolean;
  canRemove: boolean;
  canDuplicate: boolean;
  autoFocus?: boolean;
  fieldInvalid?: boolean;
  onChange: (patch: Partial<NamedQuery>) => void;
  onToggleHidden: () => void;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const listId = useId();
  const parsed = useMemo(() => (q.query.trim() ? tryParseSearch(q.query) : null), [q.query]);
  const agg = q.measure?.agg ?? 'count';
  const needsField = agg !== 'count' && agg !== 'error_rate';
  const aggs = MEASURE_AGGS.filter((a) => source === 'events' ? a === 'count' : a !== 'error_rate' || source === 'spans');
  return (
    <div className="group/row flex flex-col gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-zinc-800/25" data-query={q.name}>
      <div className="flex items-start gap-2">
        <div className="flex h-8 shrink-0 items-center gap-1">
          <RowBadge name={q.name} kind="query" dim={hidden} />
          <IconButton size="sm" label={hidden ? 'Evaluate this query' : 'Evaluated query'} onClick={onToggleHidden} className={hidden ? 'text-zinc-600' : 'text-zinc-400'}>
            {hidden ? <EyeOff /> : <Eye />}
          </IconButton>
        </div>
        <div className={clsx('flex min-w-0 flex-1 flex-col gap-2', hidden && 'opacity-60')}>
          <input
            value={q.query}
            autoFocus={autoFocus}
            spellCheck={false}
            aria-label={`Search for query ${q.name}`}
            aria-invalid={parsed?.error ? true : undefined}
            placeholder={`${SEARCH_PLACEHOLDER[source]}  (empty matches all ${source})`}
            onChange={(e) => onChange({ query: e.target.value })}
            className={codeInputClass(Boolean(parsed?.error))}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              aria-label={`Measure for query ${q.name}`}
              className="w-auto min-w-32"
              value={agg}
              options={aggs.map((a) => ({ value: a, label: aggLabel(a, source) }))}
              onChange={(e) => onChange({ measure: { ...q.measure, agg: e.target.value as MeasureAgg } })}
            />
            {needsField && (
              <>
                <input
                  value={q.measure?.field ?? ''}
                  list={listId}
                  spellCheck={false}
                  aria-label={`Field to aggregate for query ${q.name}`}
                  aria-invalid={fieldInvalid || undefined}
                  placeholder="@duration"
                  onChange={(e) => onChange({ measure: { agg, field: e.target.value } })}
                  className={codeInputClass(fieldInvalid, 'w-40')}
                />
                <datalist id={listId}>
                  {FIELD_SUGGESTIONS.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </>
            )}
            <Keyword>by</Keyword>
            <div className="min-w-48 flex-1">
              <TagInput
                value={q.groupBy ?? []}
                onChange={(groupBy) => onChange({ groupBy })}
                suggestions={GROUP_SUGGESTIONS[source]}
                placeholder="Everything (add a tag to group)"
                max={4}
              />
            </div>
          </div>
          {source === 'spans' && (
            <Toggle
              size="sm"
              checked={Boolean(q.entryOnly)}
              onChange={(entryOnly) => onChange({ entryOnly: entryOnly || undefined })}
              label="Service entry spans only"
              description="Count each request once, at the span where it enters a service (as APM request and error metrics do)."
            />
          )}
        </div>
        <div className="flex h-8 shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
          <IconButton size="sm" label="Duplicate query" onClick={onDuplicate} disabled={!canDuplicate}>
            <CopyPlus />
          </IconButton>
          <IconButton size="sm" label="Remove query" onClick={onRemove} disabled={!canRemove} className="hover:text-rose-300">
            <Trash2 />
          </IconButton>
        </div>
      </div>
      {parsed?.error && (
        <div className="pl-[4.25rem]">
          <ErrorCaret text={q.query} position={parsed.error.position} error={parsed.error.message} />
        </div>
      )}
    </div>
  );
}

/** Keeps exactly one query evaluated when there is no formula (the first one already visible, else the first). */
function oneVisible(queries: NamedQuery[], prefer?: number): NamedQuery[] {
  const visible = queries.filter((q) => !q.hidden).length;
  if (visible === 1 && prefer === undefined) return queries;
  const keep =
    prefer ??
    Math.max(
      0,
      queries.findIndex((q) => !q.hidden),
    );
  return queries.map((q, i) => ({ ...q, hidden: i === keep ? undefined : true }));
}

export function QueryDefinition({ type, draft, onChange, issues }: { type: QueryMonitorType; draft: QueryDraft; onChange: (d: QueryDraft) => void; issues: DraftIssue[] }) {
  const source = MONITOR_QUERY_SOURCE[type];
  const queries = draft.queries;
  const formulaActive = draft.formula.trim() !== '';
  const [formulaOpen, setFormulaOpen] = useState(formulaActive);
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const showFormula = formulaOpen || formulaActive;
  const refs = useMemo(() => {
    if (!formulaActive) return null;
    try {
      return formulaRefs(parseFormula(draft.formula));
    } catch {
      return null;
    }
  }, [draft.formula, formulaActive]);
  const parses = useMemo(() => queries.map((q) => (q.source === 'metrics' && q.query.trim() ? tryParseMetricExpression(q.query) : null)), [queries]);

  const setQueries = (next: NamedQuery[]) => onChange(withQueries(type, draft, { queries: next }));
  const patch = (i: number, p: Partial<NamedQuery>) => setQueries(queries.map((q, j) => (j === i ? { ...q, ...p } : q)));
  // With a formula the formula decides what is evaluated; the eyes show which queries it uses.
  const isHidden = (q: NamedQuery) => (formulaActive ? Boolean(refs && !refs.includes(q.name)) : Boolean(q.hidden));
  const toggle = (i: number) => {
    if (!formulaActive) setQueries(oneVisible(queries, i));
  };
  const add = () => {
    const name = nextName(queries.map((q) => q.name));
    setQueries([...queries, { ...draftQuery({}, name, source), hidden: true }]);
    setFocusRow(name);
  };
  const duplicate = (i: number) => {
    const name = nextName(queries.map((q) => q.name));
    const copy: NamedQuery = { ...structuredClone(queries[i]!), name, hidden: true };
    setQueries([...queries.slice(0, i + 1), copy, ...queries.slice(i + 1)]);
  };
  const remove = (i: number) => {
    const next = queries.filter((_, j) => j !== i);
    setQueries(formulaActive || !next.length ? next : oneVisible(next));
  };
  const removeFormula = () => {
    setFormulaOpen(false);
    onChange(withQueries(type, draft, { formula: '', queries: oneVisible(queries) }));
  };

  const fieldIssue = (i: number) => issues.some((x) => x.path[0] === 'queries' && x.path[1] === i && x.path[2] === 'measure');
  // Rows show their own syntax errors; the formula row shows the formula's.
  const formulaIssues = issues.filter((x) => x.path[0] === 'formula');
  const rest = issues.filter((x) => !(x.path[0] === 'queries' && x.path[2] === 'query') && !(showFormula && x.path[0] === 'formula'));
  const evaluated = queries.find((q) => !q.hidden)?.name;
  const unused = refs ? queries.filter((q) => !refs.includes(q.name)).map((q) => q.name) : [];

  return (
    <div className="flex flex-col gap-1">
      <div className="-mx-2 flex flex-col gap-0.5">
        {queries.map((q, i) =>
          q.source === 'metrics' ? (
            <QueryRowEditor
              key={q.name}
              row={{ name: q.name, text: q.query }}
              parse={parses[i] ?? null}
              hidden={isHidden(q)}
              canRemove={queries.length > 1}
              canDuplicate={queries.length < MAX_MONITOR_QUERIES}
              autoFocus={focusRow === q.name}
              onChange={(text) => patch(i, { query: text })}
              onToggleHidden={() => toggle(i)}
              onRemove={() => remove(i)}
              onDuplicate={() => duplicate(i)}
            />
          ) : (
            <EventQueryRow
              key={q.name}
              query={q}
              source={source as EventSource}
              hidden={isHidden(q)}
              canRemove={queries.length > 1}
              canDuplicate={queries.length < MAX_MONITOR_QUERIES}
              autoFocus={focusRow === q.name}
              fieldInvalid={fieldIssue(i)}
              onChange={(p) => patch(i, p)}
              onToggleHidden={() => toggle(i)}
              onRemove={() => remove(i)}
              onDuplicate={() => duplicate(i)}
            />
          ),
        )}
        {showFormula && (
          <div className="flex flex-col gap-1 rounded-lg px-2 py-1.5">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-[3.25rem] shrink-0 items-center">
                <RowBadge name="ƒ" kind="formula" />
              </div>
              <input
                value={draft.formula}
                autoFocus={formulaOpen && !formulaActive}
                spellCheck={false}
                aria-label="Formula"
                aria-invalid={formulaIssues.length ? true : undefined}
                placeholder={queries.length > 1 ? `${queries[0]!.name} / ${queries[1]!.name} * 100` : `${queries[0]?.name ?? 'a'} * 100`}
                onChange={(e) => onChange(withQueries(type, draft, { formula: e.target.value }))}
                className={codeInputClass(formulaIssues.length > 0, 'min-w-0 flex-1')}
              />
              <IconButton size="sm" label="Remove formula" onClick={removeFormula} className="hover:text-rose-300">
                <Trash2 />
              </IconButton>
            </div>
            <IssueList issues={formulaIssues} className="pl-[3.75rem]" />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Button size="xs" variant="ghost" icon={<Plus />} onClick={add} disabled={queries.length >= MAX_MONITOR_QUERIES}>
          Add query
        </Button>
        {!showFormula && (
          <Button size="xs" variant="ghost" icon={<Sigma />} onClick={() => setFormulaOpen(true)}>
            Add formula
          </Button>
        )}
        <span className="text-[11px] text-zinc-500">
          {formulaActive
            ? unused.length
              ? `The formula is evaluated; ${unused.join(', ')} ${unused.length === 1 ? 'is' : 'are'} not used.`
              : 'The monitor evaluates the formula.'
            : queries.length > 1 && evaluated
              ? `Only ${evaluated} is evaluated: add a formula such as ${queries[0]!.name} / ${queries[1]!.name} * 100 to combine queries, or open another eye.`
              : null}
        </span>
      </div>
      <IssueList issues={rest} className="mt-1" />
    </div>
  );
}
