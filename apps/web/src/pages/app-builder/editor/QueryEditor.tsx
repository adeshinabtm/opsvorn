// The bottom panel's query editor: provider and inputs, trigger, transform, safety and callbacks,
// with the last run's result beside it (or in a Result tab when the panel is narrow).
import { APP_LIMITS, PROVIDER_CATEGORIES, queryKind, type AppQuery, type ProviderInfo, type QueryTrigger } from '@shared/appbuilder';
import { renameEntity, renameError } from '@shared/appbuilder-edit';
import type { Scope } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { Copy, Play, Trash2 } from 'lucide-react';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Tabs } from '../../../components/data';
import { Field, Input, NumberInput, SegmentedControl, Select, Textarea } from '../../../components/form';
import { Badge, Button, IconButton, Spinner } from '../../../components/ui';
import { confirmDialog } from '../../../lib/confirm';
import { categoryLabel } from '../../../lib/format';
import { useConnections } from '../api';
import type { AppRuntime } from '../runtime/store';
import { ActionList, namesOf } from './EventsEditor';
import { RenameInput } from './Inspector';
import { defaultInputs, duplicateQuery, patchQuery, removeQuery } from './ops';
import { ProviderFields, QueryResult } from './QueryParts';
import { QuerySafety } from './QuerySafety';
import type { EditorState } from './useEditor';

type Tab = 'setup' | 'transform' | 'safety' | 'callbacks' | 'result';
const TRIGGERS: Array<{ value: QueryTrigger; label: string }> = [
  { value: 'load', label: 'On load' },
  { value: 'change', label: 'On change' },
  { value: 'interval', label: 'Interval' },
  { value: 'manual', label: 'Manual' },
];

export function ProviderSelect({ value, providers, onChange }: { value: string; providers: ProviderInfo[]; onChange: (p: ProviderInfo) => void }) {
  return (
    <Select inputSize="sm" value={value} onChange={(e) => { const p = providers.find((x) => x.id === e.target.value); if (p) onChange(p); }}>
      {!providers.some((p) => p.id === value) && <option value={value}>{value} (unknown)</option>}
      {PROVIDER_CATEGORIES.map((cat) => {
        const list = providers.filter((p) => p.category === cat);
        return list.length ? (
          <optgroup key={cat} label={categoryLabel(cat)}>
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ) : null;
      })}
    </Select>
  );
}

