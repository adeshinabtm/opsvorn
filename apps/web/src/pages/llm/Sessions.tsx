import { clsx } from 'clsx';
import { AlertTriangle, ArrowUpRight, Bot, ClipboardCheck, MessagesSquare, User } from 'lucide-react';
import { type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { formatUsd, type LlmEvaluation, type LlmSessionDetail, type LlmSessionRow, type LlmSessionTurn } from '@shared/llm';
import { CopyButton, EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchBar } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Card, Spinner } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { formatDur } from '../apm/util';
import { useLlmSession, useLlmSessions } from './api';
import { ExpandableText } from './Conversation';
import { EvaluationValue } from './SpanView';
import {
  AppCell,
  Cost,
  FlagIcons,
  FlagList,
  formatTokens,
  interactionPath,
  LLM_RANGE,
  LlmFilterBar,
  LlmNav,
  ModelChip,
  Pager,
  Preview,
  sessionPath,
  SortHeader,
  useLlmFilters,
  useLlmLink,
  useLlmParam,
  useSortParam,
} from './util';

const PAGE_SIZE = 50;

const EXAMPLES: Array<[string, string]> = [
  ['status:error', 'Sessions with a failed interaction'],
  ['user:alice@example.com', 'One user'],
  ['flags:pii', 'Sessions where PII was detected'],
  ['cost:>0.1', 'Sessions with an expensive interaction'],
];

