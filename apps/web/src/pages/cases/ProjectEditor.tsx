import clsx from 'clsx';
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronLeft,
  CircleDot,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  BUILTIN_STATUS_KEYS,
  CASE_PRIORITIES,
  CASE_SOURCE_KINDS,
  CATEGORY_META,
  DEFAULT_JIRA_SYNC,
  DEFAULT_SERVICENOW_SYNC,
  describeConditions,
  PRIORITY_META,
  RULE_TRIGGERS,
  SERVICENOW_STATES,
  STATUS_CATEGORIES,
  STATUS_COLORS,
  statusKeyFromName,
  TRIGGER_META,
  type CasePriority,
  type CaseProjectSummary,
  type CaseRule,
  type CaseRuleActions,
  type CaseStatusDef,
  type ProjectSync,
  type RuleTrigger,
  type SlaPolicy,
  type StatusCategory,
  type StatusColor,
} from '@shared/cases';
import { EmptyState, ErrorState, LoadingState, Tabs } from '../../components/data';
import { Field, FormGrid, FormSection, Input, KeyValueEditor, MultiSelect, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices, useUsers } from '../../lib/hooks';
import { casesApi, useCaseFacets, useCaseProjects, useConnectionOptions, type ProjectInput, type RuleInput } from './api';
import { PriorityChip, STATUS_DOT, StatusChip, TicketGlyph } from './common';

type Tab = 'general' | 'statuses' | 'slas' | 'rules' | 'sync';

