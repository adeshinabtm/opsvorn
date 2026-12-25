import clsx from 'clsx';
import { ArrowRight, BellOff, BellRing, CheckCircle2, CircleSlash, FlaskConical, MinusCircle, Pencil, Play, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { OP_LABELS, type SimulationResult, type SimulationStep } from '@shared/paging';
import { DescriptionList, EmptyState, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, SegmentedControl, Select, Textarea } from '../../components/form';
import { SEVERITIES, SeverityBadge } from '../../components/status';
import { Badge, Button, Card } from '../../components/ui';
import { titleCase } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { pagingApi, type SimulateInput } from './api';
import { ACTION_TONE, actionText, fieldLabel, useServiceNames } from './common';

interface Form {
  serviceId: string;
  summary: string;
  details: string;
  severity: Severity;
  source: string;
  dedupKey: string;
  meta: string;
  at: string;
}

const EMPTY: Form = {
  serviceId: '',
  summary: 'Disk almost full on db-1',
  details: 'host=db-1 mount=/var/lib/postgresql used=95%',
  severity: 'warning',
  source: 'prometheus',
  dedupKey: '',
  meta: '{\n  "env": "production",\n  "labels": { "team": "payments" }\n}',
  at: '',
};

function show(v: unknown): string {
  if (v === undefined || v === null || v === '') return '—';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object' && 'days' in (v as object)) {
    const w = v as { days: number[]; start: string; end: string; timezone: string };
    return `${w.days.join(',')} ${w.start}–${w.end} ${w.timezone}`;
  }
  return JSON.stringify(v);
}

