// The dialogs of groups: naming one, adding a powerpack with its variables, and saving a group as a
// powerpack.
import { clsx } from 'clsx';
import { ChevronLeft, ExternalLink, LayoutPanelTop, LayoutTemplate, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  DASHBOARD_LIMITS,
  linkedGroup,
  storedWidgets,
  suggestPowerpackValues,
  variableUsage,
  WIDGET_META,
  type Powerpack,
  type PowerpackSummary,
  type TemplateVariable,
  type VariableValues,
  type WidgetOf,
} from '@shared/dashboards';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Field, Input, SearchInput, Select, TagInput, Textarea, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { powerpacksApi, usePowerpack, usePowerpacks } from './api';
import { SOURCE_LABEL, type Range } from './lib';
import { VariablePicker } from './variables';
import { NOTE_SWATCH, Swatches } from './WidgetEditor';
import { WIDGET_ICONS } from './widgets';

type GroupWidget = WidgetOf<'group'>;

const COLORS = (Object.keys(NOTE_SWATCH) as Array<keyof typeof NOTE_SWATCH>).map((value) => ({ value, ...NOTE_SWATCH[value] }));

/** Variables of a powerpack that a dashboard gets together with it: those chosen by the same name that it doesn't have yet. */
const variablesToAdd = (pack: TemplateVariable[], dashboard: TemplateVariable[], values: VariableValues) =>
  pack.filter((v) => values[v.name] === `$${v.name}` && !dashboard.some((d) => d.name === v.name));

/** What each variable of a powerpack stands for on this dashboard. */
function PowerpackValues({
  variables,
  dashboard,
  values,
  onChange,
  range,
}: {
  variables: TemplateVariable[];
  dashboard: TemplateVariable[];
  values: VariableValues;
  onChange: (values: VariableValues) => void;
  range: Range;
}) {
  return (
    <div className="flex flex-col gap-3">
      {variables.map((v) => {
        const value = values[v.name] ?? v.default;
        const follows = value.startsWith('$');
        const set = (next: string) => onChange({ ...values, [v.name]: next });
        const full = dashboard.length + variablesToAdd(variables, dashboard, values).length >= DASHBOARD_LIMITS.variables;
        const options = [
          ...dashboard.map((d) => ({ value: `$${d.name}`, label: `Follows $${d.name} of this dashboard` })),
          ...(dashboard.some((d) => d.name === v.name) || (full && value !== `$${v.name}`) ? [] : [{ value: `$${v.name}`, label: `Add $${v.name} to this dashboard and follow it` }]),
          { value: 'fixed', label: 'Always the same value' },
        ];
        return (
          <Field key={v.name} label={<span className="font-mono text-accent-300">${v.name}</span>} hint={`${SOURCE_LABEL[v.source]} tag ${v.tag}`}>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                className="min-w-0 flex-1 basis-64"
                aria-label={`What $${v.name} stands for`}
                value={follows ? value : 'fixed'}
                options={follows && !options.some((o) => o.value === value) ? [{ value, label: `Follows ${value}, which this dashboard doesn't have` }, ...options] : options}
                onChange={(e) => set(e.target.value === 'fixed' ? v.default : e.target.value)}
              />
              {!follows && <VariablePicker variable={v} value={value} range={range} onSelect={set} />}
            </div>
          </Field>
        );
      })}
    </div>
  );
}

function ColorField({ value, onChange }: { value: GroupWidget['options']['color']; onChange: (color: GroupWidget['options']['color']) => void }) {
  return (
    <Field label="Background">
      <Swatches label="Background" value={value} onChange={onChange} colors={COLORS} />
    </Field>
  );
}

