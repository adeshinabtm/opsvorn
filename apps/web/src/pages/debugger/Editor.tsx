import { useId, useState, type ClipboardEvent } from 'react';
import { useNavigate } from 'react-router';
import {
  parseProbeExpression,
  parseProbeMessage,
  PROBE_LIFETIMES,
  probeProblem,
  type Probe,
  type ProbeInput,
  type ProbeKind,
  type ProbeMetricType,
} from '@shared/debugger';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useAction } from '../../lib/hooks';
import { ChoiceCards } from '../correlations/common';
import { debuggerApi, useDebuggerServices } from './api';
import { KIND_LABEL } from './common';

export interface PointDraft {
  id?: string;
  kind: ProbeKind;
  name: string;
  service: string;
  env: string;
  file: string;
  line: number | null;
  condition: string;
  message: string;
  capture: boolean;
  metric: string;
  metricType: ProbeMetricType;
  value: string;
  minutes: number;
}

export const EMPTY_POINT: PointDraft = {
  kind: 'log',
  name: '',
  service: '',
  env: '',
  file: '',
  line: null,
  condition: '',
  message: '',
  capture: true,
  metric: '',
  metricType: 'count',
  value: '',
  minutes: 60,
};

export function draftOf(p: Probe, copy = false): PointDraft {
  return {
    id: copy ? undefined : p.id,
    kind: p.kind,
    name: p.name === `${p.file}:${p.line}` ? '' : p.name,
    service: p.service,
    env: p.env ?? '',
    file: p.file,
    line: p.line,
    condition: p.condition,
    message: p.message,
    capture: p.capture,
    metric: p.metric?.name ?? '',
    metricType: p.metric?.type ?? 'count',
    value: p.metric?.value ?? '',
    minutes: 60,
  };
}

/** From /debugger?new=log&service=…&file=…&line=…, as links from stack frames have it. */
export function draftFromParams(params: URLSearchParams): PointDraft | null {
  const kind = params.get('new');
  if (kind !== 'log' && kind !== 'metric') return null;
  const line = Number(params.get('line'));
  return {
    ...EMPTY_POINT,
    kind,
    service: params.get('service') ?? '',
    env: params.get('env') ?? '',
    file: params.get('file') ?? '',
    line: Number.isInteger(line) && line > 0 ? line : null,
  };
}

const expressionProblem = (text: string) => (text.trim() ? probeProblem(() => parseProbeExpression(text.trim())) : null);
const messageProblem = (text: string) => probeProblem(() => parseProbeMessage(text.trim()));

type Problems = Partial<Record<'service' | 'file' | 'line' | 'condition' | 'message' | 'metric' | 'value', string>>;

function problemsOf(d: PointDraft): Problems {
  const p: Problems = {};
  if (!d.service.trim()) p.service = 'Choose a service.';
  if (!d.file.trim()) p.file = 'Enter the path of a file.';
  if (!d.line) p.line = 'Enter a line.';
  const condition = expressionProblem(d.condition);
  if (condition) p.condition = condition;
  if (d.kind === 'log') {
    const message = d.message.trim() ? messageProblem(d.message) : 'Enter a message.';
    if (message) p.message = message;
  } else {
    if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(d.metric.trim())) p.metric = d.metric.trim() ? 'Letters, digits, dots and underscores, starting with a letter.' : 'Enter the name of the metric.';
    const value = d.metricType !== 'count' && !d.value.trim() ? 'Enter what to measure, for example order.total.' : expressionProblem(d.value);
    if (value) p.value = value;
  }
  return p;
}

function toInput(d: PointDraft): ProbeInput {
  return {
    kind: d.kind,
    name: d.name.trim(),
    service: d.service.trim(),
    env: d.env || null,
    file: d.file.trim(),
    line: d.line!,
    condition: d.condition.trim(),
    message: d.kind === 'log' ? d.message.trim() : '',
    capture: d.kind === 'log' && d.capture,
    metric: d.kind === 'metric' ? { name: d.metric.trim(), type: d.metricType, value: d.value.trim() } : null,
    ...(d.id ? {} : { minutes: d.minutes }),
  };
}

