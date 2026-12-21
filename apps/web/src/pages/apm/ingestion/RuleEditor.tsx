import { clsx } from 'clsx';
import { ArrowRight, Filter } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  MAX_TARGET_TPS,
  validateSamplingRule,
  type ResolvedRate,
  type SamplingPreviewRow,
  type SamplingRule,
  type SamplingRuleInput,
  type SamplingRuleMode,
} from '@shared/sampling';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Toggle } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button, Spinner } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { pluralize } from '../../../lib/format';
import { useAction, useDebounced } from '../../../lib/hooks';
import { formatRps, ServiceSwatch } from '../util';
import { SAMPLING_KEY, samplingApi, useSamplingPreview, type PreviewInput } from './api';
import { envLabel, formatRate, formatTps, TpsInput } from './parts';

/** What the editor opens with: an existing rule, or a new rule with optional prefilled fields. */
export interface EditorState {
  rule?: SamplingRule;
  preset?: Partial<SamplingRuleInput>;
}

interface Draft {
  mode: SamplingRuleMode;
  service: string;
  env: string;
  operation: string;
  /** Fixed mode rate in percent (0-100). */
  ratePct: number | null;
  targetTps: number | null;
  priority: number | null;
  description: string;
  enabled: boolean;
}

type FieldKey = 'service' | 'env' | 'operation' | 'rate' | 'target' | 'priority' | 'description';

const RATE_PRESETS = [1, 5, 10, 25, 50, 100];
const PREVIEW_ID = 'preview';
const MAX_PREVIEW_ROWS = 100;

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function draftFrom(state: EditorState): Draft {
  const r = state.rule;
  if (r) {
    return {
      mode: r.mode,
      service: r.service,
      env: r.env,
      operation: r.operation ?? '',
      ratePct: r.sampleRate === null ? 10 : round6(r.sampleRate * 100),
      targetTps: r.targetTps ?? 10,
      priority: r.priority,
      description: r.description,
      enabled: r.enabled,
    };
  }
  const p = state.preset ?? {};
  return {
    mode: p.mode ?? 'fixed',
    service: p.service ?? '',
    env: p.env ?? '*',
    operation: p.operation ?? '',
    ratePct: p.sampleRate === undefined || p.sampleRate === null ? 10 : round6(p.sampleRate * 100),
    targetTps: p.targetTps ?? 10,
    priority: p.priority ?? 0,
    description: p.description ?? '',
    enabled: p.enabled ?? true,
  };
}

function toInput(d: Draft): SamplingRuleInput {
  return {
    service: d.service.trim(),
    env: d.env.trim() || '*',
    operation: d.mode === 'fixed' ? d.operation.trim() || null : null,
    mode: d.mode,
    sampleRate: d.mode === 'fixed' ? (d.ratePct === null ? null : round6(d.ratePct / 100)) : null,
    targetTps: d.mode === 'adaptive' ? d.targetTps : null,
    priority: d.priority ?? 0,
    enabled: d.enabled,
    description: d.description.trim(),
  };
}

/** The form field a validation message belongs to, and the message phrased for the form. */
function fieldError(message: string): [FieldKey, string] {
  if (message.startsWith('Service')) return ['service', message];
  if (message.startsWith('Environment')) return ['env', message];
  if (message.startsWith('Operation') || message.startsWith('Adaptive')) return ['operation', message];
  if (message.startsWith('Sample rate')) return ['rate', 'Enter a rate between 0% and 100%'];
  if (message.startsWith('Target')) return ['target', `Enter a target above 0 and up to ${formatTps(MAX_TARGET_TPS)} traces per second`];
  if (message.startsWith('Priority')) return ['priority', message];
  return ['description', message];
}

