import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, Lock, Medal, MoreHorizontal, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { validateRule, MAX_RULE_LENGTH } from '@shared/catalog-rules';
import { ENTITY_KINDS, FACT_DOCS, FACT_PATHS, LEVEL_LABELS, entityPath, type EntityKind, type Level, type ScorecardRule, type ScorecardRuleInput } from '@shared/catalog';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, Card, IconButton, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { useDeleteRule, useEvaluate, useRulePreview, useSaveRule, useScorecards, useToggleRule } from './api';
import { CatalogNav, EntityLink, KindIcon, kindLabel, Label, LEVEL_COLORS, LevelBadge, LevelBar, pctText, scoreText } from './parts';

const dayMs = (day: string) => Date.parse(`${day}T12:00:00Z`);

/** Scorecards: production-readiness and observability rules graded across the catalog. */
export default function Scorecards() {
  useDocumentTitle('Scorecards');
  const canEvaluate = useCan('responder');
  const isAdmin = useCan('admin');
  const sc = useScorecards(30);
  const evaluate = useEvaluate();
  const [editing, setEditing] = useState<ScorecardRule | 'new' | null>(null);
  const data = sc.data;

  const lowest = useMemo(() => (data ? [...data.entities].sort((a, b) => a.score.score - b.score.score || a.name.localeCompare(b.name)).slice(0, 10) : []), [data]);
  const groups = useMemo(() => {
    const map = new Map<string, ScorecardRule[]>();
    for (const r of data?.rules ?? []) map.set(r.scorecard, [...(map.get(r.scorecard) ?? []), r]);
    return [...map.entries()];
  }, [data]);
  const total = data ? data.levels.reduce((a, b) => a + b, 0) : 0;

  return (
    <>
      <PageHeader
        icon={<Medal />}
        title="Scorecards"
        description="Rules that grade every entity on production readiness, observability and ownership. Pass every Bronze rule for Bronze, then Silver, then Gold."
        actions={
          <>
            {canEvaluate && (
              <Button icon={<RefreshCw />} loading={evaluate.isPending} onClick={() => evaluate.mutate()}>
                Evaluate now
              </Button>
            )}
            {isAdmin && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                New rule
              </Button>
            )}
          </>
        }
      />
      <CatalogNav extra={data?.evaluatedAt ? <span className="text-[11px] text-zinc-500">Evaluated {relativeTime(data.evaluatedAt)}</span> : undefined} />

      {sc.error ? (
        <Card>
          <ErrorState error={sc.error} onRetry={() => sc.refetch()} />
        </Card>
      ) : !data ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Stat label="Average score" value={<span className={total ? scoreText(data.avgScore) : undefined}>{total ? pctText(data.avgScore) : '—'}</span>} sub={`${total} entities scored`} />
            {([3, 2, 1, 0] as Level[]).map((l) => (
              <Stat
                key={l}
                label={
                  <span className="inline-flex items-center gap-1.5">
                    <Medal className="size-3.5" style={{ color: inkColor(LEVEL_COLORS[l]) }} />
                    {l === 0 ? 'No level' : LEVEL_LABELS[l]}
                  </span>
                }
                value={data.levels[l]}
                sub={total ? `${Math.round((data.levels[l] / total) * 100)}%` : undefined}
                to={`/catalog?q=${encodeURIComponent(`level:${l === 0 ? 'none' : LEVEL_LABELS[l].toLowerCase()}`)}`}
              />
            ))}
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <ChartCard title="Average score" value="Daily, last 30 days">
              {data.trend.length < 2 ? (
                <div className="flex h-[170px] items-center justify-center text-xs text-zinc-500">The trend fills in after a couple of daily evaluations.</div>
              ) : (
                <TimeseriesChart
                  series={[{ key: 'avg', label: 'Average score', points: data.trend.map((t) => [dayMs(t.day), Math.round(t.avgScore * 100)]), color: '#facc15' }]}
                  type="area"
                  height={170}
                  yMin={0}
                  yMax={100}
                  format={(v) => `${v}%`}
                  legend="none"
                />
              )}
            </ChartCard>
            <ChartCard title="Entities by level" value="Daily, last 30 days">
              {data.trend.length < 2 ? (
                <div className="flex h-[170px] items-center justify-center text-xs text-zinc-500">The trend fills in after a couple of daily evaluations.</div>
              ) : (
                <TimeseriesChart
                  series={([3, 2, 1, 0] as Level[]).map((l) => ({
                    key: String(l),
                    label: l === 0 ? 'No level' : LEVEL_LABELS[l],
                    points: data.trend.map((t) => [dayMs(t.day), t.levels[l]] as [number, number]),
                    color: LEVEL_COLORS[l],
                  }))}
                  type="bars"
                  stacked
                  height={170}
                />
              )}
            </ChartCard>
          </div>

          <div className="grid gap-5 lg:grid-cols-5">
            <SectionCard title="Teams" description="Ownership rolled up by owner; most-failed rules first." className="lg:col-span-3" bodyClassName="p-0">
              {data.teams.length === 0 ? (
                <p className="px-4 py-4 text-[13px] text-zinc-500">No owned entities yet. Set owners to see team rollups.</p>
              ) : (
                <Table>
                  <THead>
                    <TH>Owner</TH>
                    <TH className="text-right">Entities</TH>
                    <TH className="w-40">Levels</TH>
                    <TH className="text-right">Score</TH>
                    <TH>Most failed</TH>
                  </THead>
                  <tbody>
                    {data.teams.slice(0, 25).map((t) => (
                      <TR key={t.owner}>
                        <TD>
                          <Link to={`/catalog?q=${encodeURIComponent(`owner:${/\s/.test(t.owner) ? `"${t.owner}"` : t.owner}`)}`} className="font-medium text-zinc-100 hover:text-accent-300">
                            {t.owner}
                          </Link>
                        </TD>
                        <TD className="tabular text-right text-zinc-400">{t.entities}</TD>
                        <TD>
                          <LevelBar levels={t.levels} />
                        </TD>
                        <TD className={clsx('tabular text-right', scoreText(t.avgScore))}>{pctText(t.avgScore)}</TD>
                        <TD>
                          <div className="flex flex-wrap gap-1">
                            {t.failing.slice(0, 2).map((f) => (
                              <span key={f.key} className="rounded bg-zinc-800/80 px-1.5 py-px text-[11px] text-zinc-400" title={`${f.count} entities fail "${f.name}"`}>
                                {f.name} <span className="text-rose-300">{f.count}</span>
                              </span>
                            ))}
                            {!t.failing.length && <span className="text-[11px] text-emerald-300">All passing</span>}
                          </div>
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              )}
            </SectionCard>
            <SectionCard title="Needs the most work" className="lg:col-span-2" bodyClassName="p-0">
              {lowest.length === 0 ? (
                <p className="px-4 py-4 text-[13px] text-zinc-500">Nothing scored yet.</p>
              ) : (
                <ul className="@container divide-y divide-zinc-800/80">
                  {lowest.map((x) => (
                    <li key={x.ref} className="flex items-center gap-3 px-4 py-2">
                      <Link to={entityPath(x.kind, x.name, 'scorecard')} className="flex min-w-0 flex-1 items-center gap-2 text-[13px] text-zinc-200 hover:text-accent-300">
                        <KindIcon kind={x.kind} size="sm" />
                        <span className="truncate">{x.name}</span>
                      </Link>
                      <span className="hidden truncate text-[11px] text-zinc-500 @sm:block">{x.owner ?? 'Unowned'}</span>
                      <LevelBadge level={x.score.level} compact />
                      <span className={clsx('tabular w-10 text-right text-xs', scoreText(x.score.score))}>{pctText(x.score.score)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
          </div>

          <div className="mt-2 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-[15px] font-semibold text-zinc-100">Rules</h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                {pluralize(data.rules.length, 'rule')} in {groups.length} scorecards. Built-in rules can be turned off; your own rules can use any fact, e.g.{' '}
                <code className="rounded bg-zinc-800 px-1 font-mono text-[11px] text-zinc-300">apm.p95 &lt; 500</code>.
              </p>
            </div>
          </div>
          {groups.map(([name, rules]) => (
            <RuleGroup key={name} name={name} rules={rules} isAdmin={isAdmin} onEdit={setEditing} />
          ))}
          {groups.length === 0 && (
            <Card>
              <EmptyState compact icon={<Medal />} title="No rules" description="Add a rule to start grading entities." />
            </Card>
          )}
        </div>
      )}

      {isAdmin && (
        <RuleEditor open={editing !== null} onClose={() => setEditing(null)} rule={editing === 'new' ? null : editing} scorecards={data?.scorecards ?? []} />
      )}
    </>
  );
}

function RuleGroup({ name, rules, isAdmin, onEdit }: { name: string; rules: ScorecardRule[]; isAdmin: boolean; onEdit: (r: ScorecardRule) => void }) {
  const toggle = useToggleRule();
  const del = useDeleteRule();
  const remove = async (r: ScorecardRule) => {
    if (await confirmDialog({ title: `Delete "${r.name}"?`, message: 'Entities are re-scored without it.', confirmLabel: 'Delete rule', danger: true })) del.mutate(r.id);
  };
  return (
    <SectionCard title={name} bodyClassName="p-0" actions={<span className="text-xs text-zinc-500">{rules.filter((r) => r.enabled).length} enabled</span>}>
      <Table>
        <THead>
          <TH>Rule</TH>
          <TH className="w-28">Level</TH>
          <TH className="w-44">Applies to</TH>
          <TH className="w-44">Passing</TH>
          {isAdmin && <TH className="w-24 text-right">Enabled</TH>}
        </THead>
        <tbody>
          {rules.map((r) => {
            const n = r.stats.pass + r.stats.fail + r.stats.error;
            return (
              <TR key={r.id} className={clsx(!r.enabled && 'opacity-55')}>
                <TD className="max-w-[480px]">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-zinc-100">{r.name}</span>
                    {r.builtin && <Lock className="size-3 text-zinc-600" aria-label="Built-in" />}
                  </div>
                  {r.description && <div className="mt-0.5 text-xs text-zinc-500">{r.description}</div>}
                  <code className="mt-1 block truncate font-mono text-[11px] text-zinc-500" title={r.expression}>
                    {r.expression}
                  </code>
                </TD>
                <TD>
                  <LevelBadge level={r.level} compact />
                </TD>
                <TD>
                  <div className="flex flex-wrap gap-1">
                    {r.kinds.map((k) => (
                      <span key={k} className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                        <KindIcon kind={k} size="sm" />
                      </span>
                    ))}
                  </div>
                </TD>
                <TD>
                  {n === 0 ? (
                    <span className="text-xs text-zinc-600">{r.enabled ? 'Not evaluated' : 'Off'}</span>
                  ) : (
                    <div className="flex items-center gap-2" title={`${r.stats.pass} pass · ${r.stats.fail} fail · ${r.stats.error} error`}>
                      <div className="flex h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
                        <span className="h-full bg-emerald-400" style={{ width: `${(r.stats.pass / n) * 100}%` }} />
                        <span className="h-full bg-rose-400" style={{ width: `${(r.stats.fail / n) * 100}%` }} />
                        <span className="h-full bg-amber-400" style={{ width: `${(r.stats.error / n) * 100}%` }} />
                      </div>
                      <span className="tabular text-xs text-zinc-400">
                        {r.stats.pass}/{n}
                      </span>
                    </div>
                  )}
                </TD>
                {isAdmin && (
                  <TD className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Toggle checked={r.enabled} onChange={(on) => toggle.mutate({ id: r.id, enabled: on })} size="sm" />
                      <Menu
                        trigger={({ toggle: t }) => (
                          <IconButton label="Rule actions" size="sm" onClick={t}>
                            <MoreHorizontal />
                          </IconButton>
                        )}
                        items={[
                          { label: 'Edit', icon: <Pencil />, onClick: () => onEdit(r) },
                          { label: 'Delete', icon: <Trash2 />, danger: true, disabled: r.builtin, hint: r.builtin ? 'Built-in' : undefined, onClick: () => remove(r) },
                        ]}
                      />
                    </div>
                  </TD>
                )}
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

const LEVEL_OPTIONS = ([1, 2, 3] as const).map((l) => ({
  value: String(l) as '1' | '2' | '3',
  label: (
    <span className="inline-flex items-center gap-1.5">
      <Medal className="size-3.5" style={{ color: inkColor(LEVEL_COLORS[l]) }} />
      {LEVEL_LABELS[l]}
    </span>
  ),
}));

const EXAMPLES = [
  ['Critical services need a fast p95', 'tier != "critical" or apm.p95 < 500'],
  ['Production services page someone', 'lifecycle != "production" or monitors.paging > 0'],
  ['Payments services have an SLO', 'not (name matches "payments*") or slos.count > 0'],
  ['Owned by a known team', 'owner in ["payments", "platform", "search"]'],
];

function RuleEditor({ open, onClose, rule, scorecards }: { open: boolean; onClose: () => void; rule: ScorecardRule | null; scorecards: string[] }) {
  const fid = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scorecard, setScorecard] = useState('');
  const [level, setLevel] = useState<'1' | '2' | '3'>('1');
  const [expression, setExpression] = useState('');
  const [kinds, setKinds] = useState<string[]>(['service']);
  const [enabled, setEnabled] = useState(true);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(rule?.name ?? '');
    setDescription(rule?.description ?? '');
    setScorecard(rule?.scorecard ?? scorecards.find((s) => !/production|observability|ownership/i.test(s)) ?? 'Custom');
    setLevel(String(rule?.level ?? 1) as '1' | '2' | '3');
    setExpression(rule?.expression ?? '');
    setKinds(rule?.kinds ?? ['service']);
    setEnabled(rule?.enabled ?? true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rule]);

  const validation = useMemo(() => (expression.trim() ? validateRule(expression, FACT_PATHS) : null), [expression]);
  const debounced = useDebounced(expression, 400);
  const preview = useRulePreview(debounced, kinds as EntityKind[], open && !!validation?.ok);
  const save = useSaveRule(rule?.id ?? null, () => onClose());

  const insert = (text: string) => {
    const el = area.current;
    if (!el) return setExpression((x) => `${x}${x && !x.endsWith(' ') ? ' ' : ''}${text}`);
    const start = el.selectionStart ?? expression.length;
    const end = el.selectionEnd ?? expression.length;
    const next = `${expression.slice(0, start)}${text}${expression.slice(end)}`;
    setExpression(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + text.length, start + text.length);
    });
  };

  const valid = name.trim() && scorecard.trim() && validation?.ok && kinds.length > 0;
  const submit = () => {
    if (!valid) return;
    const body: ScorecardRuleInput = { name: name.trim(), description: description.trim(), scorecard: scorecard.trim(), level: Number(level) as 1 | 2 | 3, expression: expression.trim(), enabled, kinds: kinds as EntityKind[] };
    save.mutate(body);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Medal />}
      title={rule ? `Edit "${rule.name}"` : 'New scorecard rule'}
      description="A boolean expression over the facts gathered for each entity. Changes re-score the catalog right away."
      footer={
        <>
          <Toggle checked={enabled} onChange={setEnabled} label="Enabled" size="sm" />
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={submit}>
            {rule ? 'Save rule' : 'Add rule'}
          </Button>
        </>
      }
    >
      <div className="grid gap-5 lg:grid-cols-[1fr_300px]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" required htmlFor={`${fid}-name`}>
              <Input id={`${fid}-name`} value={name} onChange={(ev) => setName(ev.target.value)} maxLength={200} placeholder="Fast enough for tier 1" />
            </Field>
            <Field label="Scorecard" required htmlFor={`${fid}-sc`} hint="Rules are grouped by scorecard.">
              <Input id={`${fid}-sc`} value={scorecard} onChange={(ev) => setScorecard(ev.target.value)} maxLength={100} list={`${fid}-scs`} />
              <datalist id={`${fid}-scs`}>
                {scorecards.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Level" hint="Entities need every rule at a level (and below) to reach it.">
              <SegmentedControl value={level} onChange={setLevel} options={LEVEL_OPTIONS} />
            </Field>
            <Field label="Applies to">
              <MultiSelect options={ENTITY_KINDS.map((k) => ({ value: k, label: kindLabel(k, 2) }))} value={kinds} onChange={setKinds} placeholder="Choose kinds" />
            </Field>
          </div>
          <Field
            label="Expression"
            required
            htmlFor={`${fid}-expr`}
            error={validation && !validation.ok ? `${validation.error}${validation.position !== null ? ` (at character ${validation.position + 1})` : ''}` : undefined}
            aside={<span className="tabular text-[11px] text-zinc-600">{expression.length}/{MAX_RULE_LENGTH}</span>}
          >
            <Textarea
              ref={area}
              id={`${fid}-expr`}
              rows={4}
              value={expression}
              onChange={(ev) => setExpression(ev.target.value)}
              maxLength={MAX_RULE_LENGTH}
              spellCheck={false}
              placeholder='tier != "critical" or apm.p95 < 500'
              className="font-mono text-xs"
            />
          </Field>
          {validation?.ok && validation.unknownPaths.length > 0 && (
            <p className="-mt-2 flex items-center gap-1.5 text-xs text-amber-300">
              <CircleAlert className="size-3.5" />
              Unknown {validation.unknownPaths.length === 1 ? 'fact' : 'facts'}: {validation.unknownPaths.join(', ')}. They read as missing (null).
            </p>
          )}
          {!expression.trim() && (
            <div className="flex flex-col gap-1.5">
              <Label>Examples</Label>
              {EXAMPLES.map(([label, ex]) => (
                <button
                  key={ex}
                  type="button"
                  onClick={() => {
                    setExpression(ex);
                    if (!name.trim()) setName(label);
                  }}
                  className="flex cursor-pointer items-center gap-3 rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-1.5 text-left hover:border-zinc-700"
                >
                  <span className="w-56 shrink-0 truncate text-xs text-zinc-300">{label}</span>
                  <code className="truncate font-mono text-[11px] text-zinc-500">{ex}</code>
                </button>
              ))}
            </div>
          )}
          <PreviewPanel loading={preview.isFetching} data={validation?.ok ? preview.data : undefined} error={preview.error} />
          <Field label="Description" htmlFor={`${fid}-desc`} hint="Shown next to failing entities, so say how to fix it.">
            <Textarea id={`${fid}-desc`} rows={2} value={description} onChange={(ev) => setDescription(ev.target.value)} maxLength={2000} />
          </Field>
        </div>
        <div className="flex min-h-0 flex-col">
          <Label className="mb-1.5">Facts · click to insert</Label>
          <div className="max-h-[440px] overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40">
            {FACT_DOCS.map(([path, type, desc]) => (
              <button
                key={path}
                type="button"
                onClick={() => insert(path)}
                className="flex w-full cursor-pointer flex-col gap-0.5 border-b border-zinc-800/60 px-2.5 py-1.5 text-left last:border-0 hover:bg-zinc-800/50"
              >
                <span className="flex items-center gap-2">
                  <code className="font-mono text-[11px] text-accent-200">{path}</code>
                  <span className="text-[10px] text-zinc-600">{type}</span>
                </span>
                <span className="text-[11px] text-zinc-500">{desc}</span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
            Operators: <code className="font-mono">== != &lt; &lt;= &gt; &gt;=</code>, <code className="font-mono">and or not</code>, <code className="font-mono">in contains startsWith endsWith matches</code>. Functions:{' '}
            <code className="font-mono">has() len() lower() upper()</code>. Missing values are <code className="font-mono">null</code>.
          </p>
        </div>
      </div>
    </Modal>
  );
}

function PreviewPanel({ loading, data, error }: { loading: boolean; data: ReturnType<typeof useRulePreview>['data']; error: unknown }) {
  if (error) return <p className="text-xs text-rose-300">Preview failed: {error instanceof Error ? error.message : String(error)}</p>;
  if (!data) return loading ? <div className="flex items-center gap-2 text-xs text-zinc-500"><Spinner /> Checking against the catalog…</div> : null;
  const n = data.pass + data.fail + data.error;
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40">
      <div className="flex items-center gap-3 border-b border-zinc-800/80 px-3 py-2 text-xs">
        <span className="font-medium text-zinc-300">Preview</span>
        <span className="text-emerald-300">{data.pass} pass</span>
        <span className="text-rose-300">{data.fail} fail</span>
        {data.error > 0 && <span className="text-amber-300">{data.error} error</span>}
        <span className="text-zinc-600">of {n}</span>
        {loading && <Spinner className="ml-auto" />}
      </div>
      {data.sample.length > 0 && (
        <ul className="max-h-40 divide-y divide-zinc-800/60 overflow-y-auto">
          {data.sample.slice(0, 12).map((s) => (
            <li key={s.ref} className="flex items-center gap-2 px-3 py-1.5 text-xs">
              {s.outcome === 'pass' ? <CircleCheck className="size-3.5 text-emerald-400" /> : s.outcome === 'fail' ? <CircleAlert className="size-3.5 text-rose-400" /> : <CircleAlert className="size-3.5 text-amber-400" />}
              <EntityLink entityRef={s.ref} className="min-w-0 max-w-[50%]" />
              {s.message && <span className="truncate text-zinc-500">{s.message}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

