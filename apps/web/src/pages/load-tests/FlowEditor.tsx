import clsx from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Clock,
  Copy,
  Folder,
  Globe,
  MonitorPlay,
  MoreHorizontal,
  Plug,
  Plus,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import {
  EXTRACTION_SOURCES,
  HTTP_METHODS,
  newStepId,
  type BodyType,
  type BrowserStep,
  type FlowStep,
  type GroupStep,
  type HttpStep,
  type KeyValue,
  type LoadExtraction,
  type SleepStep,
  type Think,
  type WsStep,
} from '@shared/loadtest';
import { Field, FormGrid, Input, NumberInput, Select, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge } from '../../components/ui';
import { AssertionBuilder } from '../monitors/editors';
import { MethodBadge, newHttpStep } from './util';

type Leaf = Exclude<FlowStep, GroupStep>;

/** Edits a scenario's flow: requests, think time, groups, WebSockets and page loads. */
export function FlowEditor({ steps, onChange, browser, nested = false }: { steps: FlowStep[]; onChange: (steps: FlowStep[]) => void; browser: boolean; nested?: boolean }) {
  const [open, setOpen] = useState<string | null>(() => (steps.length === 1 && !nested ? steps[0]!.id : null));
  const update = (i: number, step: FlowStep) => onChange(steps.map((s, j) => (j === i ? step : s)));
  const move = (i: number, by: number) => {
    const next = [...steps];
    const [s] = next.splice(i, 1);
    next.splice(Math.max(0, Math.min(next.length, i + by)), 0, s!);
    onChange(next);
  };
  const add = (step: FlowStep) => {
    onChange([...steps, step]);
    setOpen(step.id);
  };
  return (
    <div className="flex flex-col gap-1.5">
      {steps.map((s, i) => (
        <StepRow
          key={s.id}
          index={i}
          step={s}
          open={open === s.id}
          onToggle={() => setOpen(open === s.id ? null : s.id)}
          onChange={(next) => update(i, next)}
          onMove={(by) => move(i, by)}
          canUp={i > 0}
          canDown={i < steps.length - 1}
          onDuplicate={() => {
            const copy = cloneStep(s);
            onChange([...steps.slice(0, i + 1), copy, ...steps.slice(i + 1)]);
            setOpen(copy.id);
          }}
          onRemove={() => onChange(steps.filter((_, j) => j !== i))}
          browser={browser}
        />
      ))}
      {!steps.length && <div className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-center text-xs text-zinc-500">No steps yet.</div>}
      <div className="flex flex-wrap gap-1.5 pt-1">
        <AddChip icon={<Globe />} onClick={() => add(newHttpStep({ name: `Request ${countLeaves(steps) + 1}`, url: '/', think: null }))}>
          Request
        </AddChip>
        <AddChip icon={<Clock />} onClick={() => add({ kind: 'sleep', id: newStepId(), name: 'Think time', think: { min: 1, max: 3 } })}>
          Think time
        </AddChip>
        {!nested && (
          <AddChip icon={<Folder />} onClick={() => add({ kind: 'group', id: newStepId(), name: 'Checkout', steps: [] })}>
            Group
          </AddChip>
        )}
        <AddChip icon={<Plug />} onClick={() => add({ kind: 'ws', id: newStepId(), name: 'WebSocket', url: '/ws', messages: ['ping'], expect: '' })}>
          WebSocket
        </AddChip>
        <AddChip
          icon={<MonitorPlay />}
          disabled={!browser}
          title={browser ? undefined : 'Turn on browser VUs for this scenario to load pages in Chromium'}
          onClick={() => add({ kind: 'browser', id: newStepId(), name: 'Load page', url: '/', waitFor: '' })}
        >
          Page load
        </AddChip>
      </div>
    </div>
  );
}

function AddChip({ icon, children, onClick, disabled, title }: { icon: ReactNode; children: ReactNode; onClick: () => void; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-dashed border-zinc-700 px-2.5 text-xs text-zinc-400 transition-colors hover:border-accent-500/50 hover:text-accent-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-zinc-700 disabled:hover:text-zinc-400 [&_svg]:size-3.5"
    >
      <Plus className="-mr-0.5 text-zinc-500" />
      {icon}
      {children}
    </button>
  );
}

function countLeaves(steps: FlowStep[]): number {
  return steps.reduce((n, s) => n + (s.kind === 'group' ? countLeaves(s.steps) : s.kind === 'sleep' ? 0 : 1), 0);
}

function cloneStep<T extends FlowStep>(s: T): T {
  const copy = JSON.parse(JSON.stringify(s)) as T;
  const reid = (x: FlowStep) => {
    x.id = newStepId();
    if (x.kind === 'group') x.steps.forEach(reid);
  };
  reid(copy);
  copy.name = `${s.name} (copy)`;
  return copy;
}

const thinkText = (t: Think | null | undefined) => (!t ? null : t.max !== undefined && t.max > t.min ? `${t.min}–${t.max}s` : `${t.min}s`);

function StepRow({
  index,
  step,
  open,
  onToggle,
  onChange,
  onMove,
  canUp,
  canDown,
  onDuplicate,
  onRemove,
  browser,
}: {
  index: number;
  step: FlowStep;
  open: boolean;
  onToggle: () => void;
  onChange: (s: FlowStep) => void;
  onMove: (by: number) => void;
  canUp: boolean;
  canDown: boolean;
  onDuplicate: () => void;
  onRemove: () => void;
  browser: boolean;
}) {
  const think = 'think' in step ? thinkText(step.think) : null;
  const summary: ReactNode =
    step.kind === 'http' ? (
      <>
        <MethodBadge method={step.method} />
        <span className="min-w-0 truncate font-mono text-xs text-zinc-300">{step.url || '—'}</span>
      </>
    ) : step.kind === 'ws' ? (
      <>
        <MethodBadge method="WS" />
        <span className="min-w-0 truncate font-mono text-xs text-zinc-300">{step.url || '—'}</span>
      </>
    ) : step.kind === 'browser' ? (
      <>
        <MethodBadge method="PAGE" />
        <span className="min-w-0 truncate font-mono text-xs text-zinc-300">{step.url || '—'}</span>
      </>
    ) : step.kind === 'sleep' ? (
      <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
        <Clock className="size-3.5 text-zinc-500" />
        Pause {thinkText(step.think)}
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
        <Folder className="size-3.5 text-amber-300/80" />
        {step.steps.length} step{step.steps.length === 1 ? '' : 's'}
      </span>
    );
  const checks = step.kind === 'http' ? (step.checks?.length ?? 0) : 0;
  const extracts = step.kind === 'http' ? (step.extract?.length ?? 0) : 0;
  return (
    <div className={clsx('rounded-lg border bg-zinc-950/30 transition-colors', open ? 'border-zinc-700' : 'border-zinc-800 hover:border-zinc-700/80')} data-testid="flow-step">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left" aria-expanded={open}>
          <ChevronRight className={clsx('size-3.5 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />
          <span className="w-4 shrink-0 text-right text-[11px] text-zinc-600 tabular">{index + 1}</span>
          {step.kind !== 'sleep' && <span className="max-w-[40%] shrink-0 truncate text-[13px] font-medium text-zinc-100">{step.name}</span>}
          {summary}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {checks > 0 && <Badge tone="emerald">{checks} check{checks === 1 ? '' : 's'}</Badge>}
          {extracts > 0 && <Badge tone="violet">{extracts} extract{extracts === 1 ? '' : 's'}</Badge>}
          {think && step.kind !== 'sleep' && (
            <span className="hidden items-center gap-1 text-[11px] text-zinc-500 sm:inline-flex" title="Think time after the step">
              <Clock className="size-3" />
              {think}
            </span>
          )}
          {step.kind === 'browser' && !browser && <Badge tone="rose">needs browser VUs</Badge>}
          <Menu
            align="right"
            trigger={({ toggle }) => (
              <button type="button" onClick={toggle} aria-label="Step actions" className="flex size-6 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                <MoreHorizontal className="size-4" />
              </button>
            )}
            items={[
              { label: 'Move up', icon: <ArrowUp />, onClick: () => onMove(-1), disabled: !canUp },
              { label: 'Move down', icon: <ArrowDown />, onClick: () => onMove(1), disabled: !canDown },
              { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
              'divider',
              { label: 'Delete', icon: <Trash2 />, onClick: onRemove, danger: true },
            ]}
          />
        </div>
      </div>
      {open && (
        <div className="border-t border-zinc-800/80 px-3 pt-3 pb-3.5">
          {step.kind === 'http' && <HttpStepEditor step={step} onChange={onChange} />}
          {step.kind === 'sleep' && <SleepEditor step={step} onChange={onChange} />}
          {step.kind === 'ws' && <WsStepEditor step={step} onChange={onChange} />}
          {step.kind === 'browser' && <BrowserStepEditor step={step} onChange={onChange} />}
          {step.kind === 'group' && <GroupEditor step={step} onChange={onChange} browser={browser} />}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- step editors

function NameField({ step, onChange }: { step: Leaf | GroupStep; onChange: (s: FlowStep) => void }) {
  return (
    <Field label="Name" hint="Tags every metric from this step (and threshold filters like {step:&quot;Pay&quot;}).">
      <Input value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} maxLength={200} />
    </Field>
  );
}

function ThinkFields({ value, onChange, label = 'Think time after' }: { value: Think | null | undefined; onChange: (t: Think | null) => void; label?: string }) {
  return (
    <Field label={label} hint="Seconds; a random pause between min and max.">
      <div className="flex items-center gap-1.5">
        <NumberInput value={value?.min ?? null} onChange={(n) => onChange(n === null ? null : { min: n, ...(value?.max !== undefined ? { max: value.max } : {}) })} min={0} step={0.5} placeholder="0" inputSize="sm" />
        <span className="text-xs text-zinc-600">to</span>
        <NumberInput
          value={value?.max ?? null}
          onChange={(n) => onChange(value || n !== null ? { min: value?.min ?? 0, ...(n !== null ? { max: n } : {}) } : null)}
          min={0}
          step={0.5}
          placeholder="max"
          inputSize="sm"
          suffix="s"
        />
      </div>
    </Field>
  );
}

type HttpTab = 'query' | 'headers' | 'body' | 'checks' | 'extract' | 'options';

function HttpStepEditor({ step, onChange }: { step: HttpStep; onChange: (s: FlowStep) => void }) {
  const set = (patch: Partial<HttpStep>) => onChange({ ...step, ...patch });
  const bodyType: BodyType = step.bodyType ?? (step.body ? 'raw' : 'none');
  const [tab, setTab] = useState<HttpTab>(() => (step.checks?.length ? 'checks' : bodyType !== 'none' ? 'body' : 'checks'));
  const n = (v: unknown[] | undefined) => (v?.length ? v.length : undefined);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1.5">
        <Select
          aria-label="Method"
          className="w-28 shrink-0"
          value={step.method}
          options={HTTP_METHODS.map((m) => ({ value: m, label: m }))}
          onChange={(e) => set({ method: e.target.value as HttpStep['method'] })}
        />
        <Input aria-label="URL" mono className="min-w-0 flex-1" value={step.url} onChange={(e) => set({ url: e.target.value })} placeholder="/api/products/{{productId}}" />
      </div>
      <NameField step={step} onChange={onChange} />
      <SegmentedControl<HttpTab>
        size="sm"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'query', label: 'Query', count: n(step.query) },
          { value: 'headers', label: 'Headers', count: n(step.headers) },
          { value: 'body', label: bodyType === 'none' ? 'Body' : `Body · ${bodyType}` },
          { value: 'checks', label: 'Checks', count: n(step.checks) },
          { value: 'extract', label: 'Extract', count: n(step.extract) },
          { value: 'options', label: 'Options' },
        ]}
      />
      {tab === 'query' && <PairsEditor value={step.query ?? []} onChange={(query) => set({ query })} keyPlaceholder="page" valuePlaceholder="{{$randomInt(1,20)}}" addLabel="Add parameter" />}
      {tab === 'headers' && <PairsEditor value={step.headers ?? []} onChange={(headers) => set({ headers })} keyPlaceholder="Authorization" valuePlaceholder="Bearer {{secrets.TOKEN}}" addLabel="Add header" />}
      {tab === 'body' && <BodyEditor step={step} onChange={set} />}
      {tab === 'checks' && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-zinc-500">Checks don’t stop the flow: they count towards the checks rate, which thresholds can gate on.</p>
          <AssertionBuilder value={step.checks ?? []} onChange={(checks) => set({ checks })} />
        </div>
      )}
      {tab === 'extract' && <ExtractEditor value={step.extract ?? []} onChange={(extract) => set({ extract })} />}
      {tab === 'options' && (
        <FormGrid cols={2}>
          <ThinkFields value={step.think} onChange={(think) => set({ think })} />
          <Field label="Expected statuses" hint="Other statuses count as failed requests.">
            <Input inputSize="sm" mono value={step.expectedStatus ?? ''} onChange={(e) => set({ expectedStatus: e.target.value || undefined })} placeholder="200-399" />
          </Field>
          <Field label="Timeout">
            <NumberInput value={step.timeoutMs ?? null} onChange={(v) => set({ timeoutMs: v ?? undefined })} min={1} placeholder="test default" suffix="ms" inputSize="sm" />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={step.followRedirects !== false} onChange={(v) => set({ followRedirects: v ? undefined : false })} label="Follow redirects" size="sm" />
          </div>
        </FormGrid>
      )}
    </div>
  );
}

function BodyEditor({ step, onChange }: { step: HttpStep; onChange: (patch: Partial<HttpStep>) => void }) {
  const bodyType: BodyType = step.bodyType ?? (step.body ? 'raw' : 'none');
  let jsonError: string | null = null;
  if (bodyType === 'json' && step.body?.trim() && !step.body.includes('{{')) {
    try {
      JSON.parse(step.body);
    } catch (err) {
      jsonError = err instanceof Error ? err.message : 'Invalid JSON';
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <SegmentedControl<BodyType>
          size="sm"
          value={bodyType}
          onChange={(v) => onChange({ bodyType: v })}
          options={[
            { value: 'none', label: 'None' },
            { value: 'json', label: 'JSON' },
            { value: 'form', label: 'Form' },
            { value: 'raw', label: 'Raw' },
          ]}
        />
        {bodyType === 'json' && (
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200 disabled:opacity-40"
            disabled={Boolean(jsonError) || !step.body?.trim() || step.body.includes('{{')}
            onClick={() => onChange({ body: JSON.stringify(JSON.parse(step.body ?? ''), null, 2) })}
          >
            <Wand2 className="size-3.5" />
            Format
          </button>
        )}
      </div>
      {(bodyType === 'json' || bodyType === 'raw') && (
        <>
          <Textarea
            mono
            rows={Math.min(14, Math.max(4, (step.body ?? '').split('\n').length + 1))}
            value={step.body ?? ''}
            onChange={(e) => onChange({ body: e.target.value })}
            placeholder={bodyType === 'json' ? '{\n  "sku": "{{sku}}",\n  "qty": {{$randomInt(1,3)}}\n}' : 'raw body'}
            spellCheck={false}
          />
          {jsonError ? (
            <p className="text-xs text-rose-300">Not valid JSON: {jsonError}</p>
          ) : (
            <p className="text-xs text-zinc-500">
              {bodyType === 'json' ? 'Sent as application/json unless you set a Content-Type header. ' : ''}
              Templates work here: {'{{name}}'}, {'{{secrets.NAME}}'}, {'{{$uuid}}'}, {'{{$randomInt(1,100)}}'}.
            </p>
          )}
        </>
      )}
      {bodyType === 'form' && <PairsEditor value={step.form ?? []} onChange={(form) => onChange({ form })} keyPlaceholder="email" valuePlaceholder="user{{__VU}}@example.com" addLabel="Add field" />}
      {bodyType === 'none' && <p className="text-xs text-zinc-500">No request body.</p>}
    </div>
  );
}

const EXTRACT_META: Record<LoadExtraction['source'], { label: string; placeholder: string }> = {
  json: { label: 'JSON body', placeholder: '$.data.token' },
  regex: { label: 'Regex on body', placeholder: 'csrf" value="([^"]+)"' },
  header: { label: 'Response header', placeholder: 'location' },
  cookie: { label: 'Cookie', placeholder: 'session' },
  status: { label: 'Status code', placeholder: '' },
};

function ExtractEditor({ value, onChange }: { value: LoadExtraction[]; onChange: (v: LoadExtraction[]) => void }) {
  const update = (i: number, patch: Partial<LoadExtraction>) => onChange(value.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-zinc-500">Saves a value from the response as {'{{name}}'} for the following steps of the same iteration (tokens, ids, CSRF values).</p>
      {value.map((x, i) => (
        <div key={i} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-1.5 sm:flex-nowrap">
          <div className="w-32 shrink-0">
            <Input inputSize="sm" mono aria-label="Variable name" value={x.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="token" />
          </div>
          <span className="text-xs text-zinc-600">from</span>
          <Select
            inputSize="sm"
            aria-label="Source"
            className="w-40 shrink-0"
            value={x.source}
            options={EXTRACTION_SOURCES.map((s) => ({ value: s, label: EXTRACT_META[s].label }))}
            onChange={(e) => update(i, { source: e.target.value as LoadExtraction['source'] })}
          />
          {x.source !== 'status' ? (
            <Input inputSize="sm" mono aria-label="Path" className="min-w-0 flex-1" value={x.path ?? ''} onChange={(e) => update(i, { path: e.target.value })} placeholder={EXTRACT_META[x.source].placeholder} />
          ) : (
            <div className="flex-1" />
          )}
          <RemoveButton label="Remove extraction" onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <AddLink onClick={() => onChange([...value, { name: value.length ? `value${value.length + 1}` : 'token', source: 'json', path: '$.token' }])}>Add extraction</AddLink>
    </div>
  );
}

function SleepEditor({ step, onChange }: { step: SleepStep; onChange: (s: FlowStep) => void }) {
  return (
    <FormGrid cols={2}>
      <ThinkFields label="Pause" value={step.think} onChange={(t) => onChange({ ...step, think: t ?? { min: 0 } })} />
    </FormGrid>
  );
}

function WsStepEditor({ step, onChange }: { step: WsStep; onChange: (s: FlowStep) => void }) {
  const set = (patch: Partial<WsStep>) => onChange({ ...step, ...patch });
  return (
    <div className="flex flex-col gap-3">
      <Field label="URL" hint="ws:// or wss://, or a path on the base URL (http becomes ws).">
        <Input mono value={step.url} onChange={(e) => set({ url: e.target.value })} placeholder="wss://example.com/socket" />
      </Field>
      <NameField step={step} onChange={onChange} />
      <Field label="Messages" hint="One message per line, sent in order once connected. Templates work.">
        <Textarea
          mono
          rows={3}
          value={(step.messages ?? []).join('\n')}
          onChange={(e) => set({ messages: e.target.value.split('\n').filter((m, i, all) => m !== '' || i < all.length - 1) })}
          placeholder={'{"type":"subscribe","channel":"prices"}'}
          spellCheck={false}
        />
      </Field>
      <FormGrid cols={3}>
        <Field label="Replies contain" hint="Empty accepts any message.">
          <Input inputSize="sm" mono value={step.expect ?? ''} onChange={(e) => set({ expect: e.target.value })} placeholder="ack" />
        </Field>
        <Field label="Replies to wait for" hint="Default: one per message.">
          <NumberInput value={step.expectCount ?? null} onChange={(v) => set({ expectCount: v ?? undefined })} min={0} placeholder={String(step.messages?.length ?? 0)} inputSize="sm" />
        </Field>
        <Field label="Hold open">
          <NumberInput value={step.holdMs ?? null} onChange={(v) => set({ holdMs: v ?? undefined })} min={0} placeholder="0" suffix="ms" inputSize="sm" />
        </Field>
        <Field label="Timeout">
          <NumberInput value={step.timeoutMs ?? null} onChange={(v) => set({ timeoutMs: v ?? undefined })} min={1} placeholder="test default" suffix="ms" inputSize="sm" />
        </Field>
        <ThinkFields value={step.think} onChange={(think) => set({ think })} />
      </FormGrid>
      <Field label="Headers">
        <PairsEditor value={step.headers ?? []} onChange={(headers) => set({ headers })} keyPlaceholder="Authorization" valuePlaceholder="Bearer {{secrets.TOKEN}}" addLabel="Add header" />
      </Field>
    </div>
  );
}

function BrowserStepEditor({ step, onChange }: { step: BrowserStep; onChange: (s: FlowStep) => void }) {
  const set = (patch: Partial<BrowserStep>) => onChange({ ...step, ...patch });
  return (
    <div className="flex flex-col gap-3">
      <Field label="Page URL" hint="Loaded in Chromium; records LCP, FCP, TTFB and CLS.">
        <Input mono value={step.url} onChange={(e) => set({ url: e.target.value })} placeholder="/checkout" />
      </Field>
      <NameField step={step} onChange={onChange} />
      <FormGrid cols={3}>
        <Field label="Wait for selector" hint="Optional CSS selector.">
          <Input inputSize="sm" mono value={step.waitFor ?? ''} onChange={(e) => set({ waitFor: e.target.value })} placeholder="#cart-total" />
        </Field>
        <Field label="Timeout">
          <NumberInput value={step.timeoutMs ?? null} onChange={(v) => set({ timeoutMs: v ?? undefined })} min={1} placeholder="30000" suffix="ms" inputSize="sm" />
        </Field>
        <ThinkFields value={step.think} onChange={(think) => set({ think })} />
      </FormGrid>
    </div>
  );
}

function GroupEditor({ step, onChange, browser }: { step: GroupStep; onChange: (s: FlowStep) => void; browser: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      <Field label="Group name" hint="Reported as group_duration and shown as a section in results.">
        <Input value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} maxLength={200} />
      </Field>
      <div className="border-l-2 border-amber-400/20 pl-3">
        <FlowEditor nested steps={step.steps} onChange={(steps) => onChange({ ...step, steps })} browser={browser} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- small pieces

/** Ordered name/value pairs (duplicates allowed, unlike KeyValueEditor's map). */
export function PairsEditor({
  value,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
}: {
  value: KeyValue[];
  onChange: (v: KeyValue[]) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {value.map((p, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            inputSize="sm"
            mono
            aria-label="Name"
            className="min-w-0 basis-2/5"
            value={p.name}
            placeholder={keyPlaceholder}
            onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
          />
          <Input
            inputSize="sm"
            mono
            aria-label="Value"
            className="min-w-0 flex-1"
            value={p.value}
            placeholder={valuePlaceholder}
            onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
          />
          <RemoveButton label="Remove row" onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <AddLink onClick={() => onChange([...value, { name: '', value: '' }])}>{addLabel}</AddLink>
    </div>
  );
}

export function AddLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs text-accent-300 hover:text-accent-200">
      <Plus className="size-3.5" />
      {children}
    </button>
  );
}

export function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-rose-500/10 hover:text-rose-300"
    >
      <X className="size-3.5" />
    </button>
  );
}
