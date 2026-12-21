// Query and formula rows of the explorer: each query row switches between the visual builder and
// the raw expression; formula rows combine queries (a / b * 100).
import { clsx } from 'clsx';
import { Code, CopyPlus, Eye, EyeOff, Trash2, WandSparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { builderFromExpr, builderToText, emptyBuilder, tryParseMetricExpression, type ParseResult, type QueryBuilderState } from '@shared/metrics-query';
import { IconButton } from '../../components/ui';
import { useMetricKind } from './api';
import { AggregatorSelect, FunctionPipeline, GroupByInput, Keyword, MetricPicker, TagFilterInput } from './builder';
import { ErrorCaret } from './parts';
import type { FormulaRow, QueryRow } from './state';

/** Local text that is pushed to the URL once it parses (after a pause), on blur and on Enter. */
function useDraft(value: string, commit: (v: string) => void, isValid: (v: string) => boolean, delay = 600) {
  const [draft, setDraft] = useState(value);
  const committed = useRef(value);
  useEffect(() => {
    if (value !== committed.current) {
      committed.current = value;
      setDraft(value);
    }
  }, [value]);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const validRef = useRef(isValid);
  validRef.current = isValid;
  useEffect(() => {
    if (draft === committed.current || !validRef.current(draft)) return;
    const t = setTimeout(() => {
      committed.current = draft;
      commitRef.current(draft);
    }, delay);
    return () => clearTimeout(t);
  }, [draft, delay]);
  const flush = () => {
    if (draft === committed.current) return;
    committed.current = draft;
    commitRef.current(draft);
  };
  return { draft, setDraft, flush };
}

export function RowBadge({ name, kind, dim, small }: { name: string; kind: 'query' | 'formula'; dim?: boolean; small?: boolean }) {
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center justify-center rounded px-1 font-mono font-semibold ring-1 ring-inset',
        small ? 'h-4 min-w-4 text-[10px]' : 'h-6 min-w-6 text-[11px]',
        kind === 'query' ? 'bg-accent-500/15 text-accent-200 ring-accent-500/30' : 'bg-fuchsia-500/10 text-fuchsia-200 ring-fuchsia-500/25',
        dim && 'opacity-40',
      )}
    >
      {name}
    </span>
  );
}

function RowShell({ badge, hidden, onToggleHidden, children, actions, footer }: { badge: ReactNode; hidden: boolean; onToggleHidden: () => void; children: ReactNode; actions: ReactNode; footer?: ReactNode }) {
  return (
    <div className="group/row flex flex-col gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-zinc-800/25">
      <div className="flex items-start gap-2 max-sm:flex-wrap">
        <div className="flex h-7 shrink-0 items-center gap-1">
          {badge}
          <IconButton size="sm" label={hidden ? 'Show on graph' : 'Hide from graph'} onClick={onToggleHidden} className={clsx(hidden ? 'text-zinc-600' : 'text-zinc-400')}>
            {hidden ? <EyeOff /> : <Eye />}
          </IconButton>
        </div>
        <div className={clsx('min-w-0 flex-1 max-sm:order-last max-sm:basis-full', hidden && 'opacity-60')}>{children}</div>
        <div className="ml-auto flex h-7 shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">{actions}</div>
      </div>
      {footer && <div className="sm:pl-[4.25rem]">{footer}</div>}
    </div>
  );
}

const codeClass =
  'block min-h-7 w-full resize-none rounded-md border bg-zinc-950/60 px-2 py-[5px] font-mono text-xs leading-4 text-zinc-100 [field-sizing:content] placeholder:text-zinc-600 focus:ring-2 focus:outline-none';

