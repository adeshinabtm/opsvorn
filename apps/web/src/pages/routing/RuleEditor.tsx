import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { CaseSensitive, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ACTION_LABELS, CONDITION_FIELDS, OP_LABELS, type ConditionOp, type RoutingRule, type RuleAction, type RuleActionType, type RuleCondition, type TimeWindow } from '@shared/paging';
import { MONITOR_TYPES } from '@shared/types';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { SeverityBadge, SEVERITIES } from '../../components/status';
import { Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { relativeTime, titleCase } from '../../lib/format';
import { useAction, useDebounced } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { pagingApi } from './api';
import { defaultWindow, Eyebrow, fieldKind, opsFor, useServiceNames, WindowEditor, type FieldKind } from './common';

type Keyed<T> = T & { key: string };

export interface RuleDraft {
  id?: string;
  name: string;
  description: string;
  serviceId: string | null;
  enabled: boolean;
  matchMode: 'all' | 'any';
  conditions: Keyed<RuleCondition>[];
  actions: Keyed<RuleAction>[];
  continueAfter: boolean;
}

let seq = 0;
const nextKey = () => `k${++seq}`;
const keyed = <T extends object>(x: T): Keyed<T> => ({ ...x, key: nextKey() });

export function draftFromRule(rule: RoutingRule, copy = false): RuleDraft {
  return {
    id: copy ? undefined : rule.id,
    name: copy ? `${rule.name} (copy)` : rule.name,
    description: rule.description,
    serviceId: rule.serviceId,
    enabled: rule.enabled,
    matchMode: rule.matchMode,
    conditions: rule.conditions.map(keyed),
    actions: rule.actions.map(keyed),
    continueAfter: rule.continueAfter,
  };
}

export function emptyDraft(serviceId: string | null, partial: Partial<Pick<RuleDraft, 'name' | 'description' | 'matchMode' | 'continueAfter'>> & { conditions?: RuleCondition[]; actions?: RuleAction[] } = {}): RuleDraft {
  return {
    name: partial.name ?? '',
    description: partial.description ?? '',
    serviceId,
    enabled: true,
    matchMode: partial.matchMode ?? 'all',
    conditions: (partial.conditions ?? []).map(keyed),
    actions: (partial.actions ?? [serviceId ? { type: 'set_urgency', urgency: 'low' } : { type: 'route', serviceId: '' }]).map(keyed),
    continueAfter: partial.continueAfter ?? false,
  };
}

/** Starting points offered on an empty rule set. */
export const RULE_TEMPLATES: Array<{ id: string; label: string; description: string; globalOnly?: boolean; build: (serviceId: string | null) => RuleDraft }> = [
  {
    id: 'route-team',
    label: 'Route by team label',
    description: 'Send alerts whose payload names a team to that team’s service.',
    globalOnly: true,
    build: () =>
      emptyDraft(null, {
        name: 'Route payments alerts',
        conditions: [{ field: 'meta.labels.team', op: 'equals', value: 'payments' }],
        actions: [{ type: 'route', serviceId: '' }],
      }),
  },
  {
    id: 'low-urgency',
    label: 'Warnings wait for business hours',
    description: 'Warning and info alerts become low urgency: notified in support hours, never at 3am.',
    build: (serviceId) =>
      emptyDraft(serviceId, {
        name: 'Warnings are low urgency',
        conditions: [{ field: 'severity', op: 'in', value: ['warning', 'info'] }],
        actions: [{ type: 'set_urgency', urgency: 'low' }],
      }),
  },
  {
    id: 'drop-staging',
    label: 'Drop staging noise',
    description: 'Discard events from non-production environments before they create alerts.',
    build: (serviceId) =>
      emptyDraft(serviceId, {
        name: 'Drop staging events',
        conditions: [{ field: 'meta.env', op: 'in', value: ['staging', 'dev'] }],
        actions: [{ type: 'suppress', mode: 'drop' }],
      }),
  },
  {
    id: 'delay-flappy',
    label: 'Give flaky checks five minutes',
    description: 'Hold the page for alerts that usually recover on their own; resolve within the delay and nobody is woken.',
    build: (serviceId) =>
      emptyDraft(serviceId, {
        name: 'Hold timeouts for 5 minutes',
        conditions: [{ field: 'summary', op: 'contains', value: 'timeout' }],
        actions: [
          { type: 'delay', minutes: 5 },
          { type: 'note', text: 'Held for 5 minutes: timeouts usually recover by themselves.' },
        ],
      }),
  },
];

// ------------------------------------------------------------------ value coercion

const isWindow = (v: unknown): v is TimeWindow => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function coerceValue(op: ConditionOp, kind: FieldKind, value: RuleCondition['value']): RuleCondition['value'] {
  if (op === 'exists' || op === 'not_exists') return undefined;
  if (op === 'within' || op === 'outside') return isWindow(value) ? value : defaultWindow();
  if (op === 'in' || op === 'not_in') {
    if (Array.isArray(value)) return value;
    const s = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    return s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  if (op === 'gt' || op === 'lt') {
    const n = typeof value === 'number' ? value : Number(value);
    return value === '' || value === undefined || !Number.isFinite(n) ? undefined : n;
  }
  if (Array.isArray(value)) return value[0] ?? (kind === 'severity' ? 'critical' : '');
  if (isWindow(value) || value === undefined) return kind === 'severity' ? 'critical' : kind === 'monitor_type' ? 'http' : '';
  return String(value);
}

function defaultCondition(): Keyed<RuleCondition> {
  return keyed({ field: 'summary', op: 'contains', value: '' });
}

function defaultAction(type: RuleActionType): RuleAction {
  switch (type) {
    case 'route':
      return { type, serviceId: '' };
    case 'set_severity':
      return { type, severity: 'warning' };
    case 'set_urgency':
      return { type, urgency: 'low' };
    case 'suppress':
      return { type, mode: 'record' };
    case 'dedup_key':
      return { type, template: '{{source}}:{{meta.host}}' };
    case 'set_summary':
      return { type, template: '[{{meta.env}}] {{summary}}' };
    case 'extract':
      return { type, source: 'details', regex: 'host=(\\S+)', target: 'host' };
    case 'note':
      return { type, text: '' };
    case 'delay':
      return { type, minutes: 5 };
  }
}

/** Client-side checks for things the form makes easy to miss; the server validates everything again. */
function problems(d: RuleDraft): string[] {
  const out: string[] = [];
  if (!d.name.trim()) out.push('Give the rule a name.');
  d.conditions.forEach((c, i) => {
    const n = i + 1;
    if (c.field === 'meta.' || (c.field.startsWith('meta.') && !/^meta\.[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d+\])*$/.test(c.field)))
      out.push(`Condition ${n}: enter a payload path such as meta.labels.team.`);
    if ((c.op === 'in' || c.op === 'not_in') && !(Array.isArray(c.value) && c.value.length)) out.push(`Condition ${n}: add at least one value.`);
    if ((c.op === 'gt' || c.op === 'lt') && typeof c.value !== 'number') out.push(`Condition ${n}: enter a number.`);
    if ((c.op === 'within' || c.op === 'outside') && isWindow(c.value) && !c.value.days.length) out.push(`Condition ${n}: pick at least one day.`);
    if (c.field === 'service' && (c.op === 'equals' || c.op === 'not_equals') && !c.value) out.push(`Condition ${n}: pick a service.`);
  });
  if (!d.actions.length) out.push('Add at least one action.');
  d.actions.forEach((a, i) => {
    const n = i + 1;
    if (a.type === 'route' && !a.serviceId) out.push(`Action ${n}: pick the service to route to.`);
    if ((a.type === 'dedup_key' || a.type === 'set_summary') && !a.template.trim()) out.push(`Action ${n}: enter a template.`);
    if (a.type === 'note' && !a.text.trim()) out.push(`Action ${n}: write the note.`);
    if (a.type === 'extract' && (!a.source.trim() || !a.regex || !a.target.trim())) out.push(`Action ${n}: fill in the field, pattern and target.`);
  });
  return out;
}

const strip = <T extends { key: string }>({ key: _key, ...rest }: T) => rest;

function payloadOf(d: RuleDraft) {
  return {
    serviceId: d.serviceId,
    name: d.name.trim(),
    description: d.description.trim(),
    enabled: d.enabled,
    matchMode: d.matchMode,
    conditions: d.conditions.map(strip) as RuleCondition[],
    actions: d.actions.map(strip) as RuleAction[],
    continueAfter: d.continueAfter,
  };
}

// ------------------------------------------------------------------ editor

export function RuleEditor({ initial, onClose }: { initial: RuleDraft; onClose: () => void }) {
  const [d, setD] = useState<RuleDraft>(initial);
  const [touched, setTouched] = useState(false);
  const svc = useServiceNames();
  const isGlobal = d.serviceId === null;
  const issues = problems(d);

  const save = useAction(() => (d.id ? pagingApi.updateRule(d.id, payloadOf(d)) : pagingApi.createRule(payloadOf(d))), {
    invalidate: [['paging']],
    success: d.id ? 'Rule saved' : 'Rule created',
    onSuccess: onClose,
  });

  const setCondition = (key: string, next: RuleCondition) => setD((x) => ({ ...x, conditions: x.conditions.map((c) => (c.key === key ? { ...next, key } : c)) }));
  const setAction = (key: string, next: RuleAction) => setD((x) => ({ ...x, actions: x.actions.map((a) => (a.key === key ? { ...next, key } : a)) }));

  const scopeOptions = [{ value: '', label: 'Global (runs first, can route)' }, ...svc.options];

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={d.id ? `Edit rule: ${initial.name}` : 'New routing rule'}
      description="Conditions decide which alerts the rule applies to; actions run in order on every match."
      footer={
        <>
          {touched && issues.length > 0 && <span className="mr-auto truncate text-xs text-amber-300">{issues[0]}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={save.isPending}
            onClick={() => {
              setTouched(true);
              if (!issues.length) save.mutate();
            }}
          >
            {d.id ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <FormGrid>
          <Field label="Name" required htmlFor="rule-name">
            <Input id="rule-name" value={d.name} maxLength={200} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="e.g. Warnings are low urgency" autoFocus />
          </Field>
          <Field label="Rule set" htmlFor="rule-scope" hint={isGlobal ? 'Global rules run for every alert before service rules.' : 'Runs after global rules, for this service’s alerts.'}>
            <Select
              id="rule-scope"
              options={scopeOptions}
              value={d.serviceId ?? ''}
              onChange={(e) => {
                const serviceId = e.target.value || null;
                setD((x) => ({ ...x, serviceId, actions: serviceId ? x.actions.filter((a) => a.type !== 'route') : x.actions }));
              }}
            />
          </Field>
        </FormGrid>
        <Field label="Description" htmlFor="rule-desc">
          <Textarea id="rule-desc" rows={2} value={d.description} maxLength={1000} onChange={(e) => setD({ ...d, description: e.target.value })} placeholder="Why this rule exists (shown to responders on matched alerts)" />
        </Field>

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Eyebrow>When</Eyebrow>
            <SegmentedControl
              size="sm"
              value={d.matchMode}
              onChange={(matchMode) => setD({ ...d, matchMode })}
              options={[
                { value: 'all', label: 'all conditions match' },
                { value: 'any', label: 'any condition matches' },
              ]}
            />
          </div>
          {d.conditions.length === 0 && (
            <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-2.5 text-xs text-zinc-500">No conditions: this rule applies to every alert in its rule set.</p>
          )}
          {d.conditions.map((c, i) => (
            <ConditionRow
              key={c.key}
              index={i}
              c={c}
              serviceOptions={svc.options}
              onChange={(next) => setCondition(c.key, next)}
              onRemove={() => setD((x) => ({ ...x, conditions: x.conditions.filter((y) => y.key !== c.key) }))}
            />
          ))}
          <div>
            <Button size="sm" variant="secondary" icon={<Plus />} disabled={d.conditions.length >= 25} onClick={() => setD((x) => ({ ...x, conditions: [...x.conditions, defaultCondition()] }))}>
              Add condition
            </Button>
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <Eyebrow>Then</Eyebrow>
          {d.actions.map((a, i) => (
            <ActionRow
              key={a.key}
              index={i}
              a={a}
              isGlobal={isGlobal}
              serviceOptions={svc.options}
              onChange={(next) => setAction(a.key, next)}
              onRemove={d.actions.length > 1 ? () => setD((x) => ({ ...x, actions: x.actions.filter((y) => y.key !== a.key) })) : undefined}
            />
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="secondary" icon={<Plus />} disabled={d.actions.length >= 20} onClick={() => setD((x) => ({ ...x, actions: [...x.actions, keyed(defaultAction(isGlobal ? 'route' : 'set_severity'))] }))}>
              Add action
            </Button>
            <span className="text-[11px] text-zinc-500">
              Templates: <code className="text-zinc-400">{'{{summary}}'}</code>, <code className="text-zinc-400">{'{{meta.labels.team}}'}</code>, fallbacks with{' '}
              <code className="text-zinc-400">{"{{meta.host || 'unknown'}}"}</code>
            </span>
          </div>
        </section>

        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle checked={d.enabled} onChange={(enabled) => setD({ ...d, enabled })} label="Enabled" description="Disabled rules are skipped (and shown as skipped in the simulator)." />
          <Toggle
            checked={d.continueAfter}
            onChange={(continueAfter) => setD({ ...d, continueAfter })}
            label="Keep evaluating after a match"
            description="Otherwise the first matching rule in the set wins."
          />
        </div>

        <RulePreview draft={d} ok={issues.length === 0} />
      </div>
    </Drawer>
  );
}

function ConditionRow({
  c,
  index,
  onChange,
  onRemove,
  serviceOptions,
}: {
  c: RuleCondition;
  index: number;
  onChange: (c: RuleCondition) => void;
  onRemove: () => void;
  serviceOptions: Array<{ value: string; label: string }>;
}) {
  const kind = fieldKind(c.field);
  const ops = opsFor(kind);
  const textual = (kind === 'text' || kind === 'meta' || kind === 'tags') && !['exists', 'not_exists', 'gt', 'lt'].includes(c.op);

  const setField = (selected: string) => {
    const field = selected === 'meta.' ? (c.field.startsWith('meta.') ? c.field : 'meta.') : selected;
    const k = fieldKind(field);
    const allowed = opsFor(k);
    const op = allowed.includes(c.op) ? c.op : allowed[0]!;
    onChange({ field, op, value: coerceValue(op, k, k === kind ? c.value : undefined), ...(c.caseSensitive && k !== 'time' ? { caseSensitive: true } : {}) });
  };

  return (
    <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-2.5">
      <span className="mt-1.5 w-5 shrink-0 text-center text-[11px] text-zinc-600 tabular">{index + 1}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
        <Select
          inputSize="sm"
          className="w-44"
          aria-label="Field"
          value={kind === 'meta' ? 'meta.' : c.field}
          options={CONDITION_FIELDS.map((f) => ({ value: f.value, label: f.label }))}
          onChange={(e) => setField(e.target.value)}
        />
        {kind === 'meta' && (
          <Input
            inputSize="sm"
            mono
            className="w-48"
            aria-label="Payload path"
            value={c.field}
            placeholder="meta.labels.team"
            onChange={(e) => {
              const raw = e.target.value.trim();
              onChange({ ...c, field: raw.startsWith('meta.') ? raw : `meta.${raw.replace(/^meta\.?/, '')}` });
            }}
          />
        )}
        <Select
          inputSize="sm"
          className="w-44"
          aria-label="Operator"
          value={c.op}
          options={ops.map((op) => ({ value: op, label: OP_LABELS[op] }))}
          onChange={(e) => {
            const op = e.target.value as ConditionOp;
            onChange({ ...c, op, value: coerceValue(op, kind, c.value) });
          }}
        />
        <div className={clsx('min-w-0', kind === 'time' ? 'basis-full' : 'min-w-[12rem] flex-1')}>
          <ValueEditor c={c} kind={kind} serviceOptions={serviceOptions} onChange={(value) => onChange({ ...c, value })} />
        </div>
      </div>
      {textual && (
        <IconButton
          label={c.caseSensitive ? 'Case sensitive (click to ignore case)' : 'Ignoring case (click to match case)'}
          size="sm"
          variant={c.caseSensitive ? 'secondary' : 'ghost'}
          className={clsx('mt-0.5', c.caseSensitive ? 'text-accent-200' : 'text-zinc-600')}
          onClick={() => onChange({ ...c, caseSensitive: !c.caseSensitive || undefined })}
        >
          <CaseSensitive />
        </IconButton>
      )}
      <IconButton label="Remove condition" size="sm" className="mt-0.5" onClick={onRemove}>
        <Trash2 />
      </IconButton>
    </div>
  );
}

function ValueEditor({
  c,
  kind,
  onChange,
  serviceOptions,
}: {
  c: RuleCondition;
  kind: FieldKind;
  onChange: (v: RuleCondition['value']) => void;
  serviceOptions: Array<{ value: string; label: string }>;
}) {
  if (c.op === 'exists' || c.op === 'not_exists') return <p className="pt-1.5 text-xs text-zinc-600">No value needed</p>;
  if (kind === 'time') return <WindowEditor value={isWindow(c.value) ? c.value : defaultWindow()} onChange={onChange} />;
  const choices =
    kind === 'severity'
      ? SEVERITIES.map((s) => ({ value: s, label: titleCase(s) }))
      : kind === 'service'
        ? serviceOptions
        : kind === 'monitor_type'
          ? MONITOR_TYPES.map((t) => ({ value: t, label: t }))
          : null;
  if (c.op === 'in' || c.op === 'not_in') {
    const list = Array.isArray(c.value) ? c.value : [];
    return choices ? (
      <MultiSelect options={choices} value={list} onChange={onChange} placeholder="Pick values…" />
    ) : (
      <TagInput value={list} onChange={onChange} placeholder="Type a value and press Enter" />
    );
  }
  if (c.op === 'gt' || c.op === 'lt') {
    return <NumberInput inputSize="sm" value={typeof c.value === 'number' ? c.value : null} onChange={(n) => onChange(n ?? undefined)} placeholder="0" />;
  }
  if (choices) {
    return <Select inputSize="sm" options={choices} placeholder={kind === 'service' ? 'Pick a service' : undefined} value={String(c.value ?? '')} onChange={(e) => onChange(e.target.value)} />;
  }
  const regex = c.op === 'matches' || c.op === 'not_matches';
  return (
    <Input
      inputSize="sm"
      mono={regex}
      value={typeof c.value === 'string' || typeof c.value === 'number' ? String(c.value) : ''}
      onChange={(e) => onChange(e.target.value)}
      placeholder={regex ? '^disk (full|almost full)' : kind === 'tags' ? 'tag' : 'value'}
      aria-label="Value"
    />
  );
}

const SUPPRESS_HELP = { record: 'Keep the alert for the record, but page nobody.', drop: 'Discard the event: no alert is created.' };

function ActionRow({
  a,
  index,
  isGlobal,
  onChange,
  onRemove,
  serviceOptions,
}: {
  a: RuleAction;
  index: number;
  isGlobal: boolean;
  onChange: (a: RuleAction) => void;
  onRemove?: () => void;
  serviceOptions: Array<{ value: string; label: string }>;
}) {
  const types = (Object.keys(ACTION_LABELS) as RuleActionType[]).filter((t) => isGlobal || t !== 'route');
  return (
    <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-2.5">
      <span className="mt-1.5 w-5 shrink-0 text-center text-[11px] text-zinc-600 tabular">{index + 1}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
        <Select
          inputSize="sm"
          className="w-48"
          aria-label="Action"
          value={a.type}
          options={types.map((t) => ({ value: t, label: ACTION_LABELS[t] }))}
          onChange={(e) => onChange(defaultAction(e.target.value as RuleActionType))}
        />
        <div className="min-w-[14rem] flex-1">
          <ActionParams a={a} onChange={onChange} serviceOptions={serviceOptions} />
        </div>
      </div>
      {onRemove && (
        <IconButton label="Remove action" size="sm" className="mt-0.5" onClick={onRemove}>
          <Trash2 />
        </IconButton>
      )}
    </div>
  );
}

function ActionParams({ a, onChange, serviceOptions }: { a: RuleAction; onChange: (a: RuleAction) => void; serviceOptions: Array<{ value: string; label: string }> }) {
  switch (a.type) {
    case 'route':
      return <Select inputSize="sm" options={serviceOptions} placeholder="Pick a service" value={a.serviceId} onChange={(e) => onChange({ ...a, serviceId: e.target.value })} aria-label="Service" />;
    case 'set_severity':
      return (
        <SegmentedControl
          size="sm"
          value={a.severity}
          onChange={(severity: Severity) => onChange({ ...a, severity })}
          options={SEVERITIES.map((s) => ({ value: s, label: titleCase(s) }))}
        />
      );
    case 'set_urgency':
      return (
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={a.urgency}
            onChange={(urgency) => onChange({ ...a, urgency })}
            options={[
              { value: 'high', label: 'High' },
              { value: 'low', label: 'Low' },
            ]}
          />
          <span className="text-[11px] text-zinc-500">{a.urgency === 'low' ? 'Outside support hours, notify quietly and page when they start.' : 'Page now, around the clock.'}</span>
        </div>
      );
    case 'suppress':
      return (
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={a.mode}
            onChange={(mode) => onChange({ ...a, mode })}
            options={[
              { value: 'record', label: 'Record only' },
              { value: 'drop', label: 'Drop' },
            ]}
          />
          <span className="text-[11px] text-zinc-500">{SUPPRESS_HELP[a.mode]}</span>
        </div>
      );
    case 'dedup_key':
      return <Input inputSize="sm" mono value={a.template} maxLength={300} onChange={(e) => onChange({ ...a, template: e.target.value })} placeholder="{{source}}:{{meta.host}}" aria-label="Dedup key template" />;
    case 'set_summary':
      return <Input inputSize="sm" mono value={a.template} maxLength={500} onChange={(e) => onChange({ ...a, template: e.target.value })} placeholder="[{{meta.env}}] {{summary}}" aria-label="Summary template" />;
    case 'extract':
      return (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1.4fr_1fr]">
          <Input inputSize="sm" mono value={a.source} onChange={(e) => onChange({ ...a, source: e.target.value })} placeholder="details" aria-label="From field" title="Field to read: summary, details or meta.<path>" />
          <Input inputSize="sm" mono value={a.regex} onChange={(e) => onChange({ ...a, regex: e.target.value })} placeholder="host=(\S+)" aria-label="Pattern" title="Regular expression; the first capture group is kept" />
          <Input inputSize="sm" mono value={a.target} onChange={(e) => onChange({ ...a, target: e.target.value })} placeholder="host" aria-label="Into meta field" title="Stored as meta.<target>" />
        </div>
      );
    case 'note':
      return <Input inputSize="sm" value={a.text} maxLength={500} onChange={(e) => onChange({ ...a, text: e.target.value })} placeholder="Runbook: https://wiki/runbooks/disk-full" aria-label="Note" />;
    case 'delay':
      return (
        <div className="flex flex-wrap items-center gap-2">
          <NumberInput inputSize="sm" className="w-32" min={1} max={1440} value={a.minutes} suffix="min" onChange={(n) => onChange({ ...a, minutes: Math.max(1, Math.min(1440, Math.round(n ?? 1))) })} />
          <span className="text-[11px] text-zinc-500">If it resolves within the delay, nobody is paged.</span>
        </div>
      );
  }
}

// ------------------------------------------------------------------ live preview

function RulePreview({ draft, ok }: { draft: RuleDraft; ok: boolean }) {
  const svc = useServiceNames();
  const body = useMemo(
    () => ({ serviceId: draft.serviceId, matchMode: draft.matchMode, conditions: draft.conditions.map(strip) as RuleCondition[] }),
    [draft.serviceId, draft.matchMode, draft.conditions],
  );
  const debounced = useDebounced(JSON.stringify(body), 450);
  const conditionsOk = ok || !problems({ ...draft, name: draft.name || 'x', actions: [] }).some((p) => p.startsWith('Condition'));
  const preview = useQuery({
    queryKey: ['paging', 'rule-preview', debounced],
    queryFn: () => pagingApi.previewRule(JSON.parse(debounced) as typeof body),
    enabled: conditionsOk,
    retry: false,
    staleTime: 30_000,
  });
  const [shown, setShown] = useState(preview.data);
  useEffect(() => {
    if (preview.data) setShown(preview.data);
  }, [preview.data]);

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-950/40">
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
        <Sparkles className="size-3.5 text-accent-300" />
        <span className="text-xs font-medium text-zinc-200">Backtest against recent alerts</span>
        {preview.isFetching && <span className="text-[11px] text-zinc-500">checking…</span>}
      </div>
      <div className="px-3 py-2.5">
        {!conditionsOk ? (
          <p className="text-xs text-zinc-500">Finish the conditions to see which recent alerts would match.</p>
        ) : preview.error ? (
          <p className="text-xs text-rose-300">{errorMessage(preview.error)}</p>
        ) : !shown ? (
          <p className="text-xs text-zinc-500">Checking…</p>
        ) : shown.total === 0 ? (
          <p className="text-xs text-zinc-500">No alerts yet {draft.serviceId ? 'for this service' : ''} to test against.</p>
        ) : (
          <>
            <p className="text-[13px] text-zinc-300">
              Would have matched <span className="font-semibold text-zinc-50 tabular">{shown.matched}</span> of the last <span className="tabular">{shown.total}</span> alerts
              {draft.serviceId ? ` on ${svc.name(draft.serviceId)}` : ''}.
            </p>
            {shown.examples.length > 0 && (
              <ul className="mt-2 flex flex-col divide-y divide-zinc-800/60">
                {shown.examples.slice(0, 6).map((e) => (
                  <li key={e.id} className="flex items-center gap-2 py-1.5 text-xs">
                    <SeverityBadge severity={e.severity} />
                    <a href={`/alerts/${e.id}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-zinc-300 hover:text-zinc-50">
                      {e.summary}
                    </a>
                    <span className="shrink-0 text-zinc-500">{svc.name(e.serviceId)}</span>
                    <span className="w-16 shrink-0 text-right text-zinc-600">{relativeTime(e.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
