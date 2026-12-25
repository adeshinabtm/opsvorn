import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Plus, Sparkles, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  CORRELATION_LIMITS,
  CORRELATION_LINK_INFO,
  CORRELATION_LINKS,
  CORRELATION_PAGING,
  CORRELATION_PAGING_INFO,
  type CorrelationLink,
  type CorrelationPreview,
  type CorrelationRule,
  type CorrelationRuleInput,
} from '@shared/correlation';
import type { RuleCondition } from '@shared/paging';
import { Field, Input, MultiSelect, NumberInput, Textarea, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useDebounced } from '../../lib/hooks';
import { Eyebrow, useServiceNames } from '../routing/common';
import { conditionProblems, ConditionsEditor, keyed, unkeyed, type Keyed } from '../routing/Conditions';
import { correlationApi, useCorrelationFields, type CorrelationFields } from './api';
import { ChoiceCards, linkFieldLabel, ruleSentence } from './common';

export interface RuleDraft extends Omit<CorrelationRuleInput, 'conditions'> {
  id?: string;
  conditions: Keyed<RuleCondition>[];
}

/** Starting points: one for each way alerts can belong together. */
export const RULE_TEMPLATES: Array<{ link: CorrelationLink; title: string; description: string; input: Partial<CorrelationRuleInput> }> = [
  {
    link: 'dependencies',
    title: 'Services that depend on each other',
    description: 'The database fails and everything that calls it raises an alert. Dependencies come from traces and the service catalog.',
    input: { name: 'Services that depend on each other', windowMinutes: 10 },
  },
  {
    link: 'fields',
    title: 'Same cluster, host or region',
    description: 'One broken machine shows up in many monitors. Alerts that carry the same tag belong together.',
    input: { name: 'Same cluster', fields: ['tag:cluster'], windowMinutes: 15 },
  },
  {
    link: 'set',
    title: 'Alerts you know belong together',
    description: 'You have seen these two or three fire together before. Pick them from your alert history.',
    input: { name: 'Known to fire together', windowMinutes: 15 },
  },
  {
    link: 'time',
    title: 'A storm of critical alerts',
    description: 'When many critical alerts arrive within minutes, page each affected team once instead of for every alert.',
    input: { name: 'Critical alert storm', windowMinutes: 5, paging: 'service', conditions: [{ field: 'severity', op: 'equals', value: 'critical' }] },
  },
];

export function emptyDraft(link: CorrelationLink): RuleDraft {
  const t = RULE_TEMPLATES.find((x) => x.link === link)!.input;
  return {
    name: t.name ?? '',
    description: '',
    enabled: true,
    matchMode: 'all',
    conditions: (t.conditions ?? []).map(keyed),
    link,
    fields: t.fields ?? [],
    members: [],
    windowMinutes: t.windowMinutes ?? 15,
    paging: t.paging ?? 'first',
  };
}

export function draftFromRule(r: CorrelationRule, copy = false): RuleDraft {
  return {
    id: copy ? undefined : r.id,
    name: copy ? `${r.name} (copy)`.slice(0, CORRELATION_LIMITS.name) : r.name,
    description: r.description,
    enabled: r.enabled,
    matchMode: r.matchMode,
    conditions: r.conditions.map(keyed),
    link: r.link,
    fields: r.fields,
    members: r.members,
    windowMinutes: r.windowMinutes,
    paging: r.paging,
  };
}

function problems(d: RuleDraft): string[] {
  const out = conditionProblems(d.conditions);
  if (d.link === 'fields' && !d.fields.length) out.push('Choose at least one value the alerts must share.');
  if (d.link === 'set' && d.members.length < 2) out.push('Choose at least two alerts.');
  if (!(d.windowMinutes >= 1 && d.windowMinutes <= CORRELATION_LIMITS.maxWindowMinutes)) out.push(`Enter a time between 1 and ${CORRELATION_LIMITS.maxWindowMinutes} minutes.`);
  return out;
}