const METRIC_TYPES: Array<{ value: ProbeMetricType; label: string }> = [
  { value: 'count', label: 'Count' },
  { value: 'gauge', label: 'Latest value' },
  { value: 'distribution', label: 'Distribution' },
];
const VALUE_HINT: Record<ProbeMetricType, string> = {
  count: 'Leave it empty to count how often the line runs, or enter what to add up, for example order.total.',
  gauge: 'The last value in each interval, for example queue.length.',
  distribution: 'Every value counts, so you get percentiles, for example order.total.',
};

export function PointEditor({ initial, onClose }: { initial: PointDraft; onClose: () => void }) {
  const navigate = useNavigate();
  const services = useDebuggerServices().data ?? [];
  const [d, setD] = useState<PointDraft>(initial);
  const [touched, setTouched] = useState(false);
  const ids = useId();
  const set = (next: Partial<PointDraft>) => setD((x) => ({ ...x, ...next }));
  const problems = problemsOf(d);
  /** What someone hasn't filled in yet is only pointed out after they tried to save. */
  const shown = (key: keyof Problems, text: string) => (touched || text.trim() ? problems[key] : undefined);

  const save = useAction(() => (d.id ? debuggerApi.update(d.id, toInput(d)) : debuggerApi.create(toInput(d))), {
    invalidate: [['debugger']],
    success: d.id ? 'Saved. Running processes pick it up within seconds.' : `${KIND_LABEL[d.kind]} added. Running processes pick it up within seconds.`,
    onSuccess: (p) => {
      onClose();
      if (!d.id) void navigate(`/debugger/points/${p.id}`);
    },
  });

  const known = services.find((s) => s.service === d.service);
  const serviceOptions = services.map((s) => ({ value: s.service, label: s.service }));
  if (d.service && !known) serviceOptions.unshift({ value: d.service, label: `${d.service} (not connected)` });
  const envs = [...new Set([...(known?.envs ?? []), ...(d.env ? [d.env] : [])])];

  /** `src/orders.js:42`, as editors and stack traces write it. */
  const splitPlace = (text: string) => {
    const m = /^(.*[^:\d]):(\d+)(?::\d+)?$/.exec(text.trim());
    if (!m) return false;
    set({ file: m[1]!, line: Number(m[2]) });
    return true;
  };

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={d.id ? `Edit ${KIND_LABEL[d.kind].toLowerCase()}` : `New ${KIND_LABEL[d.kind].toLowerCase()}`}
      description="Running processes pick it up within seconds. They don't restart, and your code doesn't change."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={save.isPending}
            onClick={() => {
              setTouched(true);
              if (!Object.keys(problems).length) save.mutate();
            }}
          >
            {d.id ? 'Save' : 'Add to running processes'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {!d.id && (
          <ChoiceCards
            label="Kind"
            value={d.kind}
            onChange={(kind) => set({ kind })}
            options={[
              { value: 'log', label: 'Log point', description: 'Writes a message to your logs when the line runs, with the values of the variables.' },
              { value: 'metric', label: 'Metric point', description: 'Counts how often the line runs, or measures a value, for charts and monitors.' },
            ]}
          />
        )}

        <FormGrid cols={2}>
          <Field label="Service" required error={shown('service', '')}>
            <Select value={d.service} onChange={(e) => set({ service: e.target.value, env: '' })} options={serviceOptions} placeholder={d.service ? undefined : 'Choose a service'} />
          </Field>
          <Field label="Environment">
            <Select value={d.env} onChange={(e) => set({ env: e.target.value })} options={[{ value: '', label: 'All environments' }, ...envs.map((e) => ({ value: e, label: e }))]} />
          </Field>
        </FormGrid>

        <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-4">
          <Field label="File" required error={shown('file', d.file)} hint="The end of the path is enough, for example src/orders.js. With source maps, use the original file.">
            <Input
              mono
              value={d.file}
              placeholder="src/orders.js"
              spellCheck={false}
              onChange={(e) => set({ file: e.target.value })}
              onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
                const input = e.currentTarget;
                if (input.selectionStart === 0 && input.selectionEnd === input.value.length && splitPlace(e.clipboardData.getData('text'))) e.preventDefault();
              }}
              onBlur={(e) => splitPlace(e.target.value)}
            />
          </Field>
          <Field label="Line" required error={touched ? problems.line : undefined}>
            <NumberInput value={d.line} onChange={(line) => set({ line })} min={1} step={1} placeholder="42" />
          </Field>
        </div>

        {d.kind === 'log' ? (
          <>
            <Field label="Message" required error={shown('message', d.message)} hint="Put a variable or a calculation in braces to write its value.">
              <Textarea mono rows={2} value={d.message} spellCheck={false} placeholder="Order {order.id} has {order.items.length} items" onChange={(e) => set({ message: e.target.value })} />
            </Field>
            <Toggle
              checked={d.capture}
              onChange={(capture) => set({ capture })}
              label="Record the variables as well"
              description="Once a second, with the calls that led to the line. Values that look like passwords or keys are hidden."
            />
          </>
        ) : (
          <>
            <Field label="Metric" required error={shown('metric', d.metric)}>
              <Input mono value={d.metric} spellCheck={false} placeholder="shop.orders.without_coupon" onChange={(e) => set({ metric: e.target.value })} />
            </Field>
            <Field label="Type">
              <SegmentedControl options={METRIC_TYPES} value={d.metricType} onChange={(metricType) => set({ metricType })} />
            </Field>
            <Field label="Value" required={d.metricType !== 'count'} error={shown('value', d.value)} hint={VALUE_HINT[d.metricType]}>
              <Input mono value={d.value} spellCheck={false} placeholder={d.metricType === 'count' ? 'Each run counts as 1' : 'order.total'} onChange={(e) => set({ value: e.target.value })} />
            </Field>
          </>
        )}

        <Field label="Only when" error={shown('condition', d.condition)} hint="Leave it empty to record every time the line runs.">
          <Input mono value={d.condition} spellCheck={false} placeholder={'order.total > 100 && order.coupon == null'} onChange={(e) => set({ condition: e.target.value })} />
        </Field>
        <Help />

        {!d.id && (
          <Field label="Remove it after">
            <SegmentedControl
              options={PROBE_LIFETIMES.map((l) => ({ value: String(l.minutes), label: l.label }))}
              value={String(d.minutes)}
              onChange={(v) => set({ minutes: Number(v) })}
            />
          </Field>
        )}
        <Field label="Name" hint="Optional. Without a name, the file and line are shown." htmlFor={`${ids}-name`}>
          <Input id={`${ids}-name`} value={d.name} maxLength={200} placeholder="Why do orders without a coupon fail?" onChange={(e) => set({ name: e.target.value })} />
        </Field>
      </div>
    </Drawer>
  );
}

const EXAMPLES: Array<[string, string]> = [
  ['order.customer.name', 'A field, at any depth'],
  ['items[0]["sku"]', 'An element of a list, a key of a map'],
  ['items.length, len(items)', 'How many there are'],
  ['total > 100 && country == "NL"', 'Comparisons; “and”, “or” and “not” work too'],
  ['order.coupon == null', 'Missing or empty; None works too'],
  ['contains(path, "/admin")', 'Also startsWith() and endsWith()'],
  ['total - discount', 'Calculations'],
];

function Help() {
  return (
    <details className="rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-400">
      <summary className="cursor-pointer text-zinc-300">What you can write in braces and conditions</summary>
      <dl className="mt-2 grid gap-x-4 gap-y-1.5 sm:grid-cols-[auto_1fr]">
        {EXAMPLES.map(([code, about]) => (
          <div key={code} className="contents">
            <dt className="font-mono text-zinc-200">{code}</dt>
            <dd className="mb-1 sm:mb-0">{about}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2">Expressions only read. They can’t call functions of your application or change anything in it.</p>
    </details>
  );
}