export function SessionList() {
  useDocumentTitle('LLM Observability · Sessions');
  const range = useTimeRange(LLM_RANGE);
  const { filters } = useLlmFilters();
  const [q, setQ] = useLlmParam('q');
  const [sort, setSort] = useSortParam('end:desc');
  const [pageParam, setPage] = useLlmParam('page', '1');
  const page = Math.max(1, Math.floor(Number(pageParam)) || 1);
  const offset = Math.min(10_000, (page - 1) * PAGE_SIZE);
  const sessions = useLlmSessions({ from: range.from, to: range.to, query: q, filters, sort, limit: PAGE_SIZE, offset });
  const navigate = useNavigate();
  const location = useLocation();
  const back = { back: location.pathname + location.search };
  const d = sessions.data;

  return (
    <>
      <PageHeader
        title="Sessions"
        description="Multi-turn conversations, grouped by the session or conversation id your instrumentation records."
        actions={
          <>
            <LlmFilterBar range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <LlmNav />
      <SearchBar
        className="mb-4"
        value={q}
        onSubmit={(v) => setQ(v)}
        placeholder="Find sessions by any interaction field, e.g. status:error or user:alice"
        examples={EXAMPLES}
      />
      {sessions.isLoading ? (
        <LoadingState />
      ) : sessions.error ? (
        <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
      ) : d && !d.rows.length ? (
        <Card>
          <EmptyState
            icon={<MessagesSquare />}
            title="No sessions in this time range"
            description={
              <>
                Interactions are grouped into sessions by <span className="font-mono text-zinc-400">gen_ai.conversation.id</span>,{' '}
                <span className="font-mono text-zinc-400">session.id</span> or{' '}
                <span className="font-mono text-zinc-400">traceloop.association.properties.session_id</span>. Set one of them on your spans to follow a
                conversation turn by turn.
              </>
            }
          />
        </Card>
      ) : d ? (
        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 border-b border-zinc-800/80 px-4 py-2.5 text-xs text-zinc-500">
            <span>
              <span className="tabular font-semibold text-zinc-200">{formatNumber(d.total)}</span> {d.total === 1 ? 'session' : 'sessions'}
            </span>
            {sessions.isFetching && <Spinner className="ml-auto size-3.5" />}
          </div>
          <Table>
            <THead>
              <TH>Session</TH>
              <TH>App · user</TH>
              <SortHeader field="interactions" sort={sort} onSort={setSort} className="text-right" also={{ field: 'errors', label: 'Errors' }}>
                Turns
              </SortHeader>
              <TH className="text-right">Length</TH>
              <SortHeader field="tokens" sort={sort} onSort={setSort} className="text-right">
                Tokens
              </SortHeader>
              <SortHeader field="cost" sort={sort} onSort={setSort} className="text-right">
                Cost
              </SortHeader>
              <SortHeader field="end" sort={sort} onSort={setSort}>
                Last turn
              </SortHeader>
            </THead>
            <tbody>
              {d.rows.map((s: LlmSessionRow) => (
                <TR key={s.sessionId} onClick={() => navigate(sessionPath(s.sessionId), { state: back })}>
                  <TD className="w-full max-w-0 min-w-56">
                    <div className="flex min-w-0 items-center gap-2">
                      <Link
                        to={sessionPath(s.sessionId)}
                        state={back}
                        onClick={(e) => e.stopPropagation()}
                        className="truncate font-mono text-[12px] text-zinc-200 hover:underline"
                        title={s.sessionId}
                      >
                        {s.sessionId}
                      </Link>
                      <FlagIcons flags={s.flags} />
                    </div>
                    <Preview text={s.firstInput} dim className="mt-0.5 text-xs" />
                  </TD>
                  <TD>
                    <AppCell app={s.mlApp}>
                      <div className="truncate text-xs text-zinc-500" title={s.userId ?? undefined}>
                        {s.userId ?? 'no user id'}
                      </div>
                    </AppCell>
                  </TD>
                  <TD
                    className="text-right whitespace-nowrap"
                    title={`${formatNumber(s.interactions)} ${s.interactions === 1 ? 'turn' : 'turns'} · ${formatNumber(s.calls)} model ${s.calls === 1 ? 'call' : 'calls'} · ${formatNumber(s.errors)} ${s.errors === 1 ? 'error' : 'errors'}`}
                  >
                    <div className="tabular">{formatNumber(s.interactions)}</div>
                    {s.errors > 0 && (
                      <div className="tabular mt-0.5 text-xs text-rose-300">
                        {formatNumber(s.errors)} {s.errors === 1 ? 'error' : 'errors'}
                      </div>
                    )}
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-400">{formatDur(Math.max(0, s.end - s.start))}</TD>
                  <TD className="tabular text-right">{formatTokens(s.totalTokens)}</TD>
                  <TD className="text-right">
                    <Cost value={s.costUsd} precise />
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(s.end)}>
                    {relativeTime(s.end)}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          <Pager offset={offset} limit={PAGE_SIZE} total={d.total} onOffset={(o) => setPage(String(Math.floor(o / PAGE_SIZE) + 1))} />
        </Card>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------ detail

export function SessionDetail() {
  const { sessionId = '' } = useParams();
  const q = useLlmSession(sessionId);
  const location = useLocation();
  const link = useLlmLink();
  const back = { to: (location.state as { back?: string } | null)?.back ?? link('/llm/sessions'), label: 'Sessions' };
  useDocumentTitle(`Session ${sessionId}`);

  if (q.isLoading) return <LoadingState />;
  if (q.error instanceof ApiError && q.error.status === 404)
    return (
      <>
        <PageHeader back={back} title="Session not found" />
        <Card>
          <EmptyState icon={<MessagesSquare />} title="No interactions for this session" description="It may be older than the LLM retention period." />
        </Card>
      </>
    );
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return <LoadedSession detail={q.data} back={back} />;
}

function LoadedSession({ detail, back }: { detail: LlmSessionDetail; back: { to: string; label: string } }) {
  const { session: s, turns, evaluations } = detail;
  const byTrace = new Map<string, LlmEvaluation[]>();
  for (const e of evaluations) byTrace.set(e.traceId, [...(byTrace.get(e.traceId) ?? []), e]);
  const dot = <span className="text-zinc-700">·</span>;
  return (
    <>
      <PageHeader
        back={back}
        className="mb-4"
        icon={<MessagesSquare />}
        title={<span className="font-mono text-lg">{s.sessionId}</span>}
        meta={
          <>
            <span className="text-zinc-300">{s.mlApp}</span>
            {s.userId && (
              <>
                {dot}
                <span className="inline-flex items-center gap-1">
                  <User className="size-3.5" />
                  {s.userId}
                </span>
              </>
            )}
            {dot}
            <span className="tabular">
              {formatDateTime(s.start)} – {formatDateTime(s.end)}
            </span>
            {dot}
            <span>{formatDur(Math.max(0, s.end - s.start))}</span>
          </>
        }
        actions={
          <CopyButton text={typeof window === 'undefined' ? s.sessionId : `${window.location.origin}${sessionPath(s.sessionId)}`} label="Copy link" size="sm" />
        }
      />
      <Card className="mb-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 lg:divide-x lg:divide-zinc-800/70">
        <Kpi label="Turns" value={formatNumber(s.interactions)} />
        <Kpi label="Model calls" value={formatNumber(s.calls)} />
        <Kpi label="Tokens" value={formatTokens(s.totalTokens)} />
        <Kpi label="Cost" value={formatUsd(s.costUsd, { precise: true })} />
        <Kpi label="Errors" value={<span className={s.errors ? 'text-rose-300' : undefined}>{formatNumber(s.errors)}</span>} />
        <Kpi
          label="Models"
          value={s.models.length ? <ModelChip model={s.models[0]} /> : '—'}
          sub={s.models.length > 1 ? `+${s.models.length - 1} more` : undefined}
        />
      </Card>
      {s.flags.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
          Checks in this session: <FlagList flags={s.flags} max={10} />
        </div>
      )}
      <div className="mx-auto max-w-4xl space-y-5">
        {turns.length < s.interactions && (
          <p className="text-center text-xs text-zinc-500">
            Showing the latest {formatNumber(turns.length)} of {pluralize(s.interactions, 'turn')}.
          </p>
        )}
        {turns.map((t, i) => (
          <Turn key={t.traceId} turn={t} n={s.interactions - turns.length + i + 1} evaluations={byTrace.get(t.traceId) ?? []} />
        ))}
      </div>
    </>
  );
}

function Kpi({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <div className="text-[11px] font-medium text-zinc-500">{label}</div>
      <div className="tabular mt-1 truncate text-[15px] font-semibold text-zinc-100">{value}</div>
      {sub && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

function Turn({ turn: t, n, evaluations }: { turn: LlmSessionTurn; n: number; evaluations: LlmEvaluation[] }) {
  return (
    <section aria-label={`Turn ${n}`}>
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-500">
        <span className="font-medium text-zinc-400">Turn {n}</span>
        <span className="tabular" title={formatDateTime(t.start, { second: '2-digit' })}>
          {formatDateTime(t.start, { second: '2-digit' })}
        </span>
        <span className="text-zinc-700">·</span>
        <span className="tabular">{formatDur(t.durationMs)}</span>
        <span className="text-zinc-700">·</span>
        <span className="tabular">
          {t.llmCalls} call{t.llmCalls === 1 ? '' : 's'} · {formatTokens(t.totalTokens)} tokens · {formatUsd(t.costUsd, { precise: true })}
        </span>
        <FlagList flags={t.flags} max={4} />
        <Link to={interactionPath(t.traceId)} className="ml-auto inline-flex items-center gap-0.5 font-medium text-accent-300 hover:underline">
          Open interaction
          <ArrowUpRight className="size-3.5" />
        </Link>
      </div>
      <div className="space-y-2">
        {t.user && <Bubble role="user" text={t.user} />}
        {t.assistant ? (
          <Bubble role="assistant" text={t.assistant} error={t.status === 'error'} />
        ) : t.status === 'error' ? (
          <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-200">
            <AlertTriangle className="size-3.5 shrink-0" />
            {t.name} failed before a response was produced.
          </div>
        ) : !t.user ? (
          <div className="rounded-lg border border-dashed border-zinc-800 px-3 py-2 text-xs text-zinc-500">
            {t.name}: no message content was recorded for this turn.
          </div>
        ) : null}
        {evaluations.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pl-9 text-[11px] text-zinc-500">
            <ClipboardCheck className="size-3.5" />
            {evaluations.map((e, i) => (
              <span key={`${e.label}-${i}`} className="inline-flex items-center gap-1">
                {e.label} <EvaluationValue evaluation={e} />
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Bubble({ role, text, error }: { role: 'user' | 'assistant'; text: string; error?: boolean }) {
  const user = role === 'user';
  const Icon = user ? User : Bot;
  return (
    <div className={clsx('flex items-start gap-2.5', user && 'flex-row-reverse')}>
      <span
        className={clsx(
          'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border',
          user ? 'border-sky-500/30 bg-sky-500/10 text-sky-300' : 'border-accent-500/30 bg-accent-500/10 text-accent-300',
        )}
        aria-label={role}
      >
        <Icon className="size-3.5" />
      </span>
      <div
        className={clsx(
          'max-w-[85%] min-w-0 rounded-xl border px-3.5 py-2.5 text-[13px] leading-relaxed',
          user ? 'rounded-tr-sm border-sky-500/20 bg-sky-500/[0.06] text-zinc-100' : 'rounded-tl-sm border-zinc-800 bg-zinc-900/70 text-zinc-200',
          error && 'border-rose-500/30',
        )}
      >
        <ExpandableText text={text} />
      </div>
    </div>
  );
}