function payloadOf({ id: _id, conditions, ...d }: RuleDraft): CorrelationRuleInput {
  return { ...d, name: d.name.trim(), description: d.description.trim(), conditions: unkeyed(conditions) };
}

export function RuleEditor({ initial, onClose }: { initial: RuleDraft; onClose: () => void }) {
  const [d, setD] = useState<RuleDraft>(initial);
  const [touched, setTouched] = useState(false);
  const svc = useServiceNames();
  const known = useCorrelationFields();
  const set = (next: Partial<RuleDraft>) => setD((x) => ({ ...x, ...next }));
  const open = problems(d);
  const issues = d.name.trim() ? open : ['Give the rule a name.', ...open];

  const save = useAction(() => (d.id ? correlationApi.updateRule(d.id, payloadOf(d)) : correlationApi.createRule(payloadOf(d))), {
    invalidate: [['correlations']],
    success: d.id ? 'Rule saved' : 'Rule created',
    onSuccess: onClose,
  });

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={d.id ? `Edit rule: ${initial.name}` : 'New correlation rule'}
      description="New alerts are compared with the ones that are open. The first rule that finds a match decides."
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
        <section className="flex flex-col gap-3">
          <Eyebrow>Alerts belong together when they</Eyebrow>
          <ChoiceCards
            label="What connects the alerts"
            value={d.link}
            onChange={(link) => set({ link, ...(!d.id && RULE_TEMPLATES.some((t) => t.input.name === d.name) ? { name: RULE_TEMPLATES.find((t) => t.link === link)!.input.name } : {}) })}
            options={CORRELATION_LINKS.map((value) => ({ value, ...CORRELATION_LINK_INFO[value] }))}
          />
          {d.link === 'fields' && <FieldPicker value={d.fields} onChange={(fields) => set({ fields })} known={known.data} />}
          {d.link === 'set' && <MemberPicker value={d.members} onChange={(members) => set({ members })} known={known.data} />}
          <Field label="Time window" htmlFor="rule-window" hint="An alert joins a group when it arrives at most this long after the group’s latest alert.">
            <NumberInput id="rule-window" className="w-40" min={1} max={CORRELATION_LIMITS.maxWindowMinutes} suffix="minutes" value={d.windowMinutes || null} onChange={(n) => set({ windowMinutes: Math.round(n ?? 0) })} />
          </Field>
        </section>

        <ConditionsEditor
          title="Only for alerts where"
          matchMode={d.matchMode}
          conditions={d.conditions}
          serviceOptions={svc.options}
          onChange={set}
          max={CORRELATION_LIMITS.conditions}
          empty="No conditions: the rule looks at every alert."
        />

        <section className="flex flex-col gap-3">
          <Eyebrow>Who is paged</Eyebrow>
          <ChoiceCards
            label="Who is paged"
            className="md:grid-cols-3"
            value={d.paging}
            onChange={(paging) => set({ paging })}
            options={CORRELATION_PAGING.map((value) => ({ value, ...CORRELATION_PAGING_INFO[value] }))}
          />
          <p className="text-xs text-zinc-500">
            Nobody is forgotten: if the alert that paged closes or runs out of people to call while others are still open, the next one starts paging.
          </p>
        </section>

        <Preview d={d} ok={open.length === 0} />

        <section className="flex flex-col gap-3">
          <Field label="Name" required htmlFor="rule-name">
            <Input id="rule-name" value={d.name} maxLength={CORRELATION_LIMITS.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="Description" htmlFor="rule-desc">
            <Textarea id="rule-desc" rows={2} value={d.description} maxLength={CORRELATION_LIMITS.description} onChange={(e) => set({ description: e.target.value })} placeholder="Why these alerts are one problem" />
          </Field>
          <Toggle checked={d.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" description="A rule that is switched off keeps its settings, and its earlier groups stay." />
        </section>
      </div>
    </Drawer>
  );
}

const CUSTOM_FIELD = /^(tag:[^\s:]{1,100}|meta\.[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d+\])*)$/;

