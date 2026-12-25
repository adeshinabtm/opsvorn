// The SQL editor page: the schema sidebar, the query with its {{params}} and time range, and the
// result as a sortable table, a chart or a pivot, with computed columns. The draft survives reloads.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  BookmarkPlus,
  CalendarClock,
  ChartLine,
  CircleCheck,
  CircleX,
  Download,
  Ellipsis,
  FileJson,
  FileSpreadsheet,
  Gauge,
  Grid3x3,
  Layers,
  Link2,
  Pencil,
  Play,
  Plus,
  Save,
  Sigma,
  Siren,
  Square,
  Table2,
  Terminal,
  TriangleAlert,
  Users,
  WandSparkles,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { CodeBlock, copyText, EmptyState, Tabs } from '../../components/data';
import { Field, Input, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { http } from '../../lib/api';
import { hasRole, useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, formatDuration, formatMs, formatNumber, pluralize, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import {
  cancelJob,
  explainQuery,
  explorerErrorText,
  isQueryError,
  KEY,
  runQuery,
  useExplorerSchema,
  useSavedQuery,
  validateQuery,
  type ExplainResult,
  type QueryResult,
  type QueryTimeRange,
  type ResultTab,
  type SavedQuery,
  type ValidateResult,
  type ViewSettings,
} from './api';
import { ComputedEditor } from './Computed';
import { applyComputed } from './expr';
import { PivotView } from './Pivot';
import { ResultChart } from './ResultChart';
import { ResultGrid } from './ResultGrid';
import { SchemaBrowser } from './SchemaBrowser';
import { SqlEditor, type SqlEditorHandle } from './SqlEditor';
import { BASE_KEYWORDS, detectParams, formatSql } from './sqlText';
import { downloadFile, ExplorerHeader, fileSlug, formatTimestamp, toCsv, toJsonRows } from './shared';

const DRAFT_KEY = 'opsvorn.explorer.draft.v1';
const LIMITS = [100, 1000, 10_000, 100_000];
const DEFAULT_LIMIT = 1000;
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform);
const RUN_KEYS = IS_MAC ? '⌘↵' : 'Ctrl+↵';

const STARTER_SQL = `-- SELECT over any telemetry or on-call table; ${IS_MAC ? 'Cmd' : 'Ctrl'}+Enter runs it.
-- Rows are limited to the time range picked above unless the query filters on time itself.
SELECT service,
       count(*) AS logs,
       count_if(status IN ('error', 'critical')) AS errors
FROM logs
GROUP BY service
ORDER BY errors DESC
LIMIT 20`;

interface Draft {
  sql: string;
  params: Record<string, string>;
  view: ViewSettings;
  queryId: string | null;
  limit: number;
}

function loadDraft(): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null') as Partial<Draft> | null;
    if (!d || typeof d.sql !== 'string') return null;
    return {
      sql: d.sql,
      params: d.params && typeof d.params === 'object' ? d.params : {},
      view: d.view && typeof d.view === 'object' ? d.view : {},
      queryId: typeof d.queryId === 'string' ? d.queryId : null,
      limit: LIMITS.includes(Number(d.limit)) ? Number(d.limit) : DEFAULT_LIMIT,
    };
  } catch {
    return null;
  }
}

/** Key order independent JSON, to compare view settings. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Only the {{params}} the query uses are sent and saved. */
function usedParams(sql: string, params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of detectParams(sql)) out[n] = params[n] ?? '';
  return out;
}

function defaultTab(view: ViewSettings): ResultTab {
  if (view.tab) return view.tab;
  if (view.chart && view.chart !== 'table') return 'chart';
  return view.pivot ? 'pivot' : 'table';
}

interface RunOutcome {
  sql: string;
  finishedAt: number;
  result?: QueryResult;
  error?: unknown;
}

