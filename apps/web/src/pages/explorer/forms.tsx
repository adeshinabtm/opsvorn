// Pieces shared by the explorer's create and edit forms: a SQL field with its {{params}} and a live
// check of the query, time-range choices, owner names, cron text and drafts handed over by the editor.
import { CircleCheck, CircleX, TriangleAlert } from 'lucide-react';
import { forwardRef, useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Input } from '../../components/form';
import { Spinner } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useUsers } from '../../lib/hooks';
import { explorerErrorText, useExplorerSchema, validateQuery, type ValidateResult } from './api';
import { SqlEditor, type SqlEditorHandle } from './SqlEditor';
import { detectParams } from './sqlText';

// ------------------------------------------------------------------ query check

export interface SqlCheck {
  /** Result for the current text, null while checking or when there is no text. */
  result: ValidateResult | null;
  /** Last result received, kept while the next check runs (for column pickers). */
  last: ValidateResult | null;
  failed: string | null;
  checking: boolean;
}

/**
 * Validates the query (as the caller) shortly after the text or params stop changing. With
 * `rangeMinutes`, tables without a time condition read that window, as when the monitor or view runs.
 */
export function useSqlCheck(sql: string, params: Record<string, string>, enabled = true, rangeMinutes?: number | null): SqlCheck {
  const key = JSON.stringify([sql, params, rangeMinutes ?? null]);
  const [state, setState] = useState<{ key: string; result: ValidateResult | null; failed: string | null }>({ key: '', result: null, failed: null });
  const [last, setLast] = useState<ValidateResult | null>(null);
  useEffect(() => {
    if (!enabled || !sql.trim()) {
      setState({ key, result: null, failed: null });
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      const now = Date.now();
      validateQuery({ sql, params, ...(rangeMinutes ? { from: now - rangeMinutes * 60_000, to: now } : {}) }, ctrl.signal)
        .then((result) => {
          setState({ key, result, failed: null });
          setLast(result);
        })
        .catch((err) => {
          if (!ctrl.signal.aborted) setState({ key, result: null, failed: explorerErrorText(err) });
        });
    }, 600);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
    // `key` covers sql and params
  }, [key, enabled]);
  const current = state.key === key;
  return {
    result: current ? state.result : null,
    last,
    failed: current ? state.failed : null,
    checking: enabled && Boolean(sql.trim()) && !current,
  };
}

export function CheckLine({ check, empty = 'Write a query' }: { check: SqlCheck; empty?: string }) {
  const r = check.result;
  if (check.checking)
    return (
      <p className="flex items-center gap-1.5 text-xs text-zinc-500">
        <Spinner className="size-3" /> Checking the query…
      </p>
    );
  if (check.failed)
    return (
      <p className="flex items-start gap-1.5 text-xs text-rose-300">
        <CircleX className="mt-px size-3.5 shrink-0" /> {check.failed}
      </p>
    );
  if (!r) return <p className="text-xs text-zinc-500">{empty}</p>;
  if (!r.ok)
    return (
      <p className="flex items-start gap-1.5 text-xs text-rose-300">
        <CircleX className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          {r.error ?? 'Invalid query'}
          {r.position && <span className="text-rose-300/70"> (line {r.position.line}, column {r.position.column})</span>}
        </span>
      </p>
    );
  return (
    <div className="space-y-1">
      <p className="flex items-start gap-1.5 text-xs text-emerald-300">
        <CircleCheck className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          Valid: {pluralize(r.columns?.length ?? 0, 'column')}
          {r.columns?.length ? <span className="font-mono text-emerald-300/70"> ({r.columns.map((c) => c.name).join(', ')})</span> : null}
        </span>
      </p>
      {r.warnings?.map((w) => (
        <p key={w} className="flex items-start gap-1.5 text-xs text-amber-300">
          <TriangleAlert className="mt-px size-3.5 shrink-0" /> {w}
        </p>
      ))}
    </div>
  );
}