function FieldPicker({ value, onChange, known }: { value: string[]; onChange: (v: string[]) => void; known: CorrelationFields | undefined }) {
  const [custom, setCustom] = useState('');
  const seen = useMemo(() => new Map(known?.fields.map((f) => [f.field, f])), [known]);
  const options = useMemo(
    () => [...new Set([...(known?.fields.map((f) => f.field) ?? []), ...value])].map((field) => ({ value: field, label: linkFieldLabel(field), hint: hintOf(seen.get(field), known?.alerts) })),
    [known, seen, value],
  );
  const full = value.length >= CORRELATION_LIMITS.fields;
  const add = () => {
    const field = custom.trim();
    if (!CUSTOM_FIELD.test(field) || full) return;
    onChange([...new Set([...value, field])]);
    setCustom('');
  };
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <Field label="Values the alerts must share" hint={value.length > 1 ? 'All of them must be equal.' : 'Alerts without this value are left alone.'}>
        <MultiSelect options={options} value={value} onChange={(v) => onChange(v.slice(0, CORRELATION_LIMITS.fields))} placeholder="Pick a tag or field…" />
      </Field>
      {value.length > 0 && known && known.alerts > 0 && (
        <ul className="flex flex-col gap-1 text-xs text-zinc-500">
          {value.map((f) => {
            const s = seen.get(f);
            return (
              <li key={f}>
                <span className="text-zinc-300">{linkFieldLabel(f)}</span>:{' '}
                {s?.alerts ? (
                  <>
                    on {s.alerts} of the last {pluralize(known.alerts, 'alert')}
                    {s.examples.length > 0 && <> ({s.examples.slice(0, 3).join(', ')}{s.values > 3 ? ', …' : ''})</>}
                  </>
                ) : (
                  <span className="text-amber-300">on none of the last {pluralize(known.alerts, 'alert')}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Field label="Another tag or payload field" htmlFor="rule-custom-field" hint="tag:<name> for a tag, meta.<path> for a field of the event’s payload.">
        <div className="flex gap-2">
          <Input
            id="rule-custom-field"
            inputSize="sm"
            mono
            className="max-w-xs"
            value={custom}
            placeholder="meta.labels.customer"
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button size="sm" variant="secondary" icon={<Plus />} disabled={full || !CUSTOM_FIELD.test(custom.trim())} onClick={add}>
            Add
          </Button>
        </div>
      </Field>
    </div>
  );
}

function hintOf(f: CorrelationFields['fields'][number] | undefined, total: number | undefined): string | undefined {
  return f && total ? `${f.alerts}/${total} alerts` : undefined;
}

function MemberPicker({ value, onChange, known }: { value: CorrelationRuleInput['members']; onChange: (v: CorrelationRuleInput['members']) => void; known: CorrelationFields | undefined }) {
  const svc = useServiceNames();
  const options = useMemo(
    () => (known?.signatures ?? []).map((s) => ({ value: s.signature, label: s.label, hint: `${s.serviceName} · ${pluralize(s.alerts, 'alert')}` })),
    [known],
  );
  const pick = (signatures: string[]) =>
    onChange(
      signatures.slice(0, CORRELATION_LIMITS.members).flatMap((signature) => {
        const had = value.find((m) => m.signature === signature);
        if (had) return [had];
        const s = known?.signatures.find((x) => x.signature === signature);
        return s ? [{ signature, label: s.label, serviceId: s.serviceId, monitorId: s.monitorId }] : [];
      }),
    );
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <Field label="Alerts that belong together" hint={known ? `From the alerts of the last ${known.days} days.` : undefined}>
        <MultiSelect hideValues options={options} value={value.map((m) => m.signature)} onChange={pick} placeholder="Search your alerts…" emptyText={known ? 'No alerts in the last days' : 'Loading…'} />
      </Field>
      {value.length > 0 && (
        <ul className="flex flex-col divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
          {value.map((m) => (
            <li key={m.signature} className="flex items-center gap-2 px-3 py-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate text-zinc-200" title={m.label}>
                {m.label || m.signature}
              </span>
              {m.serviceId && <Badge tone="neutral">{svc.name(m.serviceId)}</Badge>}
              <IconButton label={`Remove ${m.label || 'alert'}`} size="sm" onClick={() => onChange(value.filter((x) => x.signature !== m.signature))}>
                <X />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What the rule would have done with the alerts of the last days. */
function Preview({ d, ok }: { d: RuleDraft; ok: boolean }) {
  const { name: _name, description: _description, ...rest } = payloadOf(d);
  const body = useDebounced(JSON.stringify({ ...rest, name: 'Preview', description: '', enabled: true }), 500);
  const q = useQuery({
    queryKey: ['correlations', 'preview', body],
    queryFn: () => correlationApi.preview(JSON.parse(body) as CorrelationRuleInput),
    enabled: ok,
    retry: false,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-950/40" aria-live="polite">
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
        <Sparkles className="size-3.5 text-accent-300" />
        <span className="text-xs font-medium text-zinc-200">What this rule would have done</span>
        {q.isFetching && <span className="text-[11px] text-zinc-500">checking…</span>}
      </div>
      <div className="px-3 py-3">
        <p className="text-xs text-zinc-400">{ruleSentence(d)}</p>
        <div className="mt-3">
          {!ok ? (
            <p className="text-xs text-zinc-500">Finish the rule to try it on your recent alerts.</p>
          ) : q.error ? (
            <p className="text-xs text-rose-300">{errorMessage(q.error)}</p>
          ) : !q.data ? (
            <p className="text-xs text-zinc-500">Checking…</p>
          ) : (
            <PreviewResult p={q.data} />
          )}
        </div>
      </div>
    </section>
  );
}

function PreviewResult({ p }: { p: CorrelationPreview }) {
  if (!p.alerts) return <p className="text-xs text-zinc-500">There were no alerts in the last {p.days} days to try it on.</p>;
  if (!p.groups) return <p className="text-xs text-zinc-500">None of the {pluralize(p.alerts, 'alert')} of the last {p.days} days would have been grouped.</p>;
  const saved = p.pagesBefore - p.pagesAfter;
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
        <div>
          <div className="flex items-baseline gap-2 text-lg font-semibold text-zinc-50 tabular">
            {p.pagesBefore} <ArrowRight className="size-4 self-center text-zinc-500" aria-label="to" /> <span className={saved > 0 ? 'text-emerald-300' : undefined}>{p.pagesAfter}</span>
          </div>
          <div className="text-[11px] text-zinc-500">pages in {p.days} days</div>
        </div>
        <div>
          <div className="text-lg font-semibold text-zinc-50 tabular">{p.groups}</div>
          <div className="text-[11px] text-zinc-500">groups</div>
        </div>
        <div>
          <div className="text-lg font-semibold text-zinc-50 tabular">
            {p.grouped}
            <span className="text-sm font-normal text-zinc-500"> of {p.alerts}</span>
          </div>
          <div className="text-[11px] text-zinc-500">alerts in a group</div>
        </div>
      </div>
      <ul className="mt-3 flex flex-col divide-y divide-zinc-800/60 border-t border-zinc-800/60">
        {p.examples.slice(0, 5).map((e, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-xs">
            <span className="min-w-0 flex-1 basis-48 truncate text-zinc-200" title={e.title}>
              {e.title}
            </span>
            <span className="text-zinc-500">
              {pluralize(e.alerts, 'alert')} in {pluralize(e.services.length, 'service')}, {pluralize(e.pages, 'page')}
            </span>
            <span className="text-zinc-600">{formatDateTime(e.at)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