export function RuleEditor({
  state,
  onClose,
  ruleNumbers,
  services,
}: {
  state: EditorState | null;
  onClose: () => void;
  /** Position of each rule in resolution order (1-based), to name shadowing rules. */
  ruleNumbers: Map<string, number>;
  /** Service names with recent traffic, suggested in the service field. */
  services: string[];
}) {
  const open = state !== null;
  const existing = state?.rule ?? null;
  const fid = useId();
  const [d, setD] = useState<Draft>(() => draftFrom({}));
  const [touched, setTouched] = useState<Set<FieldKey>>(new Set());
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!state) return;
    setD(draftFrom(state));
    setTouched(new Set());
    setSubmitted(false);
  }, [state]);

  const input = useMemo(() => toInput(d), [d]);
  const validation = open ? validateSamplingRule(input) : null;
  const [errorKey, errorText] = validation ? fieldError(validation) : [null, null];
  const errorFor = (k: FieldKey) => (errorKey === k && (submitted || touched.has(k)) ? errorText : undefined);

  const previewKey = open && !validation ? JSON.stringify({ ...input, id: existing?.id ?? null }) : null;
  const debouncedKey = useDebounced(previewKey, 350);
  const previewInput = useMemo(() => (debouncedKey ? (JSON.parse(debouncedKey) as PreviewInput) : null), [debouncedKey]);
  const preview = useSamplingPreview(previewInput);

  const save = useAction((body: SamplingRuleInput) => (existing ? samplingApi.updateRule(existing.id, body) : samplingApi.createRule(body)), {
    invalidate: [SAMPLING_KEY],
    success: existing ? 'Sampling rule saved' : 'Sampling rule created',
    onSuccess: onClose,
  });

  const set = <K extends keyof Draft>(k: K, v: Draft[K], field?: FieldKey) => {
    setD((p) => ({ ...p, [k]: v }));
    if (field) setTouched((t) => (t.has(field) ? t : new Set(t).add(field)));
  };
  const submit = () => {
    setSubmitted(true);
    if (!validation) save.mutate(input);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Filter />}
      title={existing ? 'Edit sampling rule' : 'New sampling rule'}
      description="Rules set the share of traces kept for matching services. Tracers and SDKs that fetch their rates from Opsvorn apply them within a minute."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={submitted && Boolean(validation)} loading={save.isPending} onClick={submit}>
            {existing ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <form
        className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex min-w-0 flex-col gap-4">
          <Field label="Sampling">
            <SegmentedControl<SamplingRuleMode>
              value={d.mode}
              onChange={(v) => set('mode', v)}
              options={[
                { value: 'fixed', label: 'Fixed rate' },
                { value: 'adaptive', label: 'Adaptive target' },
              ]}
            />
            <p className="text-xs leading-relaxed text-zinc-500">
              {d.mode === 'fixed'
                ? 'Keep the same share of traces whatever the traffic.'
                : 'Keep about this many traces per second for each matching service and environment; Opsvorn lowers the rate as traffic grows.'}
            </p>
          </Field>

          <FormGrid>
            <Field label="Service" required htmlFor={`${fid}-service`} error={errorFor('service')} hint="A name or a glob such as checkout-*; * for every service.">
              <Input
                id={`${fid}-service`}
                mono
                list={`${fid}-services`}
                value={d.service}
                placeholder="checkout-*"
                aria-invalid={Boolean(errorFor('service'))}
                onChange={(e) => set('service', e.target.value, 'service')}
              />
              <datalist id={`${fid}-services`}>
                {services.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
            <Field label="Environment" htmlFor={`${fid}-env`} error={errorFor('env')} hint="* for every environment, including none.">
              <Input id={`${fid}-env`} mono value={d.env} placeholder="*" onChange={(e) => set('env', e.target.value, 'env')} />
            </Field>
          </FormGrid>

          <Field
            label="Operation"
            htmlFor={`${fid}-operation`}
            error={errorFor('operation')}
            hint={
              d.mode === 'adaptive'
                ? 'Adaptive targets apply to whole services.'
                : 'Optional exact span name of the trace root, such as GET /healthz. Datadog tracers only receive whole-service rates.'
            }
          >
            <Input
              id={`${fid}-operation`}
              mono
              value={d.mode === 'adaptive' ? '' : d.operation}
              disabled={d.mode === 'adaptive'}
              placeholder={d.mode === 'adaptive' ? 'Whole service' : 'Any operation'}
              onChange={(e) => set('operation', e.target.value, 'operation')}
            />
          </Field>

          {d.mode === 'fixed' ? (
            <Field label="Sample rate" required htmlFor={`${fid}-rate`} error={errorFor('rate')} hint={d.ratePct === 0 ? 'At 0% no traces of matching services are kept.' : 'Share of traces to keep, down to 0.01%.'}>
              <div className="flex flex-wrap items-center gap-2">
                <NumberInput id={`${fid}-rate`} className="w-32" value={d.ratePct} min={0} max={100} step={0.01} suffix="%" onChange={(v) => set('ratePct', v, 'rate')} />
                <div className="flex flex-wrap gap-1" role="group" aria-label="Common rates">
                  {RATE_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => set('ratePct', p, 'rate')}
                      aria-pressed={d.ratePct === p}
                      className={clsx(
                        'focus-ring h-7 cursor-pointer rounded-md border px-2 text-xs tabular-nums transition-colors',
                        d.ratePct === p ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                      )}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </div>
            </Field>
          ) : (
            <Field label="Target" required htmlFor={`${fid}-target`} error={errorFor('target')} hint="Traces per second to keep for each matching service and environment.">
              <TpsInput id={`${fid}-target`} className="w-32" value={d.targetTps} min={0.01} max={MAX_TARGET_TPS} step={1} onChange={(v) => set('targetTps', v, 'target')} />
            </Field>
          )}

          <FormGrid>
            <Field label="Priority" htmlFor={`${fid}-priority`} error={errorFor('priority')} hint="Lower numbers win among equally specific rules.">
              <NumberInput id={`${fid}-priority`} value={d.priority} step={1} onChange={(v) => set('priority', v, 'priority')} />
            </Field>
            <Field label="Status">
              <Toggle checked={d.enabled} onChange={(v) => set('enabled', v)} label={d.enabled ? 'Enabled' : 'Disabled'} description={d.enabled ? 'Applies as soon as it is saved.' : 'Kept but not applied.'} />
            </Field>
          </FormGrid>

          <Field label="Description" htmlFor={`${fid}-description`} error={errorFor('description')}>
            <Input
              id={`${fid}-description`}
              value={d.description}
              maxLength={500}
              placeholder="Why this rate, for whoever edits it next"
              onChange={(e) => set('description', e.target.value, 'description')}
            />
          </Field>
          <button type="submit" hidden />
        </div>

        <PreviewPanel
          invalid={validation !== null}
          loading={preview.isFetching || previewKey !== debouncedKey}
          error={preview.error}
          rows={previewInput ? preview.data?.rows : undefined}
          considered={preview.data?.considered ?? 0}
          enabled={d.enabled}
          ruleNumbers={ruleNumbers}
          selfId={existing?.id ?? PREVIEW_ID}
        />
      </form>
    </Modal>
  );
}