export function ParamInputs({ names, values, onChange }: { names: string[]; values: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  if (!names.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-zinc-800 bg-zinc-950/40 px-3 py-2">
      <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Parameters</span>
      {names.map((n) => (
        <label key={n} className="flex items-center gap-1.5">
          <span className="font-mono text-xs text-violet-300">{`{{${n}}}`}</span>
          <Input inputSize="sm" className="w-40" value={values[n] ?? ''} placeholder="value" onChange={(e) => onChange({ ...values, [n]: e.target.value })} />
        </label>
      ))}
    </div>
  );
}

/** A SQL editor with its parameter inputs and the live check underneath. */
export const SqlField = forwardRef<
  SqlEditorHandle,
  {
    id?: string;
    sql: string;
    onSql: (v: string) => void;
    params: Record<string, string>;
    onParams: (v: Record<string, string>) => void;
    check: SqlCheck;
    rows?: number;
    onRun?: () => void;
  }
>(function SqlField({ id, sql, onSql, params, onParams, check, rows = 8, onRun }, ref) {
  const schema = useExplorerSchema();
  const names = useMemo(() => detectParams(sql), [sql]);
  const r = check.result;
  const error = r && !r.ok && r.position ? { offset: r.position.offset, message: r.error ?? 'Invalid query' } : null;
  return (
    <div className="space-y-2">
      <SqlEditor ref={ref} id={id} value={sql} onChange={onSql} schema={schema.data} error={error} rows={rows} onRun={onRun} />
      <ParamInputs names={names} values={params} onChange={onParams} />
      <CheckLine check={check} />
    </div>
  );
});

/** Only the params the query uses, with empty values for new ones. */
export function paramsFor(sql: string, params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of detectParams(sql)) out[n] = params[n] ?? '';
  return out;
}

// ------------------------------------------------------------------ choices and text

const RANGE_CHOICES = [5, 15, 30, 60, 180, 360, 720, 1440, 4320, 10080, 43200];

export function minutesText(m: number): string {
  if (m % 1440 === 0) return pluralize(m / 1440, 'day');
  if (m % 60 === 0) return pluralize(m / 60, 'hour');
  return pluralize(m, 'minute');
}

/** "Last …" choices for a time range in minutes, keeping a custom current value. */
export function rangeOptions(current?: number | null, choices = RANGE_CHOICES) {
  const list = current && !choices.includes(current) ? [...choices, current].sort((a, b) => a - b) : choices;
  return list.map((m) => ({ value: String(m), label: `Last ${minutesText(m)}` }));
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain-English text of common cron schedules; anything else is shown as written. */
export function describeCron(cron: string): string {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return cron;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const num = (s: string) => /^\d+$/.test(s);
  const at = num(mi) && num(h) ? `${h.padStart(2, '0')}:${mi.padStart(2, '0')}` : null;
  const anyDay = dom === '*' && mon === '*' && dow === '*';
  if (/^\*\/\d+$/.test(mi) && h === '*' && anyDay) return `Every ${mi.slice(2)} minutes`;
  if (num(mi) && h === '*' && anyDay) return Number(mi) === 0 ? 'Every hour' : `Hourly at :${mi.padStart(2, '0')}`;
  if (num(mi) && /^\*\/\d+$/.test(h) && anyDay) return `Every ${h.slice(2)} hours`;
  if (at && dom === '*' && mon === '*') {
    if (dow === '*') return `Daily at ${at}`;
    if (dow === '1-5') return `Weekdays at ${at}`;
    if (num(dow) && Number(dow) <= 7) return `${DAYS[Number(dow) % 7]}s at ${at}`;
  }
  if (at && num(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom} at ${at}`;
  return cron;
}

export const CRON_PRESETS = [
  { value: '0 * * * *', label: 'Every hour' },
  { value: '0 9 * * *', label: 'Daily at 09:00' },
  { value: '0 9 * * 1-5', label: 'Weekdays at 09:00' },
  { value: '0 9 * * 1', label: 'Mondays at 09:00' },
  { value: '0 9 1 * *', label: 'Monthly on day 1 at 09:00' },
];

// ------------------------------------------------------------------ people and navigation

/** "You", the user's name, or "System" for objects without an owner. */
export function useOwnerName(): (id: string | null) => string {
  const users = useUsers();
  const me = useUser();
  return useCallback(
    (id: string | null) => {
      if (!id) return 'System';
      if (id === me.id) return 'You';
      const u = users.data?.find((x) => x.id === id);
      return u ? u.name || u.email : 'Unknown user';
    },
    [users.data, me.id],
  );
}

/** A draft handed over in router state (e.g. "Create SQL monitor" in the editor), read once. */
export function useRouteDraft<T>(key: string): T | null {
  const location = useLocation();
  const navigate = useNavigate();
  const [draft] = useState<T | null>(() => ((location.state as Record<string, unknown> | null)?.[key] as T | undefined) ?? null);
  useEffect(() => {
    // drop it from history so a reload or back navigation does not open the form again
    if (draft) navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, []);
  return draft;
}
