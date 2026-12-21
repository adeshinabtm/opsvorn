// Composite monitors: pick existing monitors (each gets a letter), combine them with a boolean
// expression, and see right away whether it would trigger with their current states.
import { clsx } from 'clsx';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { compositeTruth, evaluateComposite, tryParseComposite, type TemplateState } from '@shared/monitorquery';
import type { TemplateInput } from '@shared/monitorquery-eval';
import { Field, SearchInput, Toggle } from '../../../components/form';
import { MonitorTypeBadge, StatusPill } from '../../../components/status';
import { Button, IconButton } from '../../../components/ui';
import { useMonitors } from '../../../lib/hooks';
import type { MonitorListItem } from '../../../lib/types';
import { ErrorCaret } from '../../metrics/parts';
import { RowBadge } from '../../metrics/QueryEditor';
import { INTERVAL_PRESETS } from './Conditions';
import type { Cfg, CompositeDraft } from './model';
import { NotifyStep, type TelemetryStepProps } from './NotifyMessage';
import { codeInputClass, DurationSelect, IssueList, Step, TruthChip } from './parts';
import { PreviewWarnings } from './PreviewPanel';

const REFS = 'abcdefghijklmnopqrstuvwxyz';
const DETECTION = { mode: 'threshold' } as const;
const PICKER_ROWS = 6;

const autoExpression = (refs: string[]) => refs.join(' && ');