export function GroupDialog({
  group,
  isNew,
  variables,
  range,
  onClose,
  onSave,
}: {
  group: GroupWidget;
  isNew: boolean;
  variables: TemplateVariable[];
  range: Range;
  onClose: () => void;
  onSave: (group: GroupWidget, added: TemplateVariable[]) => void;
}) {
  const { packId, packName } = group.options;
  const pack = usePowerpack(packName ? packId : undefined);
  const [title, setTitle] = useState(group.title);
  const [color, setColor] = useState(group.options.color);
  const [values, setValues] = useState<VariableValues>(group.options.values ?? {});
  const changed = JSON.stringify(values) !== JSON.stringify(group.options.values ?? {});
  const save = () => {
    const own = { ...group, title: title.trim(), options: { ...group.options, color } };
    if (pack.data && changed) onSave(linkedGroup({ ...own, color }, pack.data, values), variablesToAdd(pack.data.variables, variables, values));
    else onSave(own, []);
  };
  return (
    <Modal
      open
      onClose={onClose}
      icon={packId ? <LayoutTemplate /> : <LayoutPanelTop />}
      title={isNew ? 'Add a group' : packId ? 'Edit the powerpack on this dashboard' : 'Edit group'}
      description={isNew ? 'Widgets of a group stay together under one heading and move with it.' : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="group-form">
            {isNew ? 'Add group' : 'Save'}
          </Button>
        </>
      }
    >
      <form
        id="group-form"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field label="Title" hint={packId ? 'Leave it empty to show the name of the powerpack.' : undefined}>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={DASHBOARD_LIMITS.widgetTitle} placeholder={packName ?? 'Database'} data-autofocus />
        </Field>
        <ColorField value={color} onChange={setColor} />
        {packName && packId && (
          <>
            {pack.error ? (
              <ErrorState error={pack.error} onRetry={() => void pack.refetch()} />
            ) : !pack.data ? (
              <LoadingState />
            ) : (
              pack.data.variables.length > 0 && (
                <PowerpackValues variables={pack.data.variables} dashboard={variables} values={values} onChange={setValues} range={range} />
              )
            )}
            <p className="text-xs leading-relaxed text-zinc-500">
              The widgets come from the powerpack{' '}
              <Link to={`/powerpacks/${packId}`} className="text-accent-300 hover:underline">
                {packName}
              </Link>
              . Change them there, and every dashboard with it follows.
            </p>
          </>
        )}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- adding a powerpack

export function AddPowerpackDialog({
  id,
  groupId,
  variables,
  range,
  onClose,
  onAdd,
}: {
  /** The powerpack to add, when it was already chosen. */
  id: string | null;
  groupId: () => string;
  variables: TemplateVariable[];
  range: Range;
  onClose: () => void;
  onAdd: (group: GroupWidget, added: TemplateVariable[]) => void;
}) {
  const [picked, setPicked] = useState(id);
  const pack = usePowerpack(picked ?? undefined);
  const [values, setValues] = useState<VariableValues | null>(null);
  const suggested = useMemo(() => (pack.data ? suggestPowerpackValues(pack.data.variables, variables) : {}), [pack.data, variables]);
  const chosen = values ?? suggested;

  const add = (data: Powerpack) => {
    const meta = WIDGET_META.group;
    const group = linkedGroup({ id: groupId(), title: '', layout: { x: 0, y: 0, w: meta.defW, h: meta.defH }, color: 'none' }, data, chosen);
    onAdd(group, variablesToAdd(data.variables, variables, chosen));
  };
  // Nothing to choose: a powerpack without variables is added right away.
  const added = useRef(false);
  const ready = pack.data && pack.data.variables.length === 0 ? pack.data : null;
  useEffect(() => {
    if (!ready || added.current) return;
    added.current = true;
    add(ready);
  }, [ready]);

  if (picked) {
    return (
      <Modal
        open
        onClose={onClose}
        icon={<LayoutTemplate />}
        title={pack.data ? `Add “${pack.data.name}”` : 'Add a powerpack'}
        description="Say what its variables stand for on this dashboard. You can change this later."
        footer={
          <>
            {!id && (
              <Button
                className="mr-auto"
                icon={<ChevronLeft />}
                onClick={() => {
                  setPicked(null);
                  setValues(null);
                }}
              >
                Back
              </Button>
            )}
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" icon={<Plus />} disabled={!pack.data} onClick={() => pack.data && add(pack.data)}>
              Add to dashboard
            </Button>
          </>
        }
      >
        {pack.error ? (
          <ErrorState error={pack.error} onRetry={() => void pack.refetch()} />
        ) : !pack.data || ready ? (
          <LoadingState />
        ) : (
          <PowerpackValues variables={pack.data.variables} dashboard={variables} values={chosen} onChange={setValues} range={range} />
        )}
      </Modal>
    );
  }
  return (
    <Modal open onClose={onClose} size="lg" icon={<LayoutTemplate />} title="Add a powerpack" description="Its widgets stay the same as in the powerpack, on every dashboard that has it.">
      <PowerpackPicker onPick={setPicked} />
    </Modal>
  );
}

function PowerpackPicker({ onPick }: { onPick: (id: string) => void }) {
  const packs = usePowerpacks();
  const [q, setQ] = useState('');
  if (packs.isPending) return <LoadingState />;
  if (packs.error) return <ErrorState error={packs.error} onRetry={() => void packs.refetch()} />;
  if (!packs.data.length)
    return (
      <EmptyState
        compact
        icon={<LayoutTemplate />}
        title="No powerpacks yet"
        description="Put widgets in a group and choose “Save as powerpack” in the menu of the group, or make one from scratch."
        action={
          <ButtonLink to="/powerpacks" icon={<ExternalLink />}>
            Open Powerpacks
          </ButtonLink>
        }
      />
    );
  const text = q.trim().toLowerCase();
  const shown = packs.data.filter((p) => [p.name, p.description, ...p.tags].some((s) => s.toLowerCase().includes(text)));
  return (
    <div className="flex flex-col gap-3">
      <SearchInput value={q} onChange={setQ} placeholder="Search powerpacks" />
      <ul className="flex flex-col gap-2">
        {shown.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              onClick={() => onPick(p.id)}
              className="focus-ring flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-800/40"
            >
              <span className="flex w-full items-center gap-2">
                <span className="min-w-0 truncate text-[13px] font-medium text-zinc-100">{p.name}</span>
                <WidgetTypeIcons types={p.widgetTypes} className="ml-auto" />
              </span>
              {p.description && <span className="line-clamp-2 text-xs leading-relaxed text-zinc-500">{p.description}</span>}
              <PowerpackFacts pack={p} />
            </button>
          </li>
        ))}
        {!shown.length && <li className="py-6 text-center text-xs text-zinc-500">No powerpack matches “{q.trim()}”.</li>}
      </ul>
    </div>
  );
}