export function QueryEditor({
  q,
  ed,
  rt,
  providers,
  scope,
  onSelect,
  wide,
}: {
  q: AppQuery;
  ed: EditorState;
  rt: AppRuntime;
  providers: ProviderInfo[];
  scope: Scope;
  onSelect: (id: string | null) => void;
  /** Room for the result beside the editor; otherwise it gets a tab. */
  wide: boolean;
}) {
  useSyncExternalStore(rt.subscribe, rt.getVersion);
  const [tab, setTab] = useState<Tab>('setup');
  const view: Tab = wide && tab === 'result' ? 'setup' : tab;
  const pmap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const p = pmap.get(q.provider);
  const kind = queryKind(q, pmap);
  const conns = useConnections(Boolean(p?.connectionKinds?.length));
  const patch = (x: Partial<AppQuery>, key?: string) => ed.apply((d) => patchQuery(d, q.id, x), key);
  const setInput = (k: string, v: unknown) =>
    ed.apply((d) => {
      const cur = d.queries.find((x) => x.id === q.id);
      if (!cur) return d;
      const inputs = { ...cur.inputs };
      if (v === undefined) delete inputs[k];
      else inputs[k] = v;
      return patchQuery(d, q.id, { inputs });
    }, `input:${q.id}:${k}`);
  const st = rt.queries[q.id];
  const usable = (conns.data ?? []).filter((c) => p?.connectionKinds?.includes(c.kind));
  const tabs: Array<{ value: Tab; label: ReactNode; count?: number | null }> = [
    { value: 'setup', label: 'Setup' },
    { value: 'transform', label: 'Transform' },
    { value: 'safety', label: 'Safety' },
    { value: 'callbacks', label: 'Callbacks', count: (q.onSuccess?.length ?? 0) + (q.onFailure?.length ?? 0) || null },
  ];
  if (!wide)
    tabs.push({
      value: 'result',
      label: (
        <>
          Result
          {st?.loading ? (
            <Spinner className="size-3" />
          ) : st && st.status !== 'idle' ? (
            <span className={clsx('size-1.5 rounded-full', st.status === 'ok' ? 'bg-emerald-400' : st.status === 'pending_approval' ? 'bg-amber-400' : 'bg-rose-400')} />
          ) : null}
        </>
      ),
    });
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="@container flex min-w-0 flex-1 flex-col border-r border-zinc-800">
        {/* One row when there is room; otherwise the tabs wrap onto their own row. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-800 px-3 pt-1.5 @2xl:flex-nowrap @2xl:pb-1.5">
          <div className="w-36 @md:w-44">
            <RenameInput
              value={q.id}
              error={(to) => renameError(ed.def, 'query', q.id, to)}
              onRename={(to) => {
                ed.apply((d) => renameEntity(d, 'query', q.id, to));
                onSelect(to);
                return true;
              }}
            />
          </div>
          <Badge tone={kind === 'action' ? 'amber' : 'neutral'}>{kind === 'action' ? 'Action' : 'Read'}</Badge>
          <Tabs className={clsx('order-last w-full border-b-0 @2xl:order-none @2xl:ml-2 @2xl:w-auto', !wide && '[&>button]:px-2!')} value={view} onChange={setTab} tabs={tabs} />
          <div className="ml-auto flex items-center gap-1">
            <IconButton size="sm" label="Duplicate query" onClick={() => { const r = duplicateQuery(ed.def, q.id); if (r) { ed.apply(() => r.def); onSelect(r.id); } }}>
              <Copy />
            </IconButton>
            <IconButton
              size="sm"
              label="Delete query"
              onClick={async () => {
                if (!(await confirmDialog({ title: `Delete ${q.id}?`, message: 'Components and events that use it will show errors until you change them.', confirmLabel: 'Delete', danger: true }))) return;
                ed.apply((d) => removeQuery(d, q.id));
                onSelect(null);
              }}
            >
              <Trash2 />
            </IconButton>
            <Button
              size="xs"
              variant={kind === 'action' ? 'secondary' : 'primary'}
              icon={<Play />}
              loading={st?.loading}
              onClick={() => {
                void rt.runQuery(q.id, { manual: true });
                if (!wide) setTab('result');
              }}
            >
              Run
            </Button>
          </div>
        </div>
        {view === 'result' ? (
          <QueryResult state={st} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {view === 'setup' && (
              <div className="grid gap-3 @xl:grid-cols-2">
                <div className="flex flex-col gap-3">
                  <Field label="Resource" hint={p?.description}>
                    <ProviderSelect
                      value={q.provider}
                      providers={providers}
                      onChange={(np) => patch({ provider: np.id, inputs: defaultInputs(np), connectionId: undefined, trigger: np.kind === 'action' ? 'manual' : q.trigger })}
                    />
                  </Field>
                  {p?.connectionKinds?.length ? (
                    <Field label="Connection" hint="Stored credentials from Workflows → Connections. Without one, only public endpoints work.">
                      <Select inputSize="sm" value={q.connectionId ?? ''} onChange={(e) => patch({ connectionId: e.target.value || undefined })} placeholder="None">
                        {usable.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.kind})
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ) : null}
                  <Field label="Run" hint={kind === 'action' ? 'Actions change things, so they only run from events or the Run button.' : undefined}>
                    <SegmentedControl size="sm" value={q.trigger} onChange={(trigger) => patch({ trigger, intervalSeconds: trigger === 'interval' ? (q.intervalSeconds ?? 30) : undefined })} options={kind === 'action' ? TRIGGERS.filter((t) => t.value === 'manual') : TRIGGERS} />
                  </Field>
                  {q.trigger === 'interval' && (
                    <Field label="Every (seconds)">
                      <NumberInput inputSize="sm" value={q.intervalSeconds ?? 30} min={APP_LIMITS.minIntervalSeconds} max={APP_LIMITS.maxIntervalSeconds} onChange={(v) => patch({ intervalSeconds: v ?? undefined }, `interval:${q.id}`)} />
                    </Field>
                  )}
                  <Field label="Description">
                    <Input inputSize="sm" value={q.description ?? ''} placeholder="What this query is for" onChange={(e) => patch({ description: e.target.value || undefined }, `desc:${q.id}`)} />
                  </Field>
                </div>
                <div>{p ? <ProviderFields key={`${q.id}:${q.provider}`} fields={p.fields} inputs={q.inputs} onChange={setInput} scope={scope} /> : <p className="text-xs text-rose-300">Unknown provider; pick another resource.</p>}</div>
              </div>
            )}
            {view === 'transform' && (
              <Field label="JavaScript transform" hint="Runs on the server in an isolated sandbox (no network, files or timers). It gets data, inputs, currentUser, app and context, and returns the new data. console.log output shows with the result.">
                <Textarea mono rows={12} spellCheck={false} value={q.transform ?? ''} placeholder={'// return a new value from data\nreturn data.filter((row) => row.status === "firing");'} onChange={(e) => patch({ transform: e.target.value || undefined }, `transform:${q.id}`)} />
              </Field>
            )}
            {view === 'safety' && <QuerySafety q={q} kind={kind} patch={patch} scope={scope} />}
            {view === 'callbacks' && (
              <div className="grid gap-4 @xl:grid-cols-2">
                <Field label="On success">
                  <ActionList actions={q.onSuccess ?? []} onChange={(l) => patch({ onSuccess: l.length ? l : undefined }, `ok:${q.id}`)} n={namesOf(ed.def)} depth={1} />
                </Field>
                <Field label="On failure">
                  <ActionList actions={q.onFailure ?? []} onChange={(l) => patch({ onFailure: l.length ? l : undefined }, `fail:${q.id}`)} n={namesOf(ed.def)} depth={1} />
                </Field>
              </div>
            )}
          </div>
        )}
      </div>
      {wide && (
        <div className="flex w-[38%] min-w-[260px] flex-col">
          <QueryResult state={st} />
        </div>
      )}
    </div>
  );
}