export function CompositeEditor(props: TelemetryStepProps) {
  const { tele, issues, selfId } = props;
  const d = props.draft as unknown as CompositeDraft;
  const set = (patch: Partial<CompositeDraft>) => props.onDraft({ ...d, ...patch } as unknown as Cfg);
  const all = useMonitors();
  const [search, setSearch] = useState('');
  const byId = useMemo(() => new Map((all.data ?? []).map((m) => [m.id, m])), [all.data]);
  const truth = useMemo(() => {
    const t: Record<string, boolean> = {};
    for (const r of d.monitors) {
      const m = byId.get(r.monitorId);
      t[r.ref] = m ? compositeTruth(m.status, d.includeWarn) : false;
    }
    return t;
  }, [d.monitors, d.includeWarn, byId]);
  const parsed = useMemo(() => (d.expression.trim() ? tryParseComposite(d.expression) : null), [d.expression]);
  const result = parsed?.ok ? evaluateComposite(parsed.node, truth) : null;

  const taken = useMemo(() => new Set(d.monitors.map((r) => r.monitorId)), [d.monitors]);
  const candidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (all.data ?? [])
      .filter((m) => m.id !== selfId && !taken.has(m.id))
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.type.includes(q) || m.tags.some((t) => t.toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [all.data, search, selfId, taken]);
  const full = d.monitors.length >= REFS.length;

  const add = (m: MonitorListItem) => {
    const used = new Set(d.monitors.map((r) => r.ref));
    const ref = [...REFS].find((r) => !used.has(r));
    if (!ref) return;
    const monitors = [...d.monitors, { ref, monitorId: m.id }];
    set({ monitors, ...(d.__exprTouched ? {} : { expression: autoExpression(monitors.map((r) => r.ref)) }) });
  };
  const remove = (ref: string) => {
    const monitors = d.monitors.filter((r) => r.ref !== ref);
    set({ monitors, ...(d.__exprTouched ? {} : { expression: autoExpression(monitors.map((r) => r.ref)) }) });
  };
  const preset = (op: '&&' | '||') => set({ expression: d.monitors.map((r) => r.ref).join(` ${op} `), __exprTouched: true });

  const monitorIssues = issues.filter((i) => i.path[0] === 'monitors');
  const exprIssues = issues.filter((i) => i.path[0] === 'expression' && !(parsed && !parsed.ok));
  const preview = tele.query.data;

  const sample = (state: TemplateState): TemplateInput => ({
    state,
    value: state === 'alert' ? 1 : 0,
    thresholds: { critical: 1 },
    comparator: '>=',
    detection: DETECTION,
    unit: null,
    monitorName: props.name.trim() || props.suggestedName,
    monitorUrl: props.monitorUrl,
    label: '',
    group: {},
    windowSeconds: props.intervalSeconds,
    lastTriggeredAt: preview?.evaluation.at ?? null,
  });

  return (
    <>
      <Step n={1} id="step-1" title="Choose the monitors" description="Each monitor gets a letter to use in the expression. It counts as triggered while it is alerting.">
        {d.monitors.length > 0 && (
          <ul className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/70" data-testid="composite-monitors">
            {d.monitors.map((r) => {
              const m = byId.get(r.monitorId);
              return (
                <li key={r.ref} className="flex items-center gap-3 px-3 py-2">
                  <RowBadge name={r.ref} kind="query" />
                  {m ? (
                    <>
                      <StatusPill status={m.status} type={m.type} />
                      <Link to={`/monitors/${m.id}`} target="_blank" className="min-w-0 flex-1 truncate text-sm text-zinc-200 hover:text-zinc-50 hover:underline">
                        {m.name}
                      </Link>
                      <MonitorTypeBadge type={m.type} />
                    </>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-sm text-zinc-500 italic">{all.isLoading ? 'Loading…' : 'Deleted monitor (counts as not triggered)'}</span>
                  )}
                  <TruthChip value={truth[r.ref] ?? false} />
                  <IconButton label={`Remove monitor ${r.ref}`} size="sm" onClick={() => remove(r.ref)}>
                    <Trash2 />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
        {!full && (
          <div className="flex flex-col gap-2 rounded-lg border border-dashed border-zinc-800 p-3" data-testid="composite-picker">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-400">{d.monitors.length ? 'Add another monitor' : 'Add the monitors to combine'}</span>
              <SearchInput value={search} onChange={setSearch} placeholder="Search monitors…" className="sm:w-72" />
            </div>
            {all.isLoading ? (
              <p className="px-1 py-2 text-xs text-zinc-500">Loading monitors…</p>
            ) : candidates.length === 0 ? (
              <p className="px-1 py-2 text-xs text-zinc-500">{search ? 'No monitor matches the search.' : 'There are no other monitors yet.'}</p>
            ) : (
              <ul className="flex flex-col">
                {candidates.slice(0, PICKER_ROWS).map((m) => (
                  <li key={m.id}>
                    <button
                      type="button"
                      onClick={() => add(m)}
                      className="group flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zinc-800/50"
                    >
                      <Plus className="size-3.5 text-zinc-500 group-hover:text-accent-300" />
                      <span className="min-w-0 flex-1 truncate text-sm text-zinc-300 group-hover:text-zinc-50">{m.name}</span>
                      <MonitorTypeBadge type={m.type} />
                      <StatusPill status={m.status} type={m.type} />
                    </button>
                  </li>
                ))}
                {candidates.length > PICKER_ROWS && (
                  <li className="px-2 pt-1 text-[11px] text-zinc-500">{candidates.length - PICKER_ROWS} more: refine the search to find them.</li>
                )}
              </ul>
            )}
          </div>
        )}
        <IssueList issues={monitorIssues} />
      </Step>

      <Step n={2} id="step-2" title="Set the condition" description="The composite alerts while the expression is true and recovers when it turns false.">
        <Field
          label="Trigger when"
          hint={parsed && !parsed.ok ? undefined : 'Combine the letters with && (and), || (or), ! (not) and parentheses, e.g. a && (b || !c).'}
          aside={
            d.monitors.length > 1 ? (
              <span className="flex gap-1">
                <Button size="xs" variant="ghost" onClick={() => preset('&&')}>
                  All
                </Button>
                <Button size="xs" variant="ghost" onClick={() => preset('||')}>
                  Any
                </Button>
              </span>
            ) : undefined
          }
        >
          <input
            value={d.expression}
            spellCheck={false}
            aria-label="Expression"
            aria-invalid={parsed && !parsed.ok ? true : undefined}
            placeholder={d.monitors.length ? autoExpression(d.monitors.map((r) => r.ref)) : 'a && b'}
            onChange={(e) => set({ expression: e.target.value, __exprTouched: e.target.value.trim() !== '' })}
            className={codeInputClass(Boolean((parsed && !parsed.ok) || exprIssues.length))}
          />
          {parsed && !parsed.ok && <ErrorCaret text={d.expression} position={parsed.position} error={parsed.error} />}
        </Field>
        <IssueList issues={exprIssues} />
        {result !== null && exprIssues.length === 0 && (
          <div
            data-testid="composite-result"
            className={clsx(
              'flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm',
              result ? 'border-rose-500/30 bg-rose-500/5 text-rose-200' : 'border-emerald-500/25 bg-emerald-500/5 text-emerald-200',
            )}
          >
            <span className="text-zinc-400">With the current states,</span>
            <code className="font-mono text-zinc-200">{d.expression.trim()}</code>
            <span>is {result ? 'true: the composite would alert' : 'false: the composite would not alert'}.</span>
          </div>
        )}
        <Toggle
          checked={d.includeWarn}
          onChange={(includeWarn) => set({ includeWarn })}
          label="Count warnings as triggered"
          description="Monitors in a warning (degraded) state count as triggered, not only alerting ones."
        />
        {preview && <PreviewWarnings warnings={preview.warnings} />}
        <Field label="Evaluate every" hint="The composite is also evaluated as soon as one of its monitors changes state." className="max-w-xs">
          <DurationSelect label="Evaluate every" value={props.intervalSeconds} presets={INTERVAL_PRESETS} onChange={props.onInterval} className="w-full" />
        </Field>
      </Step>

      <NotifyStep {...props} n={3} groupBy={[]} sample={sample} />
    </>
  );
}