export function QueryRowEditor({
  row,
  parse,
  hidden,
  canRemove,
  canDuplicate,
  autoFocus,
  onChange,
  onToggleHidden,
  onRemove,
  onDuplicate,
}: {
  row: QueryRow;
  parse: ParseResult | null;
  hidden: boolean;
  canRemove: boolean;
  canDuplicate: boolean;
  autoFocus?: boolean;
  onChange: (text: string) => void;
  onToggleHidden: () => void;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const builder: QueryBuilderState | null = useMemo(() => {
    if (!row.text.trim()) return emptyBuilder();
    return parse?.ok ? builderFromExpr(parse.expr) : null;
  }, [row.text, parse]);
  const [mode, setMode] = useState<'builder' | 'code'>(() => (builder ? 'builder' : 'code'));
  useEffect(() => {
    if (mode === 'builder' && !builder) setMode('code');
  }, [mode, builder]);
  const code = useDraft(row.text, onChange, (t) => !t.trim() || tryParseMetricExpression(t).ok);
  const live = useMemo(() => (code.draft.trim() ? tryParseMetricExpression(code.draft) : null), [code.draft]);
  const metric = builder?.metric || null;
  const kind = useMetricKind(mode === 'builder' ? metric : null);

  const setBuilder = (next: QueryBuilderState) => onChange(next.metric ? builderToText(next) : '');
  const builderUnavailable = mode === 'code' && !(code.draft.trim() ? live?.ok && builderFromExpr(live.expr) : true);

  return (
    <RowShell
      badge={<RowBadge name={row.name} kind="query" dim={hidden} />}
      hidden={hidden}
      onToggleHidden={onToggleHidden}
      actions={
        <>
          {mode === 'builder' ? (
            <IconButton size="sm" label="Edit as code" onClick={() => setMode('code')}>
              <Code />
            </IconButton>
          ) : (
            <span title={builderUnavailable ? 'The builder cannot show this expression (arithmetic, OR filters or an invalid query) — keep editing it as code' : undefined}>
              <IconButton
                size="sm"
                label="Edit with the builder"
                disabled={builderUnavailable}
                onClick={() => {
                  code.flush();
                  setMode('builder');
                }}
              >
                <WandSparkles />
              </IconButton>
            </span>
          )}
          <IconButton size="sm" label="Duplicate query" onClick={onDuplicate} disabled={!canDuplicate}>
            <CopyPlus />
          </IconButton>
          <IconButton size="sm" label="Remove query" onClick={onRemove} disabled={!canRemove} className="hover:text-rose-300">
            <Trash2 />
          </IconButton>
        </>
      }
      footer={
        mode === 'code' && live && !live.ok ? <ErrorCaret text={code.draft} position={live.position} error={live.error} /> :
        kind.error ? <span className="text-xs text-rose-300">{kind.error.message}</span> :
        kind.data === null ? <span className="text-xs text-zinc-500">No metadata for this metric yet. Check its name or send a sample.</span> : undefined
      }
    >
      {mode === 'builder' && builder ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <MetricPicker value={builder.metric} autoFocus={autoFocus && !builder.metric} onChange={(name) => setBuilder({ ...builder, metric: name })} />
          <Keyword>from</Keyword>
          <TagFilterInput metric={builder.metric} disabled={!metric} value={builder.filters} onChange={(filters) => setBuilder({ ...builder, filters })} />
          <AggregatorSelect disabled={!metric} value={builder.aggregator} kind={kind.data} onChange={(aggregator) => setBuilder({ ...builder, aggregator })} />
          <Keyword>by</Keyword>
          <GroupByInput metric={builder.metric} disabled={!metric} value={builder.by} onChange={(by) => setBuilder({ ...builder, by })} />
          <FunctionPipeline disabled={!metric} state={builder} onChange={setBuilder} />
        </div>
      ) : (
        <textarea
          value={code.draft}
          rows={1}
          spellCheck={false}
          autoFocus={autoFocus}
          aria-label={`Query ${row.name}`}
          aria-invalid={live ? !live.ok : undefined}
          placeholder="avg:system.cpu.user{env:prod} by {host}"
          onChange={(e) => code.setDraft(e.target.value)}
          onBlur={code.flush}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
              e.preventDefault();
              code.flush();
            }
          }}
          className={clsx(
            codeClass,
            live && !live.ok ? 'border-rose-500/50 focus:ring-rose-500/20' : 'border-zinc-800 focus:border-accent-500/70 focus:ring-accent-500/20',
          )}
        />
      )}
    </RowShell>
  );
}

export function FormulaRowEditor({
  name,
  row,
  refs,
  hidden,
  autoFocus,
  onChange,
  onToggleHidden,
  onRemove,
}: {
  name: string;
  row: FormulaRow;
  refs: string[];
  hidden: boolean;
  autoFocus?: boolean;
  onChange: (patch: Partial<FormulaRow>) => void;
  onToggleHidden: () => void;
  onRemove: () => void;
}) {
  const check = (t: string) => tryParseMetricExpression(t, { refs, formula: true });
  const expr = useDraft(row.expression, (expression) => onChange({ expression }), (t) => !t.trim() || check(t).ok, 500);
  const alias = useDraft(row.alias, (a) => onChange({ alias: a }), () => true, 500);
  const live = useMemo(() => (expr.draft.trim() ? tryParseMetricExpression(expr.draft, { refs, formula: true }) : null), [expr.draft, refs]);
  return (
    <RowShell
      badge={<RowBadge name={name} kind="formula" dim={hidden} />}
      hidden={hidden}
      onToggleHidden={onToggleHidden}
      actions={
        <IconButton size="sm" label="Remove formula" onClick={onRemove} className="hover:text-rose-300">
          <Trash2 />
        </IconButton>
      }
      footer={live && !live.ok ? <ErrorCaret text={expr.draft} position={live.position} error={live.error} /> : undefined}
    >
      <div className="flex items-center gap-2 max-sm:flex-wrap">
        <input
          value={expr.draft}
          autoFocus={autoFocus}
          spellCheck={false}
          aria-label={`Formula ${name}`}
          aria-invalid={live ? !live.ok : undefined}
          placeholder={refs.length > 1 ? `${refs[0]} / ${refs[1]} * 100` : 'a * 100'}
          onChange={(e) => expr.setDraft(e.target.value)}
          onBlur={expr.flush}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              expr.flush();
            }
          }}
          className={clsx(
            codeClass,
            'h-7 py-0',
            live && !live.ok ? 'border-rose-500/50 focus:ring-rose-500/20' : 'border-zinc-800 focus:border-accent-500/70 focus:ring-accent-500/20',
          )}
        />
        <Keyword>as</Keyword>
        <input
          value={alias.draft}
          spellCheck={false}
          aria-label={`Alias for ${name}`}
          placeholder="alias"
          maxLength={80}
          onChange={(e) => alias.setDraft(e.target.value)}
          onBlur={alias.flush}
          onKeyDown={(e) => e.key === 'Enter' && alias.flush()}
          className="h-7 w-40 shrink-0 rounded-md border border-zinc-800 bg-zinc-950/60 px-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none"
        />
      </div>
    </RowShell>
  );
}
