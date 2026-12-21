import { Gauge, ListOrdered, Pencil, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { MAX_TARGET_TPS, type SamplingOverview, type SamplingRule, type SamplingSettings } from '@shared/sampling';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { Field, Toggle } from '../../../components/form';
import { Badge, Button, Card, IconButton } from '../../../components/ui';
import { confirmDialog } from '../../../lib/confirm';
import { formatDateTime, pluralize, relativeTime } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { samplingApi, SAMPLING_KEY, useSamplingSettings } from './api';
import type { EditorState } from './RuleEditor';
import { formatTps, RuleScope, ruleSetting, TpsInput } from './parts';

interface QueryLike<T> {
  data: T | undefined;
  isLoading: boolean;
  error: unknown;
  refetch: () => unknown;
}

export function RulesTab({
  rules,
  overview,
  ruleNumbers,
  isAdmin,
  onEdit,
}: {
  rules: QueryLike<SamplingRule[]>;
  overview: SamplingOverview | undefined;
  ruleNumbers: Map<string, number>;
  isAdmin: boolean;
  onEdit: (state: EditorState) => void;
}) {
  const update = useAction(({ id, enabled }: { id: string; enabled: boolean }) => samplingApi.updateRule(id, { enabled }), {
    invalidate: [SAMPLING_KEY],
  });
  const remove = useAction((id: string) => samplingApi.deleteRule(id), { invalidate: [SAMPLING_KEY], success: 'Rule deleted' });

  // Services (with traces in the range) each rule decides the rate of.
  const applies = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of overview?.rows ?? []) if (r.configured.ruleId) m.set(r.configured.ruleId, (m.get(r.configured.ruleId) ?? 0) + 1);
    return m;
  }, [overview]);

  const list = rules.data ?? [];
  // The table needs the full width below very wide screens; the cards then sit side by side under it.
  return (
    <div className="grid items-start gap-4 min-[1680px]:grid-cols-[minmax(0,1fr)_360px]">
      <Card>
        {rules.isLoading ? (
          <LoadingState />
        ) : rules.error ? (
          <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
        ) : !list.length ? (
          <EmptyState
            icon={<SlidersHorizontal />}
            title="No sampling rules"
            description="Without rules, Opsvorn keeps every trace its clients send, or follows the default target when one is set. Add a rule to keep a fixed share of a busy service's traces, or to hold it at a steady number of traces per second."
            action={
              isAdmin ? (
                <Button variant="primary" icon={<Plus />} onClick={() => onEdit({})}>
                  New rule
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table>
            <THead>
              <TH className="w-10">#</TH>
              <TH>Scope</TH>
              <TH>Sampling</TH>
              <TH className="text-right">Applies to</TH>
              <TH className="text-right">Priority</TH>
              <TH>Updated</TH>
              <TH className="w-14">On</TH>
              {isAdmin && <TH className="w-20" />}
            </THead>
            <tbody>
              {list.map((r) => {
                const count = applies.get(r.id) ?? 0;
                return (
                  <TR key={r.id} onClick={isAdmin ? () => onEdit({ rule: r }) : undefined}>
                    <TD className="tabular text-zinc-500">{ruleNumbers.get(r.id)}</TD>
                    <TD className="max-w-96">
                      <RuleScope rule={r} />
                      {r.description && <div className="mt-0.5 truncate text-xs text-zinc-500">{r.description}</div>}
                    </TD>
                    <TD className="whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <Badge tone={r.mode === 'adaptive' ? 'violet' : 'accent'}>{r.mode === 'adaptive' ? 'Adaptive' : 'Fixed'}</Badge>
                        <span className="tabular text-zinc-100">{ruleSetting(r)}</span>
                      </div>
                    </TD>
                    <TD className="tabular text-right whitespace-nowrap" title="Services with traces in the selected time range whose rate this rule decides">
                      {count ? <span className="text-zinc-200">{pluralize(count, 'service')}</span> : <span className="text-zinc-600">—</span>}
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{r.priority}</TD>
                    <TD className="whitespace-nowrap">
                      <div className="text-zinc-300" title={formatDateTime(r.updatedAt)}>
                        {relativeTime(r.updatedAt)}
                      </div>
                      {r.createdByName && <div className="text-[11px] text-zinc-500">created by {r.createdByName}</div>}
                    </TD>
                    <TD onClick={(e) => e.stopPropagation()}>
                      <Toggle
                        size="sm"
                        checked={r.enabled}
                        disabled={!isAdmin || update.isPending}
                        onChange={(enabled) => update.mutate({ id: r.id, enabled })}
                      />
                    </TD>
                    {isAdmin && (
                      <TD onClick={(e) => e.stopPropagation()}>
                        <div className="flex justify-end gap-0.5">
                          <IconButton label="Edit rule" size="sm" onClick={() => onEdit({ rule: r })}>
                            <Pencil />
                          </IconButton>
                          <IconButton
                            label="Delete rule"
                            size="sm"
                            onClick={async () => {
                              const ok = await confirmDialog({
                                title: `Delete rule ${ruleNumbers.get(r.id)}?`,
                                message: `Services it decides (${r.service === '*' ? 'every service' : r.service}${r.env !== '*' ? `, env:${r.env || 'none'}` : ''}) fall back to the next matching rule, the default target, or keeping every trace. Tracers pick up the change within a minute.`,
                                confirmLabel: 'Delete rule',
                                danger: true,
                              });
                              if (ok) remove.mutate(r.id);
                            }}
                          >
                            <Trash2 />
                          </IconButton>
                        </div>
                      </TD>
                    )}
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <div className="grid items-start gap-4 lg:grid-cols-2 min-[1680px]:grid-cols-1">
        <DefaultTargetCard isAdmin={isAdmin} />
        <ResolutionCard />
      </div>
    </div>
  );
}

function DefaultTargetCard({ isAdmin }: { isAdmin: boolean }) {
  const settings = useSamplingSettings();
  const [on, setOn] = useState(false);
  const [target, setTarget] = useState<number | null>(10);
  useEffect(() => {
    if (!settings.data) return;
    setOn(settings.data.defaultTargetTps !== null);
    if (settings.data.defaultTargetTps !== null) setTarget(settings.data.defaultTargetTps);
  }, [settings.data]);
  const save = useAction((body: { defaultTargetTps: number | null }) => samplingApi.saveSettings(body), {
    invalidate: [SAMPLING_KEY],
    success: 'Default target saved',
  });

  const saved: SamplingSettings | undefined = settings.data;
  const next = on ? target : null;
  const invalid = on && (target === null || !(target > 0) || target > MAX_TARGET_TPS);
  const dirty = saved !== undefined && next !== saved.defaultTargetTps;
  return (
    <SectionCard
      icon={<Gauge />}
      title="Default target"
      description="Applies to every service no rule matches."
      bodyClassName="flex flex-col gap-4 p-4"
    >
      {settings.isLoading ? (
        <LoadingState />
      ) : settings.error ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <>
          <Toggle
            checked={on}
            onChange={setOn}
            disabled={!isAdmin}
            label="Sample unmatched services adaptively"
            description={
              on
                ? 'Each service and environment keeps about this many traces per second; quieter ones keep everything.'
                : 'Off: services without a rule keep every trace their tracers send.'
            }
          />
          {on && (
            <Field
              label="Target"
              htmlFor="sampling-default-target"
              error={invalid ? `Enter a target between 0.01 and ${formatTps(MAX_TARGET_TPS)} traces/s.` : undefined}
              hint={invalid ? undefined : 'Per service and environment. Rates are recomputed every 30 seconds.'}
            >
              <TpsInput
                id="sampling-default-target"
                className="w-32"
                value={target}
                onChange={setTarget}
                min={0.01}
                max={MAX_TARGET_TPS}
                step={1}
                disabled={!isAdmin}
              />
            </Field>
          )}
          <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/70 pt-3">
            <span className="mr-auto text-[11px] text-zinc-500">
              {saved?.updatedAt ? (
                <span title={formatDateTime(saved.updatedAt)}>
                  Updated {relativeTime(saved.updatedAt)}
                  {saved.updatedByName ? ` by ${saved.updatedByName}` : ''}
                </span>
              ) : (
                'Never changed'
              )}
            </span>
            {isAdmin && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!dirty}
                  onClick={() => {
                    if (!saved) return;
                    setOn(saved.defaultTargetTps !== null);
                    if (saved.defaultTargetTps !== null) setTarget(saved.defaultTargetTps);
                  }}
                >
                  Reset
                </Button>
                <Button size="sm" variant="primary" disabled={!dirty || invalid} loading={save.isPending} onClick={() => save.mutate({ defaultTargetTps: next })}>
                  Save
                </Button>
              </>
            )}
          </div>
        </>
      )}
    </SectionCard>
  );
}

function ResolutionCard() {
  const steps: Array<[string, string]> = [
    [
      'The most specific matching rule',
      'Exact names beat globs, and globs beat *. Service is compared first, then environment, then operation; ties go to the lowest priority number. Disabled rules are skipped.',
    ],
    ['Otherwise, the default target', 'When set, each unmatched service and environment is sampled adaptively towards it.'],
    ['Otherwise, keep everything', 'Opsvorn serves 100% and keeps every trace the tracer sends.'],
  ];
  return (
    <SectionCard icon={<ListOrdered />} title="How a rate is chosen" bodyClassName="flex flex-col gap-3 p-4">
      <ol className="flex flex-col gap-3">
        {steps.map(([title, body], i) => (
          <li key={title} className="flex gap-3">
            <span className="tabular mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-[11px] font-medium text-zinc-300">
              {i + 1}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-200">{title}</div>
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{body}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="border-t border-zinc-800/70 pt-3 text-xs leading-relaxed text-zinc-500">
        Datadog tracers receive one rate per service and environment with each trace upload. Jaeger remote-sampling clients also receive rules that name an exact
        operation. Traces a tracer already dropped never reach Opsvorn, so they can only be estimated from the weights of the traces it kept.
      </p>
    </SectionCard>
  );
}