function ruleName(id: string, selfId: string, ruleNumbers: Map<string, number>): string {
  if (id === selfId) return 'this rule';
  const n = ruleNumbers.get(id);
  return n === undefined ? 'another rule' : `rule ${n}`;
}

/** Where a rate comes from, in a few words: "Rule 2", "Adaptive, this rule", "Default target", "Keep all". */
function rateOrigin(r: ResolvedRate, selfId: string, ruleNumbers: Map<string, number>): string {
  if (r.source === 'default') return 'Keep all';
  if (r.ruleId === null) return r.source === 'adaptive' ? 'Default target' : 'Rule';
  const name = ruleName(r.ruleId, selfId, ruleNumbers);
  return r.source === 'adaptive' ? `Adaptive, ${name}` : name[0]!.toUpperCase() + name.slice(1);
}

function PreviewPanel({
  invalid,
  loading,
  error,
  rows,
  considered,
  enabled,
  ruleNumbers,
  selfId,
}: {
  invalid: boolean;
  loading: boolean;
  error: unknown;
  rows: SamplingPreviewRow[] | undefined;
  considered: number;
  enabled: boolean;
  ruleNumbers: Map<string, number>;
  selfId: string;
}) {
  const summary = useMemo(() => {
    const list = rows ?? [];
    const applies = list.filter((r) => r.matches && !r.shadowedBy);
    const shadowed = list.filter((r) => r.matches && r.shadowedBy);
    const released = list.filter((r) => !r.matches);
    const keptNow = list.reduce((a, r) => a + r.tracesPerSec * r.current.rate, 0);
    const keptNext = list.reduce((a, r) => a + r.tracesPerSec * r.next.rate, 0);
    return { applies, shadowed, released, keptNow, keptNext };
  }, [rows]);

  let body;
  if (invalid) body = <p className="px-4 py-6 text-center text-xs text-zinc-500">Complete the rule to see which services it applies to.</p>;
  else if (error) body = <p className="px-4 py-6 text-center text-xs text-rose-300">Preview unavailable: {errorMessage(error)}</p>;
  else if (!rows) body = <div className="flex justify-center px-4 py-8"><Spinner /></div>;
  else if (!rows.length)
    body = (
      <p className="px-4 py-6 text-center text-xs leading-relaxed text-zinc-500">
        No service with traffic in the last day matches this rule yet. It applies as soon as a matching service sends traces.
      </p>
    );
  else
    body = (
      <>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)] divide-x divide-zinc-800 border-b border-zinc-800 text-center">
          <PreviewStat label="Applies to" value={summary.applies.length} />
          <PreviewStat label="Overridden" value={summary.shadowed.length} hint="More specific rules win for these services" />
          <PreviewStat label="Kept traces" value={`${formatRps(summary.keptNow)} → ${formatRps(summary.keptNext)}`} hint="Estimated traces per second kept, before and after saving" />
        </div>
        <div className="max-h-72 overflow-y-auto">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-zinc-900 text-[10px] tracking-wide text-zinc-500 uppercase">
              <tr>
                <th className="w-full py-1.5 pr-2 pl-3 font-medium">Service</th>
                <th className="w-px px-2 py-1.5 text-right font-medium whitespace-nowrap">Traces/s</th>
                <th className="w-px py-1.5 pr-3 pl-2 text-right font-medium whitespace-nowrap">Rate</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, MAX_PREVIEW_ROWS).map((r) => (
                <tr key={`${r.service}\u0000${r.env}`} className="border-t border-zinc-800/60 align-top">
                  <td className="max-w-0 py-2 pr-2 pl-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <ServiceSwatch service={r.service} />
                      <span className="truncate font-medium text-zinc-200" title={r.service}>
                        {r.service}
                      </span>
                    </div>
                    <div className="mt-0.5 pl-[18px] text-[11px] text-zinc-500">
                      {envLabel(r.env)}
                      {r.shadowedBy && <span className="text-amber-300/90"> · overridden by {ruleName(r.shadowedBy, selfId, ruleNumbers)}</span>}
                      {!r.matches && <span className="text-sky-300/90"> · no longer matches</span>}
                    </div>
                  </td>
                  <td className="tabular px-2 py-2 text-right whitespace-nowrap text-zinc-400">{formatRps(r.tracesPerSec)}</td>
                  <td className="py-2 pr-3 pl-2 text-right whitespace-nowrap">
                    <PreviewRates row={r} selfId={selfId} ruleNumbers={ruleNumbers} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > MAX_PREVIEW_ROWS && <p className="border-t border-zinc-800/60 px-3 py-2 text-[11px] text-zinc-500">And {rows.length - MAX_PREVIEW_ROWS} more.</p>}
        </div>
      </>
    );

  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/40 lg:self-start" aria-label="Preview">
      <header className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
        <div>
          <h3 className="text-xs font-semibold text-zinc-200">Preview</h3>
          <p className="text-[11px] text-zinc-500">
            {rows && !invalid && !error ? `${pluralize(considered, 'service')} with traffic in the last day checked` : 'Services and rates before and after saving'}
          </p>
        </div>
        {loading && !invalid && <Spinner className="size-3.5" />}
      </header>
      {!enabled && rows && rows.length > 0 && !invalid && (
        <p className="border-b border-zinc-800 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200/90">Showing the rule as if enabled. While it is disabled, Opsvorn skips it.</p>
      )}
      {body}
    </section>
  );
}

