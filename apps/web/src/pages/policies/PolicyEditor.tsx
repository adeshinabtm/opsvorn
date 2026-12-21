import { ArrowDown, ArrowUp, Clock, GitBranch, Plus, Repeat, Save, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError, type PolicyInput } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDuration } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, usePolicy, useSchedules, useUsers } from '../../lib/hooks';
import type { EscalationPolicy, EscalationTargetType } from '../../lib/types';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Field, Input, MultiSelect, NumberInput, Textarea } from '../../components/form';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { TARGET_META, TargetChip } from './parts';

interface StepState {
  key: string;
  delayMinutes: number | null;
  targets: Array<{ type: EscalationTargetType; id: string }>;
}

let keySeq = 0;
const newKey = () => `s${++keySeq}`;

function fromPolicy(p: EscalationPolicy | undefined): { name: string; description: string; repeat: number; steps: StepState[] } {
  if (!p) return { name: '', description: '', repeat: 0, steps: [{ key: newKey(), delayMinutes: 15, targets: [] }] };
  return {
    name: p.name,
    description: p.description,
    repeat: p.repeat,
    steps: p.steps.map((s) => ({ key: newKey(), delayMinutes: s.delayMinutes, targets: s.targets.map((t) => ({ type: t.type, id: t.id })) })),
  };
}