function SaveBar({ dirty, saving, onSave, onReset, disabled, note }: { dirty: boolean; saving: boolean; onSave: () => void; onReset: () => void; disabled?: boolean; note?: ReactNode }) {
  return (
    <div data-bottom-bar className="sticky bottom-0 z-10 -mx-4 mt-6 flex items-center gap-2 border-t border-zinc-800/80 bg-zinc-950/90 px-4 py-3 backdrop-blur sm:-mx-5 sm:px-5">
      <span className="text-xs text-zinc-500">{note ?? (dirty ? 'Unsaved changes' : 'All changes saved')}</span>
      <div className="ml-auto flex gap-2">
        <Button variant="ghost" onClick={onReset} disabled={!dirty || saving}>
          Discard
        </Button>
        <Button variant="primary" onClick={onSave} loading={saving} disabled={!dirty || disabled}>
          Save changes
        </Button>
      </div>
    </div>
  );
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function useSaveProject(p: CaseProjectSummary, success = 'Project saved') {
  return useAction((body: ProjectInput) => casesApi.updateProject(p.id, body), { invalidate: ['cases'], success });
}

// ------------------------------------------------------------------ general

function GeneralTab({ p, canEdit }: { p: CaseProjectSummary; canEdit: boolean }) {
  const users = useUsers();
  const channels = useChannels();
  const facets = useCaseFacets();
  const initial = { name: p.name, description: p.description, defaultAssigneeId: p.defaultAssigneeId, defaultTeam: p.defaultTeam ?? '', notifyChannelIds: p.notifyChannelIds };
  const [d, setD] = useState(initial);
  useEffect(() => setD(initial), [p]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useSaveProject(p);
  const dirty = !same(d, initial);
  return (
    <div>
      <FormSection title="Project" description="The key prefixes every case number and can't change.">
        <FormGrid>
          <Field label="Key">
            <Input value={p.key} disabled mono />
          </Field>
          <Field label="Name" htmlFor="p-name" required>
            <Input id="p-name" value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} disabled={!canEdit} maxLength={100} />
          </Field>
        </FormGrid>
        <Field label="Description" htmlFor="p-desc" hint="What belongs in this project">
          <Textarea id="p-desc" value={d.description} onChange={(e) => setD({ ...d, description: e.target.value })} disabled={!canEdit} rows={3} maxLength={2000} />
        </Field>
      </FormSection>
      <FormSection title="Defaults" description="Applied to new cases when the creator, template or rule doesn't say otherwise.">
        <FormGrid>
          <Field label="Default assignee" htmlFor="p-assignee">
            <Select
              id="p-assignee"
              value={d.defaultAssigneeId ?? ''}
              onChange={(e) => setD({ ...d, defaultAssigneeId: e.target.value || null })}
              placeholder="Nobody: cases start unassigned"
              options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))}
              disabled={!canEdit}
            />
          </Field>
          <Field label="Default team" htmlFor="p-team">
            <Input id="p-team" list="p-teams" value={d.defaultTeam} onChange={(e) => setD({ ...d, defaultTeam: e.target.value })} placeholder="None" disabled={!canEdit} maxLength={80} />
            <datalist id="p-teams">
              {(facets.data?.teams ?? []).map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </Field>
        </FormGrid>
      </FormSection>
      <FormSection
        title="Notifications"
        description={
          <>
            New cases, SLA breaches and closures are posted to these channels. Manage them in{' '}
            <Link to="/channels" className="text-accent-300 hover:underline">
              Channels
            </Link>
            .
          </>
        }
      >
        <Field label="Channels">
          <MultiSelect
            value={d.notifyChannelIds}
            onChange={(notifyChannelIds) => setD({ ...d, notifyChannelIds })}
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            placeholder="No channels"
            emptyText="No channels yet"
            disabled={!canEdit}
          />
        </Field>
      </FormSection>
      {canEdit && (
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          disabled={!d.name.trim()}
          onReset={() => setD(initial)}
          onSave={() => save.mutate({ ...d, name: d.name.trim(), defaultTeam: d.defaultTeam.trim() || null })}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ statuses

type StatusDraft = CaseStatusDef & { isNew?: boolean };

function ColorPicker({ value, onChange, disabled }: { value: StatusColor; onChange: (c: StatusColor) => void; disabled?: boolean }) {
  return (
    <Menu
      align="left"
      width="w-40"
      items={STATUS_COLORS.map((c) => ({ label: c, icon: <span className={clsx('size-2.5 rounded-full', STATUS_DOT[c])} />, onClick: () => onChange(c) }))}
      trigger={({ toggle }) => (
        <button
          type="button"
          onClick={toggle}
          disabled={disabled}
          aria-label="Color"
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-zinc-800 bg-zinc-950/60 hover:border-zinc-700 disabled:cursor-default"
        >
          <span className={clsx('size-3 rounded-full', STATUS_DOT[value])} />
        </button>
      )}
    />
  );
}

function StatusesTab({ p, canEdit }: { p: CaseProjectSummary; canEdit: boolean }) {
  const [list, setList] = useState<StatusDraft[]>(p.statuses);
  useEffect(() => setList(p.statuses), [p]);
  const save = useSaveProject(p, 'Statuses saved');
  const dirty = !same(
    list.map(({ isNew: _n, ...s }) => s),
    p.statuses,
  );
  const update = (i: number, patch: Partial<StatusDraft>) => setList((l) => l.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, by: number) =>
    setList((l) => {
      const next = [...l];
      const [x] = next.splice(i, 1);
      next.splice(i + by, 0, x!);
      return next;
    });
  const keys = list.map((s) => (s.isNew ? statusKeyFromName(s.name) : s.key));
  const dupes = keys.filter((k, i) => k && keys.indexOf(k) !== i);
  const invalid = list.some((s) => !s.name.trim()) || dupes.length > 0;
  return (
    <div className="flex flex-col gap-5">
      <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-400">
        Statuses are the board columns, in this order. Each one belongs to a category: <b className="font-medium text-zinc-200">To do</b> keeps the response SLA running,{' '}
        <b className="font-medium text-zinc-200">In progress</b> stops it, and <b className="font-medium text-zinc-200">Done</b> closes the case. Open, In progress and Closed are built in: rename
        and recolor them, but they stay.
      </p>
      <Card className="divide-y divide-zinc-800/70">
        {list.map((s, i) => {
          const builtin = (BUILTIN_STATUS_KEYS as readonly string[]).includes(s.key) && !s.isNew;
          return (
            <div key={s.isNew ? `new-${i}` : s.key} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <div className="flex flex-col">
                <button type="button" aria-label="Move up" disabled={!canEdit || i === 0} onClick={() => move(i, -1)} className="cursor-pointer text-zinc-600 hover:text-zinc-200 disabled:opacity-30">
                  <ArrowUp className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Move down"
                  disabled={!canEdit || i === list.length - 1}
                  onClick={() => move(i, 1)}
                  className="cursor-pointer text-zinc-600 hover:text-zinc-200 disabled:opacity-30"
                >
                  <ArrowDown className="size-3.5" />
                </button>
              </div>
              <ColorPicker value={s.color} onChange={(color) => update(i, { color })} disabled={!canEdit} />
              <div className="min-w-40 flex-1 sm:max-w-xs">
                <Input value={s.name} onChange={(e) => update(i, { name: e.target.value })} disabled={!canEdit} maxLength={40} aria-label="Status name" />
              </div>
              <Select
                value={s.category}
                onChange={(e) => update(i, { category: e.target.value as StatusCategory })}
                options={STATUS_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_META[c].label }))}
                disabled={!canEdit || builtin}
                className="w-36"
                aria-label="Category"
              />
              <span className="font-mono text-[11px] text-zinc-600">{s.isNew ? statusKeyFromName(s.name) || '…' : s.key}</span>
              {dupes.includes(keys[i]!) && <span className="text-[11px] text-rose-300">duplicate</span>}
              {builtin ? (
                <Badge className="ml-auto">built in</Badge>
              ) : (
                canEdit && (
                  <button
                    type="button"
                    aria-label={`Remove ${s.name}`}
                    onClick={() => setList((l) => l.filter((_, j) => j !== i))}
                    className="ml-auto cursor-pointer rounded p-1 text-zinc-600 hover:bg-zinc-800 hover:text-rose-300"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                )
              )}
            </div>
          );
        })}
      </Card>
      {canEdit && (
        <div className="flex items-center gap-3">
          <Button
            icon={<Plus />}
            disabled={list.length >= 20}
            onClick={() => {
              const at = list.findIndex((s) => s.category === 'done');
              const next = [...list];
              next.splice(at < 0 ? list.length : at, 0, { key: '', name: '', category: 'active', color: 'violet', isNew: true });
              setList(next);
            }}
          >
            Add status
          </Button>
          <span className="text-xs text-zinc-500">Removing a status that cases still use is refused; move those cases first.</span>
        </div>
      )}
      <div>
        <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Board preview</div>
        <div className="flex gap-2 overflow-x-auto pb-1">
          {list.map((s, i) => (
            <div key={i} className="w-40 shrink-0 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2">
              <StatusChip name={s.name || 'Untitled'} color={s.color} category={s.category} />
              <div className="mt-1 text-[11px] text-zinc-500">{CATEGORY_META[s.category].label}</div>
            </div>
          ))}
        </div>
      </div>
      {canEdit && (
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          disabled={invalid}
          note={invalid ? 'Every status needs a unique name' : undefined}
          onReset={() => setList(p.statuses)}
          onSave={() =>
            save.mutate({
              statuses: list.map((s) => ({ ...(s.isNew ? {} : { key: s.key }), name: s.name.trim(), category: s.category, color: s.color })),
            })
          }
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ SLAs

/** "90", "90m", "4h", "3d", "1d 6h" → minutes. */
export function parseDuration(text: string): number | null | 'invalid' {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  let total = 0;
  let rest = t;
  const re = /^\s*(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)(?![a-z])/;
  while (rest.trim()) {
    const m = re.exec(rest);
    if (!m) return 'invalid';
    const n = Number(m[1]);
    const unit = m[2]![0];
    total += unit === 'm' ? n : unit === 'h' ? n * 60 : unit === 'd' ? n * 1440 : n * 10080;
    rest = rest.slice(m[0].length);
  }
  return Math.round(total);
}

function minsText(m: number | null): string {
  if (!m) return '';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  return [d ? `${d}d` : '', h ? `${h}h` : '', mm ? `${mm}m` : ''].filter(Boolean).join(' ');
}

function SlaInput({ value, onChange, disabled, label }: { value: string; onChange: (v: string) => void; disabled?: boolean; label: string }) {
  const parsed = parseDuration(value);
  const bad = parsed === 'invalid' || (typeof parsed === 'number' && (parsed < 1 || parsed > 525_600));
  return (
    <div className="flex flex-col gap-0.5">
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="No target" disabled={disabled} aria-label={label} className={clsx('w-32', bad && '!border-rose-500/60')} />
      <span className={clsx('h-4 text-[11px]', bad ? 'text-rose-300' : 'text-zinc-600')}>{bad ? 'Like 30m, 4h or 2d' : typeof parsed === 'number' ? `${parsed} min` : ''}</span>
    </div>
  );
}

function SlasTab({ p, canEdit }: { p: CaseProjectSummary; canEdit: boolean }) {
  const toDraft = (s: SlaPolicy) => Object.fromEntries(CASE_PRIORITIES.map((k) => [k, { response: minsText(s[k].responseMins), resolve: minsText(s[k].resolveMins) }])) as Record<CasePriority, { response: string; resolve: string }>;
  const [d, setD] = useState(() => toDraft(p.slas));
  useEffect(() => setD(toDraft(p.slas)), [p]);
  const save = useSaveProject(p, 'SLA targets saved');
  const out = Object.fromEntries(
    CASE_PRIORITIES.map((k) => {
      const r = parseDuration(d[k].response);
      const s = parseDuration(d[k].resolve);
      return [k, { responseMins: r, resolveMins: s }];
    }),
  ) as Record<CasePriority, { responseMins: number | null | 'invalid'; resolveMins: number | null | 'invalid' }>;
  const errors = CASE_PRIORITIES.filter((k) => {
    const { responseMins: r, resolveMins: s } = out[k];
    if (r === 'invalid' || s === 'invalid') return true;
    if ((r !== null && (r < 1 || r > 525_600)) || (s !== null && (s < 1 || s > 525_600))) return true;
    return r !== null && s !== null && r > s;
  });
  const dirty = !same(out, Object.fromEntries(CASE_PRIORITIES.map((k) => [k, p.slas[k]])));
  return (
    <div className="flex flex-col gap-5">
      <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-400">
        First response: time from opening until the case leaves To do or someone other than the reporter comments. Resolution: time until it reaches a Done status. Leave a target empty to
        skip it. Clocks start when the case opens; changing the priority measures the case against the new targets.
      </p>
      <Card>
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-b border-zinc-800 text-left text-[11px] text-zinc-500">
              <th className="px-4 py-2 font-medium">Priority</th>
              <th className="px-4 py-2 font-medium">First response</th>
              <th className="px-4 py-2 font-medium">Resolution</th>
              <th className="px-4 py-2 font-medium" />
            </tr>
          </thead>
          <tbody>
            {CASE_PRIORITIES.map((k) => (
              <tr key={k} className="border-b border-zinc-800/60 last:border-0">
                <td className="px-4 py-2 align-top">
                  <div className="flex items-center gap-2 pt-1.5">
                    <PriorityChip priority={k} />
                    <span className="text-zinc-300">{PRIORITY_META[k].label}</span>
                  </div>
                </td>
                <td className="px-4 py-2 align-top">
                  <SlaInput label={`${k} response`} value={d[k].response} onChange={(v) => setD({ ...d, [k]: { ...d[k], response: v } })} disabled={!canEdit} />
                </td>
                <td className="px-4 py-2 align-top">
                  <SlaInput label={`${k} resolution`} value={d[k].resolve} onChange={(v) => setD({ ...d, [k]: { ...d[k], resolve: v } })} disabled={!canEdit} />
                </td>
                <td className="px-4 py-2 pt-3.5 align-top text-xs text-rose-300">
                  {errors.includes(k) && typeof out[k].responseMins === 'number' && typeof out[k].resolveMins === 'number' && out[k].responseMins > out[k].resolveMins
                    ? 'Response is longer than resolution'
                    : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {canEdit && (
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          disabled={errors.length > 0}
          note={errors.length ? `Check ${errors.join(', ')}` : undefined}
          onReset={() => setD(toDraft(p.slas))}
          onSave={() => save.mutate({ slas: out as SlaPolicy })}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ rules

const SOURCE_OPTIONS = CASE_SOURCE_KINDS.map((s) => ({ value: s, label: s === 'servicenow' ? 'ServiceNow' : s.charAt(0).toUpperCase() + s.slice(1) }));
const KEEP = '__keep__';

function RuleModal({ p, rule, onClose }: { p: CaseProjectSummary; rule?: CaseRule; onClose: () => void }) {
  const users = useUsers();
  const services = useServices();
  const channels = useChannels();
  const facets = useCaseFacets();
  const [name, setName] = useState(rule?.name ?? '');
  const [trigger, setTrigger] = useState<RuleTrigger>(rule?.trigger ?? 'alert');
  const [cond, setCond] = useState(rule?.conditions ?? {});
  const [act, setAct] = useState<CaseRuleActions>(rule?.actions ?? {});
  const save = useAction((body: RuleInput) => (rule ? casesApi.updateRule(p.id, rule.id, body) : casesApi.createRule(p.id, body)), {
    invalidate: ['cases'],
    success: rule ? 'Rule saved' : 'Rule created',
    onSuccess: onClose,
  });
  const userOptions = (users.data ?? []).map((u) => ({ value: u.id, label: u.name }));
  const actionCount = Object.keys(act).length;
  const needsLabels = trigger === 'labeled' && !cond.labels?.length;
  const submit = () => save.mutate({ name: name.trim(), trigger, conditions: cond, actions: act, enabled: rule?.enabled ?? true });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Bot />}
      title={rule ? `Edit "${rule.name}"` : 'New automation rule'}
      description={`Rules run in order for ${p.key}; each matching rule applies its actions.`}
      footer={
        <>
          {needsLabels && <span className="mr-auto text-xs text-amber-300">Pick the labels that trigger this rule</span>}
          {!needsLabels && trigger !== 'alert' && !actionCount && <span className="mr-auto text-xs text-zinc-500">Pick at least one action</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={save.isPending} disabled={!name.trim() || needsLabels || (trigger !== 'alert' && !actionCount)}>
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <FormGrid>
          <Field label="Name" htmlFor="r-name" required>
            <Input id="r-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout alerts to payments team" maxLength={100} />
          </Field>
          <Field label="When" htmlFor="r-trigger" hint={TRIGGER_META[trigger].description}>
            <Select id="r-trigger" value={trigger} onChange={(e) => setTrigger(e.target.value as RuleTrigger)} options={RULE_TRIGGERS.map((t) => ({ value: t, label: TRIGGER_META[t].label }))} />
          </Field>
        </FormGrid>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
          <div className="mb-3 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Only if (all that are set)</div>
          <FormGrid>
            <Field label={trigger === 'alert' ? 'Priority (from alert severity)' : 'Priority'}>
              <MultiSelect
                value={cond.priorities ?? []}
                onChange={(v) => setCond({ ...cond, priorities: v as CasePriority[] })}
                options={CASE_PRIORITIES.map((k) => ({ value: k, label: `${k} · ${PRIORITY_META[k].label}` }))}
                placeholder="Any priority"
              />
            </Field>
            <Field label="Service">
              <MultiSelect
                value={cond.serviceIds ?? []}
                onChange={(serviceIds) => setCond({ ...cond, serviceIds })}
                options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                placeholder="Any service"
                emptyText="No services"
              />
            </Field>
            <Field label={trigger === 'labeled' ? 'Labels added' : 'Has label'} required={trigger === 'labeled'}>
              <TagInput value={cond.labels ?? []} onChange={(labels) => setCond({ ...cond, labels })} placeholder="Any label" suggestions={(facets.data?.labels ?? []).map((l) => l.label)} />
            </Field>
            <Field label={trigger === 'alert' ? 'Alert summary contains' : 'Title contains'} htmlFor="r-text">
              <Input id="r-text" value={cond.text ?? ''} onChange={(e) => setCond({ ...cond, text: e.target.value })} placeholder="Any text" maxLength={200} />
            </Field>
            {trigger !== 'alert' && (
              <Field label="Opened from">
                <MultiSelect value={cond.sources ?? []} onChange={(v) => setCond({ ...cond, sources: v as typeof cond.sources })} options={SOURCE_OPTIONS} placeholder="Any source" />
              </Field>
            )}
          </FormGrid>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
          <div className="mb-3 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
            Then {trigger === 'alert' && <span className="font-normal tracking-normal normal-case">(the case opens in {p.key}; these adjust it)</span>}
          </div>
          <FormGrid>
            <Field label="Set priority" htmlFor="r-priority">
              <Select
                id="r-priority"
                value={act.priority ?? KEEP}
                onChange={(e) => {
                  const { priority: _drop, ...rest } = act;
                  setAct(e.target.value === KEEP ? rest : { ...rest, priority: e.target.value as CasePriority });
                }}
                options={[{ value: KEEP, label: "Don't change" }, ...CASE_PRIORITIES.map((k) => ({ value: k, label: `${k} · ${PRIORITY_META[k].label}` }))]}
              />
            </Field>
            <Field label="Assign to" htmlFor="r-assignee">
              <Select
                id="r-assignee"
                value={act.assigneeId === undefined ? KEEP : (act.assigneeId ?? '')}
                onChange={(e) => {
                  const { assigneeId: _drop, ...rest } = act;
                  setAct(e.target.value === KEEP ? rest : { ...rest, assigneeId: e.target.value || null });
                }}
                options={[{ value: KEEP, label: "Don't change" }, { value: '', label: 'Unassign' }, ...userOptions]}
              />
            </Field>
            <Field label="Set team" htmlFor="r-team">
              <Input
                id="r-team"
                value={act.team ?? ''}
                onChange={(e) => {
                  const { team: _drop, ...rest } = act;
                  setAct(e.target.value ? { ...rest, team: e.target.value } : rest);
                }}
                placeholder="Don't change"
                maxLength={80}
              />
            </Field>
            <Field label="Move to status" htmlFor="r-status">
              <Select
                id="r-status"
                value={act.status ?? KEEP}
                onChange={(e) => {
                  const { status: _drop, ...rest } = act;
                  setAct(e.target.value === KEEP ? rest : { ...rest, status: e.target.value });
                }}
                options={[{ value: KEEP, label: "Don't change" }, ...p.statuses.map((s) => ({ value: s.key, label: `${s.name} (${CATEGORY_META[s.category].label})` }))]}
              />
            </Field>
            <Field label="Add labels">
              <TagInput
                value={act.addLabels ?? []}
                onChange={(addLabels) => {
                  const { addLabels: _drop, ...rest } = act;
                  setAct(addLabels.length ? { ...rest, addLabels } : rest);
                }}
                placeholder="None"
                suggestions={(facets.data?.labels ?? []).map((l) => l.label)}
              />
            </Field>
            <Field label="Add watchers">
              <MultiSelect
                value={act.watcherIds ?? []}
                onChange={(watcherIds) => {
                  const { watcherIds: _drop, ...rest } = act;
                  setAct(watcherIds.length ? { ...rest, watcherIds } : rest);
                }}
                options={userOptions}
                placeholder="Nobody"
              />
            </Field>
          </FormGrid>
          <div className="mt-4 flex flex-col gap-4">
            <Field
              label="Notify channels"
              hint={
                <>
                  Posts the case to these channels. Manage them in{' '}
                  <Link to="/channels" className="text-accent-300 hover:underline">
                    Channels
                  </Link>
                  .
                </>
              }
            >
              <MultiSelect
                value={act.notifyChannelIds ?? []}
                onChange={(notifyChannelIds) => {
                  const { notifyChannelIds: _drop, ...rest } = act;
                  setAct(notifyChannelIds.length ? { ...rest, notifyChannelIds } : rest);
                }}
                options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
                placeholder="None"
                emptyText="No channels yet"
              />
            </Field>
            <Field label="Add a comment" htmlFor="r-comment" hint="Markdown. Posted as an automation comment.">
              <Textarea
                id="r-comment"
                value={act.comment ?? ''}
                onChange={(e) => {
                  const { comment: _drop, ...rest } = act;
                  setAct(e.target.value ? { ...rest, comment: e.target.value } : rest);
                }}
                rows={3}
                maxLength={5000}
                placeholder="Runbook: https://…"
              />
            </Field>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function describeActions(a: CaseRuleActions, names: { user: (id: string) => string; status: (k: string) => string; channel: (id: string) => string }): string[] {
  const out: string[] = [];
  if (a.priority) out.push(`set ${a.priority}`);
  if (a.assigneeId !== undefined) out.push(a.assigneeId ? `assign ${names.user(a.assigneeId)}` : 'unassign');
  if (a.team) out.push(`team ${a.team}`);
  if (a.status) out.push(`move to ${names.status(a.status)}`);
  if (a.addLabels?.length) out.push(`label ${a.addLabels.join(', ')}`);
  if (a.watcherIds?.length) out.push(`add ${a.watcherIds.length} watcher${a.watcherIds.length === 1 ? '' : 's'}`);
  if (a.notifyChannelIds?.length) out.push(`notify ${a.notifyChannelIds.map(names.channel).join(', ')}`);
  if (a.comment) out.push('comment');
  return out;
}

function RulesTab({ p, canEdit }: { p: CaseProjectSummary; canEdit: boolean }) {
  const users = useUsers();
  const services = useServices();
  const channels = useChannels();
  const [editing, setEditing] = useState<CaseRule | 'new' | null>(null);
  const toggle = useAction((r: CaseRule) => casesApi.updateRule(p.id, r.id, { enabled: !r.enabled }), { invalidate: ['cases'], success: (_d, r) => (r.enabled ? `Paused "${r.name}"` : `Enabled "${r.name}"`) });
  const remove = useAction((r: CaseRule) => casesApi.deleteRule(p.id, r.id), { invalidate: ['cases'], success: 'Rule deleted' });
  const reorder = useAction((ids: string[]) => casesApi.reorderRules(p.id, ids), { invalidate: ['cases'] });
  const names = {
    user: (id: string) => users.data?.find((u) => u.id === id)?.name ?? 'someone',
    status: (k: string) => p.statuses.find((s) => s.key === k)?.name ?? k,
    channel: (id: string) => channels.data?.find((c) => c.id === id)?.name ?? 'a channel',
    service: (id: string) => services.data?.find((s) => s.id === id)?.name ?? 'a service',
  };
  const move = (i: number, by: number) => {
    const ids = p.rules.map((r) => r.id);
    const [x] = ids.splice(i, 1);
    ids.splice(i + by, 0, x!);
    reorder.mutate(ids);
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-4">
        <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-400">
          Rules open cases from alerts and keep cases tidy: route by service, escalate on SLA breach, close when everything linked resolves. They run top to bottom, and every matching rule applies.
          Repeat alerts with the same service and dedup key join the open case instead of opening another.
        </p>
        {canEdit && (
          <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')} className="ml-auto">
            New rule
          </Button>
        )}
      </div>
      {!p.rules.length ? (
        <EmptyState
          icon={<Bot />}
          title="No rules yet"
          description="Try: when an alert fires for the checkout service at P1 or P2, open a case assigned to the payments team."
          action={
            canEdit && (
              <Button icon={<Plus />} onClick={() => setEditing('new')}>
                Create a rule
              </Button>
            )
          }
        />
      ) : (
        <Card className="divide-y divide-zinc-800/70">
          {p.rules.map((r, i) => {
            const conds = describeConditions(r.conditions, { service: names.service });
            const acts = describeActions(r.actions, names);
            return (
              <div key={r.id} className={clsx('flex items-start gap-3 px-4 py-3', !r.enabled && 'opacity-60')}>
                {canEdit && (
                  <div className="flex flex-col pt-0.5">
                    <button type="button" aria-label="Move up" disabled={i === 0 || reorder.isPending} onClick={() => move(i, -1)} className="cursor-pointer text-zinc-600 hover:text-zinc-200 disabled:opacity-30">
                      <ArrowUp className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="Move down"
                      disabled={i === p.rules.length - 1 || reorder.isPending}
                      onClick={() => move(i, 1)}
                      className="cursor-pointer text-zinc-600 hover:text-zinc-200 disabled:opacity-30"
                    >
                      <ArrowDown className="size-3.5" />
                    </button>
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-zinc-100">{r.name}</span>
                    {!r.enabled && <Badge>Paused</Badge>}
                    <Badge tone="violet">{TRIGGER_META[r.trigger].label}</Badge>
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-zinc-400">
                    {conds.length ? <>If {conds.join(' and ')} → </> : <>Always → </>}
                    <span className="text-zinc-300">{acts.length ? acts.join(', ') : 'open a case'}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-zinc-600">
                    {r.fired ? `Fired ${r.fired} time${r.fired === 1 ? '' : 's'}${r.lastFiredAt ? `, last ${relativeTime(r.lastFiredAt)}` : ''}` : 'Has not fired yet'}
                  </div>
                </div>
                {canEdit && (
                  <div className="flex items-center gap-1">
                    <Toggle checked={r.enabled} onChange={() => toggle.mutate(r)} size="sm" />
                    <Menu
                      align="right"
                      width="w-40"
                      items={[
                        { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(r) },
                        {
                          label: 'Delete',
                          icon: <Trash2 />,
                          danger: true,
                          onClick: async () => {
                            if (await confirmDialog({ title: `Delete "${r.name}"?`, confirmLabel: 'Delete', danger: true })) remove.mutate(r);
                          },
                        },
                      ]}
                      trigger={({ toggle: open }) => (
                        <Button size="sm" variant="ghost" onClick={open} aria-label={`${r.name} actions`}>
                          <MoreHorizontal className="size-4" />
                        </Button>
                      )}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </Card>
      )}
      {editing && <RuleModal p={p} rule={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

// ------------------------------------------------------------------ ticket sync

const AUTO_OPTIONS = [
  { value: '', label: 'Only when someone asks' },
  { value: 'P1', label: 'Automatically for P1' },
  { value: 'P2', label: 'Automatically for P1–P2' },
  { value: 'P3', label: 'Automatically for P1–P3' },
  { value: 'P4', label: 'Automatically for P1–P4' },
  { value: 'P5', label: 'Automatically for every case' },
];

function SyncTab({ p, canEdit }: { p: CaseProjectSummary; canEdit: boolean }) {
  const options = useConnectionOptions();
  const conns = (options.data ?? []).filter((o) => o.kind === 'jira' || o.kind === 'servicenow');
  const [d, setD] = useState<ProjectSync>(p.sync);
  const [extra, setExtra] = useState(() => (Object.keys(p.sync.extraFields ?? {}).length ? JSON.stringify(p.sync.extraFields, null, 2) : ''));
  useEffect(() => {
    setD(p.sync);
    setExtra(Object.keys(p.sync.extraFields ?? {}).length ? JSON.stringify(p.sync.extraFields, null, 2) : '');
  }, [p]);
  const save = useSaveProject(p, 'Ticket sync saved');
  const kind = conns.find((c) => c.id === d.connectionId)?.kind as 'jira' | 'servicenow' | undefined;
  let extraFields: Record<string, unknown> | 'invalid' = {};
  try {
    const parsed: unknown = extra.trim() ? JSON.parse(extra) : {};
    extraFields = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : 'invalid';
  } catch {
    extraFields = 'invalid';
  }
  const next = { ...d, extraFields: extraFields === 'invalid' ? d.extraFields : extraFields };
  const dirty = !same(next, p.sync) || extraFields === 'invalid';
  const pickConnection = (id: string) => {
    const k = conns.find((c) => c.id === id)?.kind;
    if (!id) return setD({ ...d, connectionId: null });
    // A different kind of system: start from its defaults.
    const defaults = k === 'servicenow' ? DEFAULT_SERVICENOW_SYNC : DEFAULT_JIRA_SYNC;
    setD(
      k === kind
        ? { ...d, connectionId: id }
        : { ...defaults, connectionId: id, autoCreate: d.autoCreate, syncComments: d.syncComments, extraFields: d.extraFields, projectKey: undefined, issueType: undefined, assignmentGroup: undefined },
    );
  };
  const remoteLabel = kind === 'servicenow' ? 'ServiceNow state' : 'Jira status';
  return (
    <div>
      <FormSection title="Connection" description="Cases in this project can open and follow a ticket in Jira or ServiceNow.">
        {conns.length ? (
          <FormGrid>
            <Field label="Sync with" htmlFor="s-conn">
              <Select
                id="s-conn"
                value={d.connectionId ?? ''}
                onChange={(e) => pickConnection(e.target.value)}
                options={[{ value: '', label: 'Off' }, ...conns.map((c) => ({ value: c.id, label: `${c.name} (${c.kind === 'jira' ? 'Jira' : 'ServiceNow'})` }))]}
                disabled={!canEdit}
              />
            </Field>
            <Field label="Open tickets" htmlFor="s-auto">
              <Select
                id="s-auto"
                value={d.autoCreate ?? ''}
                onChange={(e) => setD({ ...d, autoCreate: (e.target.value || null) as CasePriority | null })}
                options={AUTO_OPTIONS}
                disabled={!canEdit || !d.connectionId}
              />
            </Field>
          </FormGrid>
        ) : (
          <p className="text-[13px] text-zinc-400">
            No Jira or ServiceNow connection yet.{' '}
            <Link to="/cases/settings?tab=connections" className="text-accent-300 hover:underline">
              Add one
            </Link>{' '}
            first.
          </p>
        )}
        {d.connectionId && (
          <Toggle
            checked={d.syncComments}
            onChange={(syncComments) => setD({ ...d, syncComments })}
            label="Sync comments both ways"
            description="Opsvorn comments are posted to the ticket, and ticket comments show up on the case."
            disabled={!canEdit}
          />
        )}
      </FormSection>
      {d.connectionId && kind && (
        <>
          <FormSection title={kind === 'jira' ? 'Jira project' : 'ServiceNow record'} description="Leave empty to use the connection's defaults.">
            <FormGrid>
              {kind === 'jira' ? (
                <>
                  <Field label="Project key" htmlFor="s-pkey">
                    <Input id="s-pkey" value={d.projectKey ?? ''} onChange={(e) => setD({ ...d, projectKey: e.target.value })} placeholder="From the connection" disabled={!canEdit} mono />
                  </Field>
                  <Field label="Issue type" htmlFor="s-itype">
                    <Input id="s-itype" value={d.issueType ?? ''} onChange={(e) => setD({ ...d, issueType: e.target.value })} placeholder="From the connection" disabled={!canEdit} />
                  </Field>
                </>
              ) : (
                <Field label="Assignment group" htmlFor="s-group">
                  <Input id="s-group" value={d.assignmentGroup ?? ''} onChange={(e) => setD({ ...d, assignmentGroup: e.target.value })} placeholder="From the connection" disabled={!canEdit} />
                </Field>
              )}
            </FormGrid>
          </FormSection>
          <FormSection title="Status mapping" description={`Opsvorn status → ${remoteLabel} when a case changes, and ${remoteLabel} → Opsvorn status when the ticket changes.`}>
            <div className="grid grid-cols-1 gap-2">
              <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Outbound</div>
              {p.statuses.map((s) => (
                <div key={s.key} className="grid grid-cols-[180px_16px_minmax(0,240px)] items-center gap-2">
                  <StatusChip name={s.name} color={s.color} category={s.category} />
                  <span className="text-zinc-600">→</span>
                  {kind === 'servicenow' ? (
                    <Select
                      inputSize="sm"
                      value={d.statusMap[s.key] ?? ''}
                      onChange={(e) => setD({ ...d, statusMap: { ...d.statusMap, [s.key]: e.target.value } })}
                      options={[{ value: '', label: "Don't change the state" }, ...Object.entries(SERVICENOW_STATES).map(([v, label]) => ({ value: v, label: `${label} (${v})` }))]}
                      disabled={!canEdit}
                    />
                  ) : (
                    <Input
                      inputSize="sm"
                      value={d.statusMap[s.key] ?? ''}
                      onChange={(e) => setD({ ...d, statusMap: { ...d.statusMap, [s.key]: e.target.value } })}
                      placeholder="Don't transition"
                      disabled={!canEdit}
                    />
                  )}
                </div>
              ))}
              <div className="mt-4 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Inbound</div>
              <p className="-mt-1 text-xs text-zinc-500">
                {remoteLabel} (name or value, any case) → Opsvorn status key ({p.statuses.map((s) => s.key).join(', ')}).{' '}
                {kind === 'servicenow'
                  ? 'Unmapped states follow their category: New is To do, In Progress and On Hold are In progress, Resolved, Closed and Canceled are Done.'
                  : 'Unmapped Jira statuses follow their status category.'}
              </p>
              {canEdit ? (
                <KeyValueEditor
                  key={`${d.connectionId}-${JSON.stringify(p.sync.remoteStatusMap)}`}
                  value={d.remoteStatusMap}
                  onChange={(remoteStatusMap) => setD({ ...d, remoteStatusMap })}
                  keyPlaceholder={remoteLabel}
                  valuePlaceholder="Opsvorn status key"
                  addLabel="Add mapping"
                />
              ) : (
                <ul className="text-xs text-zinc-300">
                  {Object.entries(d.remoteStatusMap).map(([k, v]) => (
                    <li key={k}>
                      {k} → {v}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </FormSection>
          <FormSection
            title="Priority mapping"
            description={kind === 'jira' ? 'Opsvorn priority → Jira priority name. Leave empty to not set it.' : 'Opsvorn priority → ServiceNow "urgency/impact", like 1/2.'}
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {CASE_PRIORITIES.map((k) => (
                <div key={k} className="flex items-center gap-2">
                  <PriorityChip priority={k} />
                  <span className="text-zinc-600">→</span>
                  <Input
                    inputSize="sm"
                    value={d.priorityMap[k] ?? ''}
                    onChange={(e) => setD({ ...d, priorityMap: { ...d.priorityMap, [k]: e.target.value } })}
                    placeholder="Not set"
                    disabled={!canEdit}
                    className="w-40"
                  />
                </div>
              ))}
            </div>
          </FormSection>
          <FormSection title="Extra fields" description={kind === 'jira' ? 'JSON merged into the fields of every new issue, like components or custom fields.' : 'JSON merged into every new record.'}>
            <Field error={extraFields === 'invalid' ? 'Not a JSON object' : undefined}>
              <Textarea value={extra} onChange={(e) => setExtra(e.target.value)} rows={4} mono placeholder={kind === 'jira' ? '{ "components": [{ "name": "checkout" }] }' : '{ "u_environment": "production" }'} disabled={!canEdit} />
            </Field>
          </FormSection>
        </>
      )}
      {canEdit && (
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          disabled={extraFields === 'invalid'}
          onReset={() => {
            setD(p.sync);
            setExtra(Object.keys(p.sync.extraFields ?? {}).length ? JSON.stringify(p.sync.extraFields, null, 2) : '');
          }}
          onSave={() => {
            const clean = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
            save.mutate({
              sync: {
                ...next,
                statusMap: clean(next.statusMap),
                priorityMap: clean(next.priorityMap as Record<string, string>),
                remoteStatusMap: clean(next.remoteStatusMap),
              },
            });
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ page

export default function ProjectEditor() {
  const { key = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const canEdit = useCan('admin');
  const projects = useCaseProjects(true);
  const options = useConnectionOptions();
  const p = projects.data?.find((x) => x.key === key.toUpperCase());
  const syncConn = options.data?.find((o) => o.id === p?.sync.connectionId);
  const tab = (params.get('tab') as Tab) || 'general';
  useDocumentTitle(p ? `${p.key} settings` : 'Project settings');
  const archive = useAction((archived: boolean) => casesApi.updateProject(p!.id, { archived }), {
    invalidate: ['cases'],
    success: (_d, archived) => (archived ? `${p?.key} archived` : `${p?.key} restored`),
  });
  const remove = useAction(() => casesApi.deleteProject(p!.id), {
    invalidate: ['cases'],
    success: `${p?.key} deleted`,
    onSuccess: () => void navigate('/cases/settings', { replace: true }),
  });
  const tabs = useMemo(
    () =>
      [
        { value: 'general', label: 'General', icon: <Settings2 /> },
        { value: 'statuses', label: 'Statuses', icon: <CircleDot />, count: p?.statuses.length },
        { value: 'slas', label: 'SLAs', icon: <AlarmClock /> },
        { value: 'rules', label: 'Automation', icon: <Bot />, count: p?.rules.length },
        { value: 'sync', label: 'Ticket sync', icon: <RefreshCw /> },
      ] as Array<{ value: Tab; label: string; icon: ReactNode; count?: number }>,
    [p],
  );

  if (projects.isLoading) return <LoadingState />;
  if (projects.error) return <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />;
  if (!p)
    return (
      <EmptyState
        icon={<X />}
        title={`No project ${key}`}
        action={
          <Link to="/cases/settings" className="text-sm text-accent-300 hover:underline">
            Back to settings
          </Link>
        }
      />
    );
  const total = p.counts.open + p.counts.active + p.counts.done;
  return (
    <>
      <div className="mb-5 flex flex-col gap-2">
        <Link to="/cases/settings" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300">
          <ChevronLeft className="size-3.5" /> Case settings
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <span className="rounded-md bg-accent-500/15 px-2 py-0.5 font-mono text-sm font-semibold text-accent-200">{p.key}</span>
          <h1 className="text-xl font-semibold text-zinc-50">{p.name}</h1>
          {p.archived && <Badge tone="amber">Archived</Badge>}
          {syncConn && (syncConn.kind === 'jira' || syncConn.kind === 'servicenow') && (
            <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
              <TicketGlyph kind={syncConn.kind} /> syncs with {syncConn.name}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Link to={`/cases?project=${p.key}`} className="text-xs text-zinc-400 hover:text-zinc-200 hover:underline">
              {total} case{total === 1 ? '' : 's'} · {p.counts.open + p.counts.active} open
            </Link>
            {canEdit && (
              <Menu
                align="right"
                width="w-52"
                items={[
                  p.archived
                    ? { label: 'Restore project', icon: <ArchiveRestore />, onClick: () => archive.mutate(false) }
                    : {
                        label: 'Archive project',
                        icon: <Archive />,
                        onClick: async () => {
                          if (
                            await confirmDialog({
                              title: `Archive ${p.key}?`,
                              message: 'Its cases stay readable, but the project leaves pickers, the board and rules stop running.',
                              confirmLabel: 'Archive',
                            })
                          )
                            archive.mutate(true);
                        },
                      },
                  'divider',
                  {
                    label: 'Delete project',
                    icon: <Trash2 />,
                    danger: true,
                    disabled: total > 0,
                    hint: total > 0 ? 'has cases' : undefined,
                    onClick: async () => {
                      if (await confirmDialog({ title: `Delete ${p.key}?`, message: 'The project, its rules and its settings are deleted.', confirmLabel: 'Delete', danger: true, typeToConfirm: p.key }))
                        remove.mutate();
                    },
                  },
                ]}
                trigger={({ toggle }) => (
                  <Button variant="ghost" onClick={toggle} aria-label="Project actions">
                    <MoreHorizontal className="size-4" />
                  </Button>
                )}
              />
            )}
          </div>
        </div>
        {p.description && <p className="max-w-3xl text-[13px] text-zinc-400">{p.description}</p>}
      </div>
      <Tabs
        tabs={tabs}
        value={tab}
        onChange={(t) =>
          setParams(
            (prev) => {
              const n = new URLSearchParams(prev);
              if (t === 'general') n.delete('tab');
              else n.set('tab', t);
              return n;
            },
            { replace: true },
          )
        }
        className="mb-6"
      />
      {!canEdit && <p className="mb-4 rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">Only admins can change project settings.</p>}
      {tab === 'general' && <GeneralTab p={p} canEdit={canEdit} />}
      {tab === 'statuses' && <StatusesTab p={p} canEdit={canEdit} />}
      {tab === 'slas' && <SlasTab p={p} canEdit={canEdit} />}
      {tab === 'rules' && <RulesTab p={p} canEdit={canEdit} />}
      {tab === 'sync' && <SyncTab p={p} canEdit={canEdit} />}
    </>
  );
}