function PreviewStat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="px-2 py-2" title={hint}>
      <div className="text-[10px] tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular mt-0.5 truncate text-[13px] font-medium text-zinc-100">{value}</div>
    </div>
  );
}

function PreviewRates({ row, selfId, ruleNumbers }: { row: SamplingPreviewRow; selfId: string; ruleNumbers: Map<string, number> }) {
  const next = row.next;
  const changed = Math.abs(next.rate - row.current.rate) > 1e-9 || next.ruleId !== row.current.ruleId;
  return (
    <div className="flex flex-col items-end gap-0.5">
      <span className="inline-flex items-center gap-1.5">
        <span className={clsx('tabular', changed ? 'text-zinc-500' : 'text-zinc-200')}>{formatRate(row.current.rate)}</span>
        {changed && (
          <>
            <ArrowRight className="size-3 text-zinc-600" aria-label="becomes" />
            <span className="tabular font-medium text-zinc-100">{formatRate(next.rate)}</span>
          </>
        )}
      </span>
      <span className="text-[10px] text-zinc-500">
        {changed ? `${rateOrigin(row.current, selfId, ruleNumbers)} → ${rateOrigin(next, selfId, ruleNumbers)}` : rateOrigin(row.current, selfId, ruleNumbers)}
      </span>
    </div>
  );
}