function Editor({ policy }: { policy?: EscalationPolicy }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const users = useUsers();
  const schedules = useSchedules();
  const channels = useChannels();
  const [initial] = useState(() => fromPolicy(policy));
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [repeat, setRepeat] = useState<number | null>(initial.repeat);
  const [steps, setSteps] = useState<StepState[]>(initial.steps);
  const [dirty, setDirty] = useState(false);

  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const u of users.data ?? []) m.set(`user:${u.id}`, u.name);
    for (const s of schedules.data ?? []) m.set(`schedule:${s.id}`, s.name);
    for (const c of channels.data ?? []) m.set(`channel:${c.id}`, c.name);
    for (const st of policy?.steps ?? []) for (const t of st.targets) if (t.name && !m.has(`${t.type}:${t.id}`)) m.set(`${t.type}:${t.id}`, t.name);
    return m;
  }, [users.data, schedules.data, channels.data, policy]);

  const options = useMemo(
    () => [
      ...(schedules.data ?? []).map((s) => ({
        value: `schedule:${s.id}`,
        label: s.name,
        group: 'Schedules',
        hint: s.onCall.length ? `on call: ${s.onCall.map((u) => u.name).join(', ')}` : 'nobody on call',
      })),
      ...(users.data ?? []).map((u) => ({ value: `user:${u.id}`, label: u.name, group: 'People', hint: u.email })),
      ...(channels.data ?? []).map((c) => ({ value: `channel:${c.id}`, label: c.name, group: 'Channels', hint: c.type })),
    ],
    [users.data, schedules.data, channels.data],
  );

  const update = (fn: (s: StepState[]) => StepState[]) => {
    setSteps(fn);
    setDirty(true);
  };
  const setStep = (i: number, patch: Partial<StepState>) => update((all) => all.map((s, k) => (k === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: -1 | 1) =>
    update((all) => {
      const next = [...all];
      const j = i + d;
      if (j < 0 || j >= next.length) return all;
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  const invalidDelay = steps.some((s) => !s.delayMinutes || s.delayMinutes < 1 || s.delayMinutes > 1440);
  const valid = name.trim() && !invalidDelay && repeat !== null && repeat >= 0 && repeat <= 20;
  const body = (): PolicyInput => ({
    name: name.trim(),
    description,
    repeat: repeat ?? 0,
    steps: steps.map((s) => ({ delayMinutes: s.delayMinutes ?? 15, targets: s.targets })),
  });

  const save = useAction((): Promise<EscalationPolicy> => (policy ? api.updatePolicy(policy.id, body()) : api.createPolicy(body())), {
    invalidate: ['policies', 'policy', 'services', 'service'],
    success: policy ? 'Policy saved' : 'Policy created',
    onSuccess: (p) => {
      setDirty(false);
      if (!policy) navigate(`/escalation-policies/${p.id}`, { replace: true });
    },
  });
  const remove = useAction(() => api.deletePolicy(policy!.id), {
    invalidate: ['policies', 'services', 'service'],
    success: 'Policy deleted',
    onSuccess: () => navigate('/escalation-policies'),
  });

  const passMinutes = steps.reduce((sum, s) => sum + (s.delayMinutes ?? 0), 0);
  const readOnly = !isAdmin;

  return (
    <>
      <PageHeader
        back={{ to: '/escalation-policies', label: 'Escalation policies' }}
        title={policy ? policy.name : 'New escalation policy'}
        description={policy ? policy.description || undefined : 'Define who gets notified, in what order, and when to escalate.'}
        icon={<GitBranch />}
        actions={
          isAdmin && (
            <>
              {policy && (
                <Button
                  variant="ghost"
                  icon={<Trash2 />}
                  loading={remove.isPending}
                  onClick={async () => {
                    if (
                      await confirmDialog({
                        title: `Delete ${policy.name}?`,
                        message: policy.services.length
                          ? `${policy.services.length} service(s) use this policy and will stop paging anyone until you assign another one.`
                          : 'This cannot be undone.',
                        confirmLabel: 'Delete policy',
                        danger: true,
                      })
                    )
                      remove.mutate();
                  }}
                >
                  Delete
                </Button>
              )}
              <Button variant="primary" icon={<Save />} disabled={!valid || (policy && !dirty)} loading={save.isPending} onClick={() => save.mutate()}>
                {policy ? 'Save changes' : 'Create policy'}
              </Button>
            </>
          )
        }
      />
      {policy && <ManagedByCode kind="EscalationPolicy" id={policy.id} className="mb-5" />}

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Details">
            <div className="flex flex-col gap-4">
              <Field label="Name" required htmlFor="policy-name">
                <Input
                  id="policy-name"
                  value={name}
                  disabled={readOnly}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                  placeholder="Platform — business critical"
                  maxLength={200}
                />
              </Field>
              <Field label="Description" htmlFor="policy-desc">
                <Textarea
                  id="policy-desc"
                  rows={2}
                  value={description}
                  disabled={readOnly}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    setDirty(true);
                  }}
                  maxLength={2000}
                />
              </Field>
            </div>
          </SectionCard>

          <div className="flex flex-col">
            <div className="mb-2 flex items-center gap-2 px-1">
              <span className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">When an alert triggers</span>
            </div>
            {steps.map((s, i) => (
              <div key={s.key} className="flex flex-col">
                <Card className="p-4">
                  <div className="flex items-start gap-3">
                    <span className="tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-accent-500/15 text-xs font-semibold text-accent-200 ring-1 ring-accent-500/30">
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="mb-2 text-[13px] font-medium text-zinc-200">{i === 0 ? 'Immediately notify' : 'Then notify'}</div>
                      {readOnly ? (
                        <div className="flex flex-wrap gap-1.5">
                          {s.targets.length ? (
                            s.targets.map((t) => <TargetChip key={`${t.type}:${t.id}`} type={t.type} name={names.get(`${t.type}:${t.id}`) ?? null} />)
                          ) : (
                            <span className="text-xs text-amber-300/80">No targets</span>
                          )}
                        </div>
                      ) : (
                        <>
                          {s.targets.length > 0 && (
                            <div className="mb-2 flex flex-wrap gap-1.5">
                              {s.targets.map((t) => (
                                <TargetChip
                                  key={`${t.type}:${t.id}`}
                                  type={t.type}
                                  name={names.get(`${t.type}:${t.id}`) ?? null}
                                  onRemove={() => setStep(i, { targets: s.targets.filter((x) => !(x.type === t.type && x.id === t.id)) })}
                                />
                              ))}
                            </div>
                          )}
                          <MultiSelect
                            value={s.targets.map((t) => `${t.type}:${t.id}`)}
                            onChange={(v) =>
                              setStep(i, {
                                targets: v.slice(0, 20).map((x) => {
                                  const [type, ...rest] = x.split(':');
                                  return { type: type as EscalationTargetType, id: rest.join(':') };
                                }),
                              })
                            }
                            options={options}
                            hideValues
                            placeholder="Add schedules, people or channels…"
                            emptyText="Create a schedule, user or channel first"
                          />
                          {!s.targets.length && <p className="mt-1.5 text-[11px] text-amber-300/80">This step has no targets and will notify nobody.</p>}
                        </>
                      )}
                    </div>
                    {!readOnly && (
                      <div className="flex shrink-0 items-center">
                        <IconButton label="Move up" size="sm" disabled={i === 0} onClick={() => move(i, -1)}>
                          <ArrowUp />
                        </IconButton>
                        <IconButton label="Move down" size="sm" disabled={i === steps.length - 1} onClick={() => move(i, 1)}>
                          <ArrowDown />
                        </IconButton>
                        <IconButton label="Remove step" size="sm" disabled={steps.length === 1 && !policy} onClick={() => update((all) => all.filter((_, k) => k !== i))}>
                          <Trash2 />
                        </IconButton>
                      </div>
                    )}
                  </div>
                </Card>
                <div className="relative flex items-center gap-2 py-2.5 pl-[27px]">
                  <span className="absolute inset-y-0 left-[27px] w-px bg-zinc-800" />
                  <div className="relative ml-4 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                    <Clock className="size-3.5 text-zinc-500" />
                    <span>If not acknowledged within</span>
                    {readOnly ? (
                      <span className="font-medium text-zinc-200">{s.delayMinutes} min</span>
                    ) : (
                      <NumberInput value={s.delayMinutes} onChange={(v) => setStep(i, { delayMinutes: v })} min={1} max={1440} suffix="min" className="w-28" inputSize="sm" />
                    )}
                    <span>
                      {i < steps.length - 1 ? (
                        <>
                          escalate to <b className="font-medium text-zinc-200">step {i + 2}</b>
                        </>
                      ) : (repeat ?? 0) > 0 ? (
                        <>
                          start over from <b className="font-medium text-zinc-200">step 1</b>
                        </>
                      ) : (
                        'stop escalating (the alert stays open)'
                      )}
                    </span>
                  </div>
                </div>
              </div>
            ))}
            {!readOnly && (
              <div className="pl-[15px]">
                <Button
                  size="sm"
                  icon={<Plus />}
                  disabled={steps.length >= 20}
                  onClick={() => update((all) => [...all, { key: newKey(), delayMinutes: all[all.length - 1]?.delayMinutes ?? 15, targets: [] }])}
                >
                  Add escalation step
                </Button>
              </div>
            )}
            {!steps.length && (
              <Card className="mt-2">
                <EmptyState compact icon={<GitBranch />} title="No steps" description="Add a step to start paging people." />
              </Card>
            )}
          </div>

          <SectionCard title="Repeat" icon={<Repeat />}>
            <div className="flex flex-wrap items-center gap-3 text-[13px] text-zinc-300">
              <span>After the last step, repeat the whole policy</span>
              <NumberInput
                value={repeat}
                onChange={(v) => {
                  setRepeat(v);
                  setDirty(true);
                }}
                min={0}
                max={20}
                suffix="times"
                className="w-32"
                disabled={readOnly}
              />
            </div>
            <p className="mt-2 text-xs text-zinc-500">0 means each step is notified once. Escalation always stops as soon as someone acknowledges.</p>
          </SectionCard>
        </div>

        <div className="flex flex-col gap-5 xl:sticky xl:top-4">
          <SectionCard title="Summary">
            <ul className="flex flex-col gap-2 text-xs text-zinc-400">
              <li>
                <b className="font-medium text-zinc-200">{steps.length}</b> step{steps.length === 1 ? '' : 's'}, one pass takes{' '}
                <b className="font-medium text-zinc-200">{formatDuration(passMinutes * 60)}</b>
              </li>
              <li>
                Up to <b className="font-medium text-zinc-200">{(repeat ?? 0) + 1}</b> pass{(repeat ?? 0) + 1 === 1 ? '' : 'es'} —{' '}
                <b className="font-medium text-zinc-200">{formatDuration(passMinutes * 60 * ((repeat ?? 0) + 1))}</b> until exhausted
              </li>
              <li className="flex flex-wrap gap-1.5 pt-1">
                {(['schedule', 'user', 'channel'] as const).map((t) => {
                  const n = steps.reduce((c, s) => c + s.targets.filter((x) => x.type === t).length, 0);
                  return n ? (
                    <Badge key={t} tone="neutral">
                      {n} {TARGET_META[t].label.toLowerCase()}
                      {n === 1 ? '' : 's'}
                    </Badge>
                  ) : null;
                })}
              </li>
            </ul>
          </SectionCard>
          {policy && (
            <SectionCard title="Used by" description="Services routing alerts through this policy." bodyClassName={policy.services.length ? '' : undefined}>
              {policy.services.length ? (
                <ul className="divide-y divide-zinc-800/70">
                  {policy.services.map((s) => (
                    <li key={s.id}>
                      <Link to={`/services/${s.id}`} className="block px-4 py-2 text-[13px] text-zinc-200 hover:bg-zinc-800/30">
                        {s.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-zinc-500">
                  No services yet. Assign it from a{' '}
                  <Link to="/services" className="text-accent-300 hover:text-accent-200">
                    service
                  </Link>
                  .
                </p>
              )}
            </SectionCard>
          )}
        </div>
      </div>
    </>
  );
}

export default function PolicyEditor() {
  const { id } = useParams();
  const q = usePolicy(id);
  useDocumentTitle(id ? (q.data?.name ?? 'Escalation policy') : 'New escalation policy');
  const isAdmin = useCan('admin');
  if (!id) {
    if (!isAdmin)
      return (
        <EmptyState
          title="Admins only"
          description="Ask an admin to create escalation policies."
          action={
            <ButtonLink to="/escalation-policies" variant="primary">
              Back
            </ButtonLink>
          }
        />
      );
    return <Editor />;
  }
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<GitBranch />}
          title="Policy not found"
          action={
            <ButtonLink to="/escalation-policies" variant="primary">
              Back to policies
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <Editor key={q.data.id} policy={q.data} />;
}