export default function Editor() {
  const user = useUser();
  const canWrite = useCan('responder');
  const isAdmin = hasRole(user, 'admin');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const schema = useExplorerSchema();
  const tr = useTimeRange('1h', { refreshMs: null });
  const editor = useRef<SqlEditorHandle>(null);

  // ---------------------------------------------------------------- the draft
  const [initial] = useState(() => {
    const sqlParam = search.get('sql');
    const q = search.get('q');
    if (sqlParam !== null) return { draft: { sql: sqlParam, params: {}, view: {}, queryId: null, limit: DEFAULT_LIMIT } as Draft, load: null };
    const d = loadDraft();
    if (q && (!d || d.queryId !== q)) return { draft: { sql: '', params: {}, view: {}, queryId: q, limit: d?.limit ?? DEFAULT_LIMIT } as Draft, load: q };
    return { draft: d ?? { sql: STARTER_SQL, params: {}, view: {}, queryId: null, limit: DEFAULT_LIMIT }, load: null };
  });
  const [sql, setSql] = useState(initial.draft.sql);
  const [params, setParams] = useState<Record<string, string>>(initial.draft.params);
  const [view, setView] = useState<ViewSettings>(initial.draft.view);
  const [queryId, setQueryId] = useState<string | null>(initial.draft.queryId);
  const [limit, setLimit] = useState(initial.draft.limit);
  const pendingLoad = useRef<string | null>(initial.load);
  const savedQuery = useSavedQuery(queryId);
  const saved = savedQuery.data && savedQuery.data.id === queryId ? savedQuery.data : null;
  useDocumentTitle(saved?.name ? `${saved.name} · Data explorer` : 'Data explorer');

  // the one-shot ?sql= is applied; keep ?q= in step with the query being edited
  const urlQ = search.get('q');
  const urlHasSql = search.has('sql');
  useEffect(() => {
    if (!urlHasSql && urlQ === queryId) return;
    setSearch(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('sql');
        if (queryId) next.set('q', queryId);
        else next.delete('q');
        return next;
      },
      { replace: true },
    );
  }, [queryId, urlQ, urlHasSql, setSearch]);

  // a saved query opened by link
  useEffect(() => {
    if (!pendingLoad.current || pendingLoad.current !== queryId) return;
    if (savedQuery.data && savedQuery.data.id === queryId) {
      pendingLoad.current = null;
      setSql(savedQuery.data.sql);
      setParams(savedQuery.data.params);
      setView(savedQuery.data.view ?? {});
    } else if (savedQuery.error) {
      pendingLoad.current = null;
      toast.error(`Could not open the saved query: ${explorerErrorText(savedQuery.error)}`);
      setQueryId(null);
      setSql(STARTER_SQL);
    }
  }, [savedQuery.data, savedQuery.error, queryId]);

  useEffect(() => {
    if (pendingLoad.current) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ sql, params, view, queryId, limit } satisfies Draft));
      } catch {
        /* storage full or disabled */
      }
    }, 300);
    return () => clearTimeout(t);
  }, [sql, params, view, queryId, limit]);

  const paramNames = useMemo(() => detectParams(sql), [sql]);
  const sentParams = useMemo(() => usedParams(sql, params), [sql, params]);
  const paramsKey = stable(sentParams);
  const dirty = saved ? saved.sql !== sql || stable(usedParams(saved.sql, saved.params)) !== paramsKey || stable(saved.view ?? {}) !== stable(view) : false;

  /** The picked range as of now: relative presets end now. */
  const range = useCallback(() => {
    if (!tr.preset) return { from: tr.from, to: tr.to };
    const to = Date.now();
    return { from: to - (tr.to - tr.from), to };
  }, [tr.preset, tr.from, tr.to]);

  // ---------------------------------------------------------------- validation while typing
  const [check, setCheck] = useState<{ sql: string; result: ValidateResult | null; failed: string | null } | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!sql.trim()) {
      setCheck(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setChecking(true);
      validateQuery({ sql, params: JSON.parse(paramsKey) as Record<string, string>, ...range() }, ctrl.signal)
        .then((result) => !ctrl.signal.aborted && setCheck({ sql, result, failed: null }))
        .catch((err) => !ctrl.signal.aborted && setCheck({ sql, result: null, failed: explorerErrorText(err) }))
        .finally(() => !ctrl.signal.aborted && setChecking(false));
    }, 650);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [sql, paramsKey, range]);

  // ---------------------------------------------------------------- running
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);
  const [running, setRunning] = useState<{ startedAt: number; cancelling: boolean } | null>(null);
  const seq = useRef(0);
  const ctrl = useRef<AbortController | null>(null);
  const job = useRef<{ id: string | null; cancel: boolean }>({ id: null, cancel: false });
  const latest = useRef({ sql, sentParams, limit, queryId });
  latest.current = { sql, sentParams, limit, queryId };

  const stopCurrent = useCallback(() => {
    ctrl.current?.abort();
    if (job.current.id) void cancelJob(job.current.id).catch(() => {});
    job.current = { id: null, cancel: false };
  }, []);

  const run = useCallback(async () => {
    const { sql: text, sentParams: p, limit: lim, queryId: qid } = latest.current;
    if (!text.trim()) return;
    stopCurrent();
    const mine = ++seq.current;
    const c = new AbortController();
    ctrl.current = c;
    const j = { id: null as string | null, cancel: false };
    job.current = j;
    setRunning({ startedAt: Date.now(), cancelling: false });
    try {
      const result = await runQuery(
        { sql: text, params: p, ...range(), limit: lim, queryId: qid ?? undefined },
        {
          signal: c.signal,
          onJob: (id) => {
            j.id = id;
            if (j.cancel || mine !== seq.current) void cancelJob(id).catch(() => {});
          },
        },
      );
      if (mine !== seq.current) return;
      setOutcome({ sql: text, finishedAt: Date.now(), result });
    } catch (error) {
      if (mine !== seq.current) return;
      setOutcome({ sql: text, finishedAt: Date.now(), error });
    } finally {
      if (mine === seq.current) {
        setRunning(null);
        ctrl.current = null;
        job.current = { id: null, cancel: false };
        void qc.invalidateQueries({ queryKey: [KEY, 'history'] });
      }
    }
  }, [qc, range, stopCurrent]);

  const cancel = useCallback(() => {
    const j = job.current;
    j.cancel = true;
    setRunning((r) => (r ? { ...r, cancelling: true } : r));
    // a job id arrives within ~1.5 s when the query is slow; it is cancelled then (see onJob)
    if (j.id) void cancelJob(j.id).catch(() => {});
  }, []);

  useEffect(
    () => () => {
      seq.current++;
      stopCurrent();
    },
    [stopCurrent],
  );

  // a new time range re-runs a query that has a result
  const rangeKey = `${tr.preset ?? ''}|${tr.from}|${tr.to}`;
  const lastRange = useRef(rangeKey);
  useEffect(() => {
    if (lastRange.current === rangeKey) return;
    lastRange.current = rangeKey;
    if (outcome && !running) void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeKey]);

  // ---------------------------------------------------------------- saving
  const [saveModal, setSaveModal] = useState<null | 'create' | 'details'>(null);
  const [savingNow, setSavingNow] = useState(false);

  const applySaved = useCallback(
    (q: SavedQuery) => {
      qc.setQueryData([KEY, 'queries', q.id], q);
      void qc.invalidateQueries({ queryKey: [KEY, 'queries'], exact: true });
    },
    [qc],
  );

  const save = useCallback(async () => {
    if (!canWrite) return;
    if (!saved || !saved.canEdit) {
      setSaveModal('create');
      return;
    }
    setSavingNow(true);
    try {
      const q = await http.patch<SavedQuery>(`/explorer/queries/${saved.id}`, { sql, params: sentParams, view });
      applySaved(q);
      toast.success(`Saved “${q.name}”`);
    } catch (err) {
      toast.error(explorerErrorText(err));
    } finally {
      setSavingNow(false);
    }
  }, [canWrite, saved, sql, sentParams, view, applySaved]);

  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        if (document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---------------------------------------------------------------- loading other queries
  const confirmDiscard = useCallback(async () => {
    if (!dirty) return true;
    return confirmDialog({ title: 'Discard unsaved changes?', message: `“${saved?.name}” has changes that are not saved.`, confirmLabel: 'Discard', danger: true });
  }, [dirty, saved]);

  const replaceText = (text: string) => {
    if (editor.current) editor.current.replaceAll(text);
    else setSql(text);
  };

  const openSaved = async (q: SavedQuery) => {
    if (q.id === queryId) return;
    if (!(await confirmDiscard())) return;
    pendingLoad.current = null;
    qc.setQueryData([KEY, 'queries', q.id], q);
    setQueryId(q.id);
    replaceText(q.sql);
    setParams(q.params);
    setView(q.view ?? {});
    setOutcome(null);
  };

  const loadText = async (text: string, p?: Record<string, string>, v?: ViewSettings) => {
    if (!(await confirmDiscard())) return;
    pendingLoad.current = null;
    setQueryId(null);
    replaceText(text);
    setParams(p ?? {});
    setView(v ?? {});
    setOutcome(null);
  };

  const newQuery = async () => {
    if (!(await confirmDiscard())) return;
    pendingLoad.current = null;
    setQueryId(null);
    replaceText('SELECT \nFROM ');
    setParams({});
    setView({});
    setOutcome(null);
    setTimeout(() => editor.current?.select(7, 7), 0);
  };

  // ---------------------------------------------------------------- explain
  const [explain, setExplain] = useState<ExplainState>({ open: false, loading: false, result: null, error: null });
  const runExplain = async () => {
    if (!sql.trim()) return;
    setExplain({ open: true, loading: true, result: null, error: null });
    try {
      const result = await explainQuery({ sql, params: sentParams, ...range() });
      setExplain({ open: true, loading: false, result, error: null });
    } catch (err) {
      setExplain({ open: true, loading: false, result: null, error: { message: explorerErrorText(err), offset: isQueryError(err) ? (err.position?.offset ?? null) : null } });
    }
  };

  // ---------------------------------------------------------------- derived display state
  const keywordSet = useMemo(() => new Set([...BASE_KEYWORDS, ...(schema.data?.keywords ?? []).map((k) => k.toLowerCase())]), [schema.data]);
  const fnSet = useMemo(() => new Set((schema.data?.functions ?? []).flatMap((f) => [f.name.toLowerCase(), ...(f.aliases ?? []).map((a) => a.toLowerCase())])), [schema.data]);
  const format = () => {
    const out = formatSql(sql, keywordSet, fnSet);
    if (out !== sql) replaceText(out);
  };

  const runError = outcome?.error;
  const errorForEditor = useMemo(() => {
    if (isQueryError(runError) && runError.position && outcome?.sql === sql) return { offset: runError.position.offset, message: runError.message };
    if (check?.sql === sql && check.result && !check.result.ok && check.result.position) return { offset: check.result.position.offset, message: check.result.error ?? 'Invalid query' };
    return null;
  }, [runError, outcome?.sql, sql, check]);

  const jumpTo = (offset: number) => {
    const end = /^[\w.]+/.exec(sql.slice(offset))?.[0].length ?? 1;
    editor.current?.select(offset, offset + Math.max(1, end));
  };

  const shareLink = () => {
    const url = saved ? `${location.origin}/explorer?q=${saved.id}` : `${location.origin}/explorer?sql=${encodeURIComponent(sql)}`;
    void copyText(url).then((ok) => ok && toast.success('Link copied'));
  };

  const copyCurl = () => {
    const body = JSON.stringify({ sql, params: sentParams, ...range(), limit });
    const cmd = `curl -X POST "${location.origin}/api/v1/explorer/query" \\\n  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \\\n  -d '${body.replace(/'/g, `'\\''`)}'`;
    void copyText(cmd).then((ok) => ok && toast.success('cURL command copied'));
  };

  const moreItems = [
    { label: 'New query', icon: <Plus />, onClick: () => void newQuery() },
    ...(canWrite
      ? [
          { label: 'Save as…', icon: <BookmarkPlus />, onClick: () => setSaveModal('create' as const) },
          ...(saved?.canEdit ? [{ label: 'Name & sharing…', icon: <Pencil />, onClick: () => setSaveModal('details' as const) }] : []),
          'divider' as const,
          { label: 'Create SQL monitor', icon: <Siren />, onClick: () => navigate('/explorer/monitors', { state: { monitorDraft: { sql, params: sentParams, name: saved?.name ?? '', queryId: saved?.id ?? null } } }) },
          { label: 'Save as view', icon: <Layers />, onClick: () => navigate('/explorer/tables', { state: { viewDraft: { sql, params: sentParams } } }) },
          {
            label: 'Schedule report',
            icon: <CalendarClock />,
            disabled: !saved,
            hint: saved ? undefined : 'Save first',
            onClick: () => saved && navigate('/explorer/reports', { state: { reportDraft: { queryId: saved.id, name: saved.name } } }),
          },
        ]
      : []),
    'divider' as const,
    { label: 'Copy link', icon: <Link2 />, onClick: shareLink },
    { label: 'Copy as cURL', icon: <Terminal />, onClick: copyCurl },
  ];

  return (
    <div>
      <ExplorerHeader
        tab="editor"
        actions={
          <Button size="sm" icon={<Plus />} onClick={() => void newQuery()}>
            New query
          </Button>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[272px_minmax(0,1fr)]">
        <SchemaBrowser
          className="h-80 lg:sticky lg:top-[4.5rem] lg:h-[calc(100vh-6rem)]"
          schema={schema.data}
          schemaLoading={schema.isLoading}
          onInsert={(text) => editor.current?.insert(text)}
          onOpenSaved={(q) => void openSaved(q)}
          onLoad={(text, p, v) => void loadText(text, p, v)}
          activeQueryId={queryId}
        />
        <div className="flex min-w-0 flex-col gap-4">
          <Card className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate text-[13px] font-semibold text-zinc-100" title={saved?.description || undefined}>
                  {saved?.name ?? (queryId && savedQuery.isLoading ? 'Loading…' : 'Untitled query')}
                </span>
                {dirty && <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="Unsaved changes" />}
                {saved?.shared && (
                  <Badge tone="sky" icon={<Users />} title="Everyone can see and run this query">
                    Shared
                  </Badge>
                )}
                {saved && !saved.canEdit && <Badge tone="neutral">Read only</Badge>}
              </div>
              <TimeRangePicker value={tr} liveControl={false} />
              <Select
                aria-label="Row limit"
                title="Most rows to return"
                className="w-[7.5rem]"
                value={String(limit)}
                onChange={(e) => setLimit(Number(e.target.value))}
                options={LIMITS.map((n) => ({ value: String(n), label: countOf(n, 'row') }))}
              />
              {running ? (
                <Button variant="danger" icon={<Square />} loading={running.cancelling} onClick={cancel}>
                  {running.cancelling ? 'Cancelling…' : 'Cancel'}
                </Button>
              ) : (
                <Button variant="primary" icon={<Play />} onClick={() => void run()} disabled={!sql.trim()} title={`Run (${RUN_KEYS})`}>
                  Run
                  <span className="ml-0.5 hidden text-[10px] font-normal opacity-70 sm:inline">{RUN_KEYS}</span>
                </Button>
              )}
            </div>
            <SqlEditor
              ref={editor}
              value={sql}
              onChange={setSql}
              onRun={() => void run()}
              schema={schema.data}
              error={errorForEditor}
              rows={12}
              bare
              placeholder="SELECT … FROM logs"
            />
            {paramNames.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 bg-zinc-950/30 px-3 py-2">
                <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Parameters</span>
                {paramNames.map((n) => (
                  <label key={n} className="flex items-center gap-1.5">
                    <span className="font-mono text-xs text-violet-300">{`{{${n}}}`}</span>
                    <Input inputSize="sm" className="w-44" value={params[n] ?? ''} placeholder="value" onChange={(e) => setParams((p) => ({ ...p, [n]: e.target.value }))} />
                  </label>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/70 px-3 py-1.5">
              <ValidationLine sql={sql} check={check} checking={checking} onJump={jumpTo} />
              <Button size="sm" variant="ghost" icon={<WandSparkles />} onClick={format} disabled={!sql.trim()}>
                Format
              </Button>
              <Button size="sm" variant="ghost" icon={<Gauge />} onClick={() => void runExplain()} disabled={!sql.trim()}>
                Explain
              </Button>
              {canWrite && (
                <Button size="sm" icon={<Save />} loading={savingNow} onClick={() => void save()} title={`Save (${IS_MAC ? '⌘' : 'Ctrl+'}S)`} disabled={!sql.trim()}>
                  {saved?.canEdit ? 'Save' : 'Save…'}
                </Button>
              )}
              <Menu
                width="w-56"
                trigger={({ toggle, open }) => (
                  <Button size="sm" variant="ghost" aria-label="More query actions" aria-expanded={open} onClick={toggle} icon={<Ellipsis />} />
                )}
                items={moreItems}
              />
            </div>
          </Card>

          <ResultPanel
            outcome={outcome}
            running={running}
            onCancel={cancel}
            view={view}
            setView={setView}
            fileBase={fileSlug(saved?.name ?? 'query')}
            onJump={outcome?.sql === sql ? jumpTo : undefined}
          />
        </div>
      </div>

      <SaveQueryModal
        mode={saveModal}
        onClose={() => setSaveModal(null)}
        saved={saved}
        body={{ sql, params: sentParams, view }}
        onSaved={(q) => {
          applySaved(q);
          pendingLoad.current = null;
          setQueryId(q.id);
          setSaveModal(null);
        }}
      />
      <ExplainModal state={explain} isAdmin={isAdmin} onClose={() => setExplain((e) => ({ ...e, open: false }))} onJump={jumpTo} />
    </div>
  );
}

// ------------------------------------------------------------------ validation status

function ValidationLine({
  sql,
  check,
  checking,
  onJump,
}: {
  sql: string;
  check: { sql: string; result: ValidateResult | null; failed: string | null } | null;
  checking: boolean;
  onJump: (offset: number) => void;
}) {
  let body: ReactNode;
  if (!sql.trim()) body = <span className="text-zinc-500">Write a query, or load one from Examples.</span>;
  else if (!check || (checking && check.sql !== sql))
    body = (
      <span className="flex items-center gap-1.5 text-zinc-500">
        <Spinner className="size-3" />
        Checking…
      </span>
    );
  else if (check.failed) body = <span className="text-zinc-500">Could not check the query: {check.failed}</span>;
  else if (check.result && !check.result.ok) {
    const r = check.result;
    body = (
      <span className="flex min-w-0 items-center gap-1.5 text-rose-300">
        <CircleX className="size-3.5 shrink-0" />
        {r.position ? (
          <button type="button" className="shrink-0 cursor-pointer font-medium underline decoration-rose-500/40 underline-offset-2 hover:decoration-rose-300" onClick={() => onJump(r.position!.offset)}>
            Line {r.position.line}:{r.position.column}
          </button>
        ) : null}
        <span className="truncate" title={r.error}>
          {r.error}
        </span>
      </span>
    );
  } else if (check.result) {
    const r = check.result;
    const warnings = r.warnings ?? [];
    body = (
      <span className={clsx('flex min-w-0 flex-wrap items-center gap-2', check.sql !== sql ? 'text-zinc-500' : 'text-zinc-400')}>
        <CircleCheck className="size-3.5 shrink-0 text-emerald-400" />
        <span className="min-w-0 wrap-anywhere">
          {pluralize(r.columns?.length ?? 0, 'column')}
          {r.tables?.length ? ` from ${r.tables.join(', ')}` : ''}
        </span>
        {r.timeRanges && r.timeRanges.length > 0 && <span className="truncate text-zinc-500">· {r.timeRanges.map(rangeText).join(' · ')}</span>}
        {warnings.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-amber-300" title={warnings.join('\n')}>
            <TriangleAlert className="size-3.5" />
            {pluralize(warnings.length, 'warning')}
          </span>
        )}
      </span>
    );
  }
  return <div className="flex min-w-0 flex-1 basis-52 items-center text-xs" aria-live="polite">{body}</div>;
}

function rangeText(r: QueryTimeRange): string {
  const span = r.to ? new Date(r.to).getTime() - new Date(r.from).getTime() : Date.now() - new Date(r.from).getTime();
  const src = r.source === 'where' ? 'from WHERE' : r.source === 'picker' ? 'picked range' : 'default window';
  return `${r.alias === r.table ? r.table : `${r.table} ${r.alias}`}: ${formatDuration(span / 1000)} (${src})`;
}

// ------------------------------------------------------------------ results

const ERROR_TITLES: Record<string, string> = {
  invalid: 'The query is not valid',
  timeout: 'The query timed out',
  cancelled: 'The query was cancelled',
  too_costly: 'The query would be too expensive',
  too_large: 'The result is too large',
  busy: 'Too many queries are running',
};

const ERROR_HINTS: Record<string, string> = {
  timeout: 'Narrow the time range, filter on more columns, or aggregate before returning rows.',
  too_costly: 'Narrow the time range, add filters, or aggregate. Explain shows the estimated cost.',
  too_large: 'Select fewer columns or lower the row limit.',
  busy: 'Wait for your other queries to finish, or cancel them.',
};

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, []);
  return <span className="tabular">{formatMs(now - since)}</span>;
}

function ResultPanel({
  outcome,
  running,
  onCancel,
  view,
  setView,
  fileBase,
  onJump,
}: {
  outcome: RunOutcome | null;
  running: { startedAt: number; cancelling: boolean } | null;
  onCancel: () => void;
  view: ViewSettings;
  setView: (fn: (v: ViewSettings) => ViewSettings) => void;
  fileBase: string;
  onJump?: (offset: number) => void;
}) {
  const [computedOpen, setComputedOpen] = useState(false);
  const result = outcome?.result;
  const computed = useMemo(() => view.computed ?? [], [view.computed]);
  const shown = useMemo(() => (result ? applyComputed(result.columns, result.rows, computed) : null), [result, computed]);
  const tab = defaultTab(view);

  if (!outcome && !running) {
    return (
      <Card className="py-6">
        <EmptyState
          icon={<Play />}
          title="Run a query to see results"
          description={
            <>
              Press <span className="font-mono text-zinc-300">{RUN_KEYS}</span> in the editor. Click a table or column in the schema to insert it, or open an example. Results can be charted, pivoted and
              extended with computed columns.
            </>
          }
        />
      </Card>
    );
  }

  if (!outcome && running) {
    return (
      <Card className="flex flex-col items-center gap-3 py-14 text-sm text-zinc-400">
        <Spinner className="size-5" />
        <div>
          Running… <Elapsed since={running.startedAt} />
        </div>
        <Button size="sm" variant="ghost" icon={<Square />} onClick={onCancel} loading={running.cancelling}>
          Cancel
        </Button>
      </Card>
    );
  }

  const runningStrip = running && (
    <div className="flex items-center gap-2 border-b border-accent-500/20 bg-accent-500/5 px-3 py-1.5 text-xs text-accent-200">
      <Spinner className="size-3" />
      Running… <Elapsed since={running.startedAt} />
      <button type="button" className="ml-auto cursor-pointer text-zinc-400 hover:text-zinc-100" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );

  if (outcome?.error !== undefined) {
    const err = outcome.error;
    const code = isQueryError(err) ? err.code : null;
    const pos = isQueryError(err) ? err.position : null;
    const tone = code === 'cancelled' ? 'neutral' : code === 'timeout' || code === 'too_costly' || code === 'busy' ? 'amber' : 'rose';
    return (
      <Card className="overflow-hidden">
        {runningStrip}
        <div className="flex items-start gap-3 p-4">
          {tone === 'rose' ? <CircleX className="mt-0.5 size-5 shrink-0 text-rose-400" /> : <TriangleAlert className={clsx('mt-0.5 size-5 shrink-0', tone === 'amber' ? 'text-amber-400' : 'text-zinc-500')} />}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-zinc-100">{(code && ERROR_TITLES[code]) ?? 'The query failed'}</div>
            <p className="mt-1 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-zinc-300">{explorerErrorText(err)}</p>
            {pos && onJump && (
              <button type="button" onClick={() => onJump(pos.offset)} className="mt-2 cursor-pointer text-xs font-medium text-accent-300 hover:text-accent-200">
                Show line {pos.line}, column {pos.column} in the editor
              </button>
            )}
            {code && ERROR_HINTS[code] && <p className="mt-2 text-xs text-zinc-500">{ERROR_HINTS[code]}</p>}
          </div>
        </div>
      </Card>
    );
  }

  if (!result || !shown) return null;
  const s = result.stats;
  const computedErrors = Object.entries(shown.errors);
  const stamp = new Date(outcome!.finishedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');

  return (
    <Card className="min-w-0 overflow-hidden">
      {runningStrip}
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-zinc-800 px-3">
        <Tabs<ResultTab>
          className="border-b-0"
          value={tab}
          onChange={(t) => setView((v) => ({ ...v, tab: t }))}
          tabs={[
            { value: 'table', label: 'Table', icon: <Table2 />, count: s.rowCount },
            { value: 'chart', label: 'Chart', icon: <ChartLine /> },
            { value: 'pivot', label: 'Pivot', icon: <Grid3x3 /> },
          ]}
        />
        <div className="flex items-center gap-1 py-1.5">
          <Button size="xs" variant="ghost" icon={<Sigma />} onClick={() => setComputedOpen(true)} title="Spreadsheet-style formulas over the result, computed in the browser">
            Computed{computed.length ? ` (${computed.length})` : ''}
          </Button>
          <Menu
            width="w-44"
            trigger={({ toggle, open }) => (
              <Button size="xs" variant="ghost" icon={<Download />} aria-expanded={open} onClick={toggle}>
                Export
              </Button>
            )}
            items={[
              { label: 'CSV', icon: <FileSpreadsheet />, onClick: () => downloadFile(`${fileBase}-${stamp}.csv`, toCsv(shown.columns, shown.rows), 'text/csv;charset=utf-8') },
              { label: 'JSON', icon: <FileJson />, onClick: () => downloadFile(`${fileBase}-${stamp}.json`, toJsonRows(shown.columns, shown.rows), 'application/json') },
            ]}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800/70 bg-zinc-950/30 px-3 py-1.5 text-[11px] text-zinc-500">
        <span className="tabular text-zinc-300">{pluralize(s.rowCount, 'row')}</span>
        {s.truncated && (
          <Badge tone="amber" title="The result was cut at the row limit; raise it or aggregate">
            limit {formatNumber(s.limit)} reached
          </Badge>
        )}
        <span className="tabular" title="Time spent in the database">
          {formatMs(s.elapsedMs)}
        </span>
        {s.planCost !== null && (
          <span className="tabular" title="Estimated plan cost">
            cost {formatCompact(s.planCost)}
          </span>
        )}
        <span className="tabular">{formatBytes(s.bytes)}</span>
        {s.timeRanges.map((r) => (
          <span key={`${r.alias}:${r.source}`} className="tabular" title={`${r.table} as ${r.alias}: ${formatTimestamp(r.from)} → ${r.to ? formatTimestamp(r.to) : 'now'} (${r.source})`}>
            {rangeText(r)}
          </span>
        ))}
        <span className="ml-auto">ran {formatTimestamp(new Date(outcome!.finishedAt).toISOString())}</span>
      </div>
      {(s.warnings.length > 0 || computedErrors.length > 0) && (
        <ul className="flex flex-col gap-1 border-b border-amber-500/15 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
          {s.warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {w}
            </li>
          ))}
          {computedErrors.map(([name, msg]) => (
            <li key={name} className="flex items-start gap-1.5">
              <Sigma className="mt-0.5 size-3.5 shrink-0" />
              Computed column {name}: {msg}
            </li>
          ))}
        </ul>
      )}
      {shown.rows.length === 0 && tab !== 'table' ? (
        <EmptyState compact title="No rows" description="The query returned no rows for this time range." />
      ) : tab === 'table' ? (
        <ResultGrid columns={shown.columns} rows={shown.rows} computedStart={computed.length ? result.columns.length : undefined} className="rounded-none border-0" />
      ) : tab === 'chart' ? (
        <ResultChart columns={shown.columns} rows={shown.rows} view={view} onChange={(patch) => setView((v) => ({ ...v, ...patch }))} />
      ) : (
        <PivotView columns={shown.columns} rows={shown.rows} pivot={view.pivot} onChange={(p) => setView((v) => ({ ...v, pivot: p }))} fileName={`${fileBase}-pivot-${stamp}.csv`} />
      )}
      <ComputedEditor
        open={computedOpen}
        onClose={() => setComputedOpen(false)}
        columns={result.columns}
        rows={result.rows}
        value={computed}
        onSave={(c) => {
          setView((v) => ({ ...v, computed: c.length ? c : undefined }));
          setComputedOpen(false);
        }}
      />
    </Card>
  );
}

// ------------------------------------------------------------------ save and explain

export function SaveQueryModal({
  mode,
  onClose,
  saved,
  body,
  onSaved,
}: {
  mode: null | 'create' | 'details';
  onClose: () => void;
  saved: SavedQuery | null;
  body: { sql: string; params: Record<string, string>; view: ViewSettings };
  onSaved: (q: SavedQuery) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!mode) return;
    setError(null);
    if (mode === 'details' && saved) {
      setName(saved.name);
      setDescription(saved.description);
      setShared(saved.shared);
    } else {
      setName(saved ? `${saved.name} (copy)` : '');
      setDescription(saved?.description ?? '');
      setShared(false);
    }
  }, [mode, saved]);

  const submit = async () => {
    if (!name.trim()) return setError('Give the query a name');
    setBusy(true);
    setError(null);
    try {
      const q =
        mode === 'details' && saved
          ? await http.patch<SavedQuery>(`/explorer/queries/${saved.id}`, { name: name.trim(), description, shared })
          : await http.post<SavedQuery>('/explorer/queries', { ...body, name: name.trim(), description, shared });
      toast.success(mode === 'details' ? 'Query updated' : `Saved “${q.name}”`);
      onSaved(q);
    } catch (err) {
      setError(explorerErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={mode !== null}
      onClose={onClose}
      title={mode === 'details' ? 'Name & sharing' : 'Save query'}
      description={mode === 'details' ? undefined : 'Saved queries can be shared, scheduled as reports and used by SQL monitors and dashboard widgets.'}
      icon={<BookmarkPlus />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>
            {mode === 'details' ? 'Save changes' : 'Save query'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" required htmlFor="sq-name" error={error}>
          <Input id="sq-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} placeholder="Checkout errors by customer tier" />
        </Field>
        <Field label="Description" htmlFor="sq-desc">
          <Textarea id="sq-desc" rows={3} value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} placeholder="What the query answers, and for whom" />
        </Field>
        <Toggle checked={shared} onChange={setShared} label="Share with everyone" description="Shared queries are listed for all users; only you and admins can change them." />
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

interface ExplainState {
  open: boolean;
  loading: boolean;
  result: ExplainResult | null;
  error: { message: string; offset: number | null } | null;
}

function ExplainModal({ state, isAdmin, onClose, onJump }: { state: ExplainState; isAdmin: boolean; onClose: () => void; onJump: (offset: number) => void }) {
  const r = state.result;
  const pct = r ? Math.min(100, (r.cost / Math.max(1, r.maxCost)) * 100) : 0;
  return (
    <Modal open={state.open} onClose={onClose} title="Query plan estimate" description="What the database expects this query to cost, before running it." icon={<Gauge />} size="lg">
      {state.loading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-zinc-400">
          <Spinner /> Estimating…
        </div>
      ) : state.error ? (
        <div className="flex items-start gap-2 rounded-md border border-rose-500/25 bg-rose-500/5 p-3 text-sm text-rose-200">
          <CircleX className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            <p className="font-mono text-xs break-words whitespace-pre-wrap">{state.error.message}</p>
            {state.error.offset !== null && (
              <button
                type="button"
                className="mt-1 cursor-pointer text-xs text-accent-300 hover:text-accent-200"
                onClick={() => {
                  onClose();
                  onJump(state.error!.offset!);
                }}
              >
                Show in the editor
              </button>
            )}
          </div>
        </div>
      ) : r ? (
        <div className="flex flex-col gap-4 text-sm">
          <div>
            <div className="mb-1.5 flex items-baseline justify-between text-xs text-zinc-400">
              <span>
                Estimated cost <span className="tabular font-semibold text-zinc-100">{formatCompact(r.cost)}</span> of the {formatCompact(r.maxCost)} allowed
              </span>
              <span className="tabular">{pct.toFixed(pct < 1 ? 2 : 0)}%</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
              <div className={clsx('h-full rounded-full', r.tooCostly ? 'bg-rose-500' : pct > 60 ? 'bg-amber-400' : 'bg-emerald-500')} style={{ width: `${Math.max(1, pct)}%` }} />
            </div>
            {r.tooCostly && <p className="mt-2 text-xs text-rose-300">This query would be refused. {ERROR_HINTS.too_costly}</p>}
          </div>
          <div className="grid grid-cols-3 gap-3">
            <MiniStat label="Estimated rows" value={formatNumber(r.rows)} />
            <MiniStat label="Row width" value={formatBytes(r.width)} />
            <MiniStat label="Tables" value={r.tables.join(', ') || '—'} />
          </div>
          {r.timeRanges.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-medium text-zinc-400">Time ranges</div>
              <ul className="flex flex-col gap-1 text-xs text-zinc-300">
                {r.timeRanges.map((t) => (
                  <li key={`${t.alias}:${t.source}`} className="tabular">
                    <span className="font-mono text-zinc-100">{t.alias}</span> {formatTimestamp(t.from)} → {t.to ? formatTimestamp(t.to) : 'now'}{' '}
                    <span className="text-zinc-500">({t.source === 'where' ? 'from the WHERE clause' : t.source === 'picker' ? 'the picked range' : 'the default window'})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {r.warnings.length > 0 && (
            <ul className="flex flex-col gap-1 rounded-md border border-amber-500/20 bg-amber-500/5 p-2.5 text-xs text-amber-200">
              {r.warnings.map((w) => (
                <li key={w} className="flex gap-1.5">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  {w}
                </li>
              ))}
            </ul>
          )}
          {isAdmin && r.sql && <CodeBlock label="Generated SQL (admins only)" code={r.sql} wrap />}
          {isAdmin && r.plan !== undefined && <CodeBlock label="Plan (admins only)" code={JSON.stringify(r.plan, null, 2)} />}
        </div>
      ) : null}
    </Modal>
  );
}

function MiniStat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-950/40 px-3 py-2">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="tabular mt-0.5 truncate text-sm font-semibold text-zinc-100">{value}</div>
    </div>
  );
}