export default function Simulate() {
  useDocumentTitle('Routing simulator');
  const svc = useServiceNames();
  const [params] = useSearchParams();
  const [mode, setMode] = useState<'event' | 'alert'>(params.get('alertId') ? 'alert' : 'event');
  const [form, setForm] = useState<Form>({ ...EMPTY, serviceId: params.get('serviceId') ?? '' });
  const [alertId, setAlertId] = useState(params.get('alertId') ?? '');
  const [metaError, setMetaError] = useState<string | null>(null);
  const [result, setResult] = useState<SimulationResult | null>(null);

  useEffect(() => {
    if (!form.serviceId && svc.list[0]) setForm((f) => ({ ...f, serviceId: f.serviceId || svc.list[0]!.id }));
  }, [svc.list, form.serviceId]);

  const run = useAction((input: SimulateInput) => pagingApi.simulate(input), { onSuccess: (r) => setResult(r) });

  const submit = () => {
    const at = form.at ? new Date(form.at).toISOString() : undefined;
    if (mode === 'alert') {
      const id = Number(alertId);
      if (!Number.isInteger(id) || id <= 0) return;
      run.mutate({ alertId: id, at });
      return;
    }
    let meta: Record<string, unknown> = {};
    if (form.meta.trim()) {
      try {
        const parsed = JSON.parse(form.meta) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Payload fields must be a JSON object');
        meta = parsed as Record<string, unknown>;
      } catch (err) {
        setMetaError(err instanceof Error ? err.message : 'Invalid JSON');
        return;
      }
    }
    setMetaError(null);
    run.mutate({
      serviceId: form.serviceId,
      summary: form.summary,
      details: form.details,
      severity: form.severity,
      source: form.source,
      dedupKey: form.dedupKey || null,
      meta,
      at,
    });
  };

  const autoRan = useRef(false);
  useEffect(() => {
    if (!autoRan.current && mode === 'alert' && alertId) {
      autoRan.current = true;
      submit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const editAsEvent = () => {
    if (!result) return;
    const i = result.input;
    setForm({
      serviceId: i.serviceId,
      summary: i.summary,
      details: i.details,
      severity: i.severity,
      source: i.source,
      dedupKey: i.dedupKey ?? '',
      meta: JSON.stringify(i.meta ?? {}, null, 2),
      at: form.at,
    });
    setMode('event');
  };

  return (
    <div className="grid gap-5 xl:grid-cols-[26rem_1fr]">
      <Card className="h-fit p-4">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <SegmentedControl
            value={mode}
            onChange={setMode}
            options={[
              { value: 'event', label: 'Compose an event' },
              { value: 'alert', label: 'Replay an alert' },
            ]}
          />
          {mode === 'alert' ? (
            <Field label="Alert number" htmlFor="sim-alert" hint="Replays a real alert through today’s rules, as if it arrived again.">
              <Input id="sim-alert" inputMode="numeric" value={alertId} onChange={(e) => setAlertId(e.target.value.replace(/\D/g, ''))} placeholder="e.g. 42" leading={<span className="text-xs">#</span>} />
            </Field>
          ) : (
            <>
              <Field label="Service" htmlFor="sim-service" hint="The service the event is sent to (its integration key or monitor).">
                <Select id="sim-service" options={svc.options} value={form.serviceId} onChange={(e) => setForm({ ...form, serviceId: e.target.value })} placeholder="Pick a service" />
              </Field>
              <Field label="Summary" htmlFor="sim-summary" required>
                <Input id="sim-summary" value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} />
              </Field>
              <FormGrid>
                <Field label="Severity" htmlFor="sim-sev">
                  <Select id="sim-sev" value={form.severity} options={SEVERITIES.map((s) => ({ value: s, label: titleCase(s) }))} onChange={(e) => setForm({ ...form, severity: e.target.value as Severity })} />
                </Field>
                <Field label="Source" htmlFor="sim-source">
                  <Input id="sim-source" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} />
                </Field>
              </FormGrid>
              <Field label="Details" htmlFor="sim-details">
                <Textarea id="sim-details" rows={2} value={form.details} onChange={(e) => setForm({ ...form, details: e.target.value })} />
              </Field>
              <Field label="Payload fields (meta)" htmlFor="sim-meta" error={metaError} hint="JSON object; conditions on meta.<path> read from here.">
                <Textarea id="sim-meta" mono rows={5} value={form.meta} onChange={(e) => setForm({ ...form, meta: e.target.value })} />
              </Field>
              <Field label="Dedup key" htmlFor="sim-dedup">
                <Input id="sim-dedup" mono value={form.dedupKey} onChange={(e) => setForm({ ...form, dedupKey: e.target.value })} placeholder="optional" />
              </Field>
            </>
          )}
          <Field label="Arrives at" htmlFor="sim-at" hint="Leave empty for now. Try 3am on a Sunday to check support hours and time conditions.">
            <Input id="sim-at" type="datetime-local" value={form.at} onChange={(e) => setForm({ ...form, at: e.target.value })} />
          </Field>
          <Button type="submit" variant="primary" icon={<Play />} loading={run.isPending} disabled={mode === 'alert' ? !alertId : !form.serviceId || !form.summary.trim()}>
            Run simulation
          </Button>
        </form>
      </Card>

      <div className="min-w-0">
        {!result ? (
          <Card className="p-8">
            <EmptyState
              icon={<FlaskConical />}
              title="Test routing without paging anyone"
              description="Run an event through global rules, the service’s rules, grouping and support hours. Every condition shows the value it saw."
            />
          </Card>
        ) : (
          <SimulationView result={result} serviceName={svc.name} onEdit={mode === 'alert' ? editAsEvent : undefined} />
        )}
      </div>
    </div>
  );
}

function SimulationView({ result, serviceName, onEdit }: { result: SimulationResult; serviceName: (id: string) => string; onEdit?: () => void }) {
  const r = result.result;
  const routed = r.serviceId !== result.input.serviceId;
  const changed = (k: 'summary' | 'severity' | 'dedupKey') => r[k] !== result.input[k];
  return (
    <div className="flex flex-col gap-4">
      <div
        className={clsx(
          'flex items-start gap-3 rounded-xl border px-4 py-3',
          result.outcome.pages ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-amber-500/30 bg-amber-500/5',
        )}
      >
        {result.outcome.pages ? <BellRing className="mt-0.5 size-5 shrink-0 text-emerald-300" /> : <BellOff className="mt-0.5 size-5 shrink-0 text-amber-300" />}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-zinc-50">{!result.outcome.pages ? 'This alert does not page' : result.outcome.later ? 'This alert pages on-call later' : 'This alert pages on-call'}</div>
          <p className="mt-0.5 text-[13px] text-zinc-300">{result.outcome.reason}</p>
        </div>
        {onEdit && (
          <Button size="sm" variant="secondary" icon={<Pencil />} onClick={onEdit}>
            Edit as event
          </Button>
        )}
      </div>

      <SectionCard title="Rules evaluated" description={`${result.steps.filter((s) => s.matched).length} of ${result.steps.length} matched, in evaluation order.`} bodyClassName="">
        {result.steps.length === 0 ? (
          <p className="px-4 py-3 text-xs text-zinc-500">
            No rules apply to this alert yet. <Link to="/routing/rules" className="text-accent-300 hover:text-accent-200">Write one</Link>.
          </p>
        ) : (
          <ol className="divide-y divide-zinc-800/70">
            {result.steps.map((s, i) => (
              <StepRow key={`${s.ruleId}-${i}`} step={s} serviceName={serviceName} />
            ))}
          </ol>
        )}
      </SectionCard>

      <SectionCard title="Result" description="The alert as it would be created.">
        <DescriptionList
          items={[
            [
              'Service',
              <span key="svc" className="flex items-center gap-1.5">
                {routed && (
                  <>
                    <span className="text-zinc-500">{serviceName(result.input.serviceId)}</span>
                    <ArrowRight className="size-3 text-zinc-500" />
                  </>
                )}
                <span className={routed ? 'font-medium text-violet-200' : ''}>{r.serviceName}</span>
              </span>,
            ],
            ['Summary', <span key="s" className={changed('summary') ? 'text-accent-200' : ''}>{r.summary}</span>],
            ['Severity', <SeverityBadge key="sev" severity={r.severity} />],
            ['Urgency', <Badge key="u" tone={r.urgency === 'high' ? 'rose' : 'sky'}>{titleCase(r.urgency)}</Badge>],
            ['Dedup key', <code key="d" className={clsx('font-mono text-xs', changed('dedupKey') && 'text-accent-200')}>{r.dedupKey ?? 'generated'}</code>],
            ['Suppression', r.suppress ? <Badge key="sup" tone="rose">{r.suppress === 'drop' ? 'Dropped' : 'Recorded, not paged'}</Badge> : 'None'],
            ['Delay', r.delayMinutes ? `${r.delayMinutes} min before paging` : 'None'],
            r.notes.length > 0 && [
              'Notes',
              <ul key="n" className="list-disc pl-4">
                {r.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>,
            ],
            Object.keys(r.meta ?? {}).length > 0 && [
              'Payload fields',
              <code key="m" className="block font-mono text-[11px] break-all whitespace-pre-wrap text-zinc-400">
                {JSON.stringify(r.meta, null, 2)}
              </code>,
            ],
          ]}
        />
      </SectionCard>
    </div>
  );
}

function StepRow({ step, serviceName }: { step: SimulationStep; serviceName: (id: string) => string }) {
  const state = !step.enabled ? 'skipped' : step.matched ? 'matched' : 'missed';
  return (
    <li className={clsx('px-4 py-3', state === 'skipped' && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-2">
        {state === 'matched' ? (
          <CheckCircle2 className="size-4 text-emerald-400" />
        ) : state === 'skipped' ? (
          <MinusCircle className="size-4 text-zinc-500" />
        ) : (
          <CircleSlash className="size-4 text-zinc-600" />
        )}
        <span className="text-[13px] font-medium text-zinc-100">{step.name}</span>
        <Badge tone={step.scope === 'global' ? 'accent' : 'neutral'}>{step.scope === 'global' ? 'Global' : serviceName(step.serviceId ?? '')}</Badge>
        {state === 'skipped' && <Badge tone="neutral">Disabled, skipped</Badge>}
        {step.stopped && <Badge tone="amber">Stopped evaluation</Badge>}
      </div>
      {step.conditions.length > 0 && (
        <table className="mt-2 w-full table-fixed text-xs">
          <colgroup>
            <col className="w-5" />
            <col className="w-[22%]" />
            <col className="w-28" />
            <col className="w-[28%]" />
            <col />
          </colgroup>
          <tbody>
            {step.conditions.map((c, i) => (
              <tr key={i} className="align-top">
                <td className="py-0.5">{c.ok ? <CheckCircle2 className="size-3.5 text-emerald-400" /> : <XCircle className="size-3.5 text-rose-400/80" />}</td>
                <td className="py-0.5 pr-3 font-mono break-words text-zinc-300">{fieldLabel(c.field)}</td>
                <td className="py-0.5 pr-3 text-zinc-500">{OP_LABELS[c.op] ?? c.op}</td>
                <td className="py-0.5 pr-3 font-mono break-words text-zinc-300">{c.op === 'exists' || c.op === 'not_exists' ? '' : show(c.expected)}</td>
                <td className="py-0.5 text-zinc-500">
                  saw <span className="font-mono break-words text-zinc-300">{show(c.actual)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {step.matched && step.enabled && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-zinc-500">Applied</span>
          {step.actions.map((a, i) => (
            <Badge key={i} wrap tone={ACTION_TONE[a.type]}>
              {actionText(a, serviceName)}
            </Badge>
          ))}
        </div>
      )}
    </li>
  );
}