const ICONS_SHOWN = 6;

/** What kinds of widgets a powerpack has, at a glance. */
export function WidgetTypeIcons({ types, className }: { types: PowerpackSummary['widgetTypes']; className?: string }) {
  return (
    <span aria-hidden className={clsx('flex shrink-0 items-center gap-1 text-zinc-500', className)}>
      {types.slice(0, ICONS_SHOWN).map((t, i) => {
        const Icon = WIDGET_ICONS[t];
        return <Icon key={i} className="size-3.5" />;
      })}
      {types.length > ICONS_SHOWN && <span className="text-[11px]">+{types.length - ICONS_SHOWN}</span>}
    </span>
  );
}

export function PowerpackFacts({ pack }: { pack: PowerpackSummary }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-500">
      <span>{pluralize(pack.widgetTypes.length, 'widget')}</span>
      <span aria-hidden>·</span>
      <span>{pack.dashboardCount ? `On ${pluralize(pack.dashboardCount, 'dashboard')}` : 'Not on a dashboard yet'}</span>
      {pack.variables.map((v) => (
        <span key={v.name} className="font-mono text-accent-300/90">
          ${v.name}
        </span>
      ))}
      {pack.tags.map((t) => (
        <Badge key={t}>{t}</Badge>
      ))}
    </span>
  );
}

// ---------------------------------------------------------------- saving a group as a powerpack

export function SavePowerpackDialog({
  group,
  variables,
  onClose,
  onSaved,
}: {
  group: GroupWidget;
  variables: TemplateVariable[];
  onClose: () => void;
  onSaved: (group: GroupWidget) => void;
}) {
  const [name, setName] = useState(group.title);
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const typingTag = useTagDraft();
  const packs = usePowerpacks();
  const used = useMemo(() => {
    const usage = variableUsage(group.options.widgets);
    return variables.filter((v) => usage.has(v.name));
  }, [group, variables]);
  const taken = packs.data?.some((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  const save = useAction(
    () => powerpacksApi.create({ name: name.trim(), description: description.trim(), tags, variables: used, widgets: storedWidgets(group.options.widgets) }),
    {
      silent: true,
      onSuccess: (pack) =>
        onSaved(linkedGroup({ id: group.id, title: group.title === pack.name ? '' : group.title, layout: group.layout, color: group.options.color }, pack, Object.fromEntries(used.map((v) => [v.name, `$${v.name}`])))),
    },
  );
  return (
    <Modal
      open
      onClose={onClose}
      icon={<LayoutTemplate />}
      title="Save as powerpack"
      description="Everyone can add these widgets to their dashboards. Changes to the powerpack reach all of them."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="powerpack-form" loading={save.isPending} disabled={!name.trim() || typingTag}>
            Save powerpack
          </Button>
        </>
      }
    >
      <form
        id="powerpack-form"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !save.isPending) save.mutate();
        }}
      >
        <Field label="Name" required hint={taken ? 'There is already a powerpack with this name.' : undefined} error={save.error ? errorMessage(save.error) : undefined}>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={DASHBOARD_LIMITS.title} placeholder="Database health" data-autofocus />
        </Field>
        <Field label="Description">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} maxLength={DASHBOARD_LIMITS.description} placeholder="What it shows and when to use it" />
        </Field>
        <Field label="Tags">
          <TagInput value={tags} onChange={setTags} max={DASHBOARD_LIMITS.tags} />
        </Field>
        {used.length > 0 && (
          <p className="text-xs leading-relaxed text-zinc-500">
            Its variables:{' '}
            {used.map((v, i) => (
              <span key={v.name}>
                {i > 0 && ', '}
                <span className="font-mono text-accent-300">${v.name}</span>
              </span>
            ))}
            . Each dashboard chooses what they stand for.
          </p>
        )}
      </form>
    </Modal>
  );
}
