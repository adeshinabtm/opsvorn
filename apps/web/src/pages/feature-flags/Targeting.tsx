import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Circle, CircleCheck, Copy, Ellipsis, FlaskConical, GitBranch, Play, Plus, Rocket, Trash2, TriangleAlert, Undo2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  describeServe,
  diffEnvConfig,
  LIMITS,
  validateEnvConfig,
  type EvalContext,
  type FlagDetail,
  type FlagEnvConfig,
  type FlagEnvironment,
  type FlagPrerequisite,
  type FlagRolloutInfo,
  type FlagRule,
  type FlagVariation,
} from '@shared/flags';
import { RelativeTime, SectionCard } from '../../components/data';
import { Field, MultiSelect, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { flagsApi, FLAGS, useFlag, useFlagList, useFlagRollouts, useSegments, type Explained } from './api';
import { ChangeNoteFields, ConditionsEditor, emptyCondition, ServeEditor, VariationSelect, scheduleIso, type ChangeNote } from './editors';
import { formatValue, newId, outcomeMessage, ReasonBadge, stableJson, ValueChips, VariationChip } from './parts';

/** Configs compared without `enabled`, which the on/off toggle owns. */
const shape = (c: FlagEnvConfig) => stableJson({ ...c, enabled: false });

interface Draft {
  /** Version of the saved config the draft started from. */
  base: number;
  baseCfg: FlagEnvConfig;
  cfg: FlagEnvConfig;
}

export function Targeting({ flag, env, canEdit, onShowRollouts }: { flag: FlagDetail; env: FlagEnvironment; canEdit: boolean; onShowRollouts: () => void }) {
  const saved = flag.envs[env.key]!;
  const [draft, setDraft] = useState<Draft>(() => ({ base: saved.version, baseCfg: saved.config, cfg: saved.config }));
  const [reviewing, setReviewing] = useState(false);
  const segments = useSegments();
  const rollouts = useFlagRollouts(flag.key);

  // A newer saved version replaces an untouched draft. Edits survive when only the on/off state
  // moved underneath them; any other change leaves the draft stale until it is discarded.
  useEffect(() => {
    setDraft((d) => {
      if (saved.version === d.base) return d;
      if (shape(d.cfg) === shape(d.baseCfg)) return { base: saved.version, baseCfg: saved.config, cfg: saved.config };
      if (shape(saved.config) === shape(d.baseCfg)) return { ...d, base: saved.version, baseCfg: saved.config };
      return d;
    });
  }, [saved.version, saved.config]);

  const cfg = draft.cfg;
  const dirty = shape(cfg) !== shape(draft.baseCfg);
  const stale = saved.version !== draft.base;
  const editable = canEdit;
  const segmentOptions = useMemo(() => (segments.data ?? []).map((s) => ({ key: s.key, name: s.name })), [segments.data]);
  const segmentKeys = useMemo(() => (segments.data ? new Set(segments.data.map((s) => s.key)) : undefined), [segments.data]);
  const attributes = useMemo(() => cfg.rules.flatMap((r) => r.conditions.map((c) => c.attribute)), [cfg.rules]);
  const active = rollouts.data?.find((r) => r.envKey === env.key && (r.status === 'running' || r.status === 'paused'));
  const error = !dirty
    ? null
    : cfg.prerequisites.some((p) => !p.flagKey)
      ? 'Choose a flag for each prerequisite'
      : validateEnvConfig(cfg, flag.variations, { segmentKeys, selfKey: flag.key });

  const set = (patch: Partial<FlagEnvConfig>) => setDraft((d) => ({ ...d, cfg: { ...d.cfg, ...patch } }));
  const setRules = (fn: (rules: FlagRule[]) => FlagRule[]) => setDraft((d) => ({ ...d, cfg: { ...d.cfg, rules: fn(d.cfg.rules) } }));
  const discard = () => setDraft({ base: saved.version, baseCfg: saved.config, cfg: saved.config });
  const targetsFor = (variation: string) => cfg.targets.find((t) => t.variation === variation)?.values ?? [];
  const setTargets = (variation: string, values: string[]) =>
    set({
      targets: flag.variations
        .map((v) => ({ variation: v.key, values: v.key === variation ? values : targetsFor(v.key) }))
        .filter((t) => t.values.length > 0),
    });

  return (
    <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="min-w-0 space-y-4">
        {!saved.enabled && (
          <div className="flex items-center gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-2.5 text-[13px] text-zinc-400">
            <Circle className="size-3.5 text-zinc-500" />
            <span>
              Off in {env.name}: everyone gets <VariationChip variations={flag.variations} variation={cfg.offVariation} className="mx-0.5 align-middle" />. The
              targeting below applies once it is turned on.
            </span>
          </div>
        )}
        {stale && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-4 py-2.5 text-[13px] text-amber-100">
            <TriangleAlert className="size-4 text-amber-300" />
            <span className="flex-1">
              {saved.updatedBy?.name ?? 'Someone'} changed {env.name} (version {saved.version}) while you were editing. Discard your edits to load the latest
              targeting.
            </span>
            <Button size="sm" variant="secondary" icon={<Undo2 />} onClick={discard}>
              Load latest
            </Button>
          </div>
        )}

        <SectionCard
          icon={<GitBranch />}
          title="Prerequisites"
          description="Flags that must be on and serving one of the chosen variations. Otherwise this flag serves its off variation."
          actions={
            editable && (
              <Button size="xs" variant="ghost" icon={<Plus />} disabled={cfg.prerequisites.length >= LIMITS.prerequisites} onClick={() => set({ prerequisites: [...cfg.prerequisites, { flagKey: '', variations: [] }] })}>
                Add
              </Button>
            )
          }
        >
          {cfg.prerequisites.length === 0 ? (
            <p className="text-xs text-zinc-500">None. This flag evaluates on its own.</p>
          ) : (
            <div className="space-y-2">
              {cfg.prerequisites.map((p, i) => (
                <PrerequisiteRow
                  key={i}
                  selfKey={flag.key}
                  prereq={p}
                  taken={cfg.prerequisites.map((x) => x.flagKey)}
                  disabled={!editable}
                  onChange={(next) => set({ prerequisites: cfg.prerequisites.map((x, j) => (j === i ? next : x)) })}
                  onRemove={() => set({ prerequisites: cfg.prerequisites.filter((_, j) => j !== i) })}
                />
              ))}
            </div>
          )}
        </SectionCard>

        <SectionCard title="Individual targets" description="Targeting keys that always get a variation, before any rule runs.">
          <div className="space-y-2.5">
            {flag.variations.map((v) => (
              <div key={v.key} className="flex flex-wrap items-start gap-3">
                <div className="w-40 shrink-0 pt-1.5">
                  <VariationChip variations={flag.variations} variation={v.key} />
                </div>
                <div className="min-w-60 flex-1">
                  {editable ? (
                    <TagInput value={targetsFor(v.key)} onChange={(values) => setTargets(v.key, values)} placeholder="Targeting keys… (Enter to add)" max={LIMITS.targetValues} />
                  ) : (
                    <ValueChips values={targetsFor(v.key)} className="pt-1.5" />
                  )}
                </div>
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard
          title={`Rules${cfg.rules.length ? ` (${cfg.rules.length})` : ''}`}
          description="Checked in order; the first rule whose conditions all match decides what is served."
          actions={
            editable && (
              <Button
                size="xs"
                variant="ghost"
                icon={<Plus />}
                disabled={cfg.rules.length >= LIMITS.rules}
                onClick={() => setRules((rules) => [...rules, { id: newId(), conditions: [emptyCondition()], serve: { variation: flag.defaultOnVariation } }])}
              >
                Add rule
              </Button>
            )
          }
        >
          {cfg.rules.length === 0 ? (
            <p className="text-xs text-zinc-500">No rules: everyone not individually targeted gets the default rule.</p>
          ) : (
            <div className="space-y-3">
              {cfg.rules.map((rule, i) => (
                <RuleCard
                  key={rule.id}
                  index={i}
                  count={cfg.rules.length}
                  rule={rule}
                  variations={flag.variations}
                  segments={segmentOptions}
                  attributes={attributes}
                  disabled={!editable}
                  rollout={active?.ruleId === rule.id ? active : undefined}
                  onShowRollouts={onShowRollouts}
                  onChange={(next) => setRules((rules) => rules.map((r) => (r.id === rule.id ? next : r)))}
                  onMove={(delta) =>
                    setRules((rules) => {
                      const next = [...rules];
                      const [moved] = next.splice(i, 1);
                      next.splice(i + delta, 0, moved!);
                      return next;
                    })
                  }
                  onDuplicate={() => setRules((rules) => [...rules.slice(0, i + 1), { ...structuredClone(rule), id: newId(), name: rule.name ? `${rule.name} (copy)` : undefined }, ...rules.slice(i + 1)])}
                  onRemove={() => setRules((rules) => rules.filter((r) => r.id !== rule.id))}
                />
              ))}
            </div>
          )}
        </SectionCard>

        <SectionCard title="Default rule" description="Served when no individual target or rule matches.">
          <ServeEditor serve={cfg.fallthrough} variations={flag.variations} onChange={(fallthrough) => set({ fallthrough })} disabled={!editable} />
          {active && active.ruleId === null && <RolloutNote rollout={active} onShowRollouts={onShowRollouts} />}
        </SectionCard>

        <SectionCard title="Off variation" description={`Served to everyone while the flag is off in ${env.name}, and when a prerequisite is not met.`}>
          <VariationSelect variations={flag.variations} value={cfg.offVariation} onChange={(offVariation) => set({ offVariation })} disabled={!editable} className="w-64" />
        </SectionCard>

        {editable && dirty && (
          <div data-bottom-bar className="sticky bottom-4 z-10 flex flex-wrap items-center gap-3 rounded-xl border border-zinc-700 bg-zinc-900/95 px-4 py-3 shadow-2xl shadow-black/50 backdrop-blur">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-100">Unsaved targeting for {env.name}</div>
              <div className={clsx('truncate text-xs', error ? 'text-rose-400' : 'text-zinc-500')}>{error ?? diffEnvConfig(draft.baseCfg, { ...cfg, enabled: draft.baseCfg.enabled }).join(' · ')}</div>
            </div>
            <Button variant="ghost" onClick={discard}>
              Discard
            </Button>
            <Button disabled={!!error || stale} onClick={() => setReviewing(true)}>
              {env.requireApproval ? 'Review & request approval' : 'Review & save'}
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-4 xl:sticky xl:top-4">
        <Simulator flag={flag} env={env} draft={dirty && !error ? cfg : null} enabled={saved.enabled} />
        <Card className="p-4 text-xs text-zinc-500">
          <div className="mb-2 text-[13px] font-semibold text-zinc-100">About this environment</div>
          <dl className="space-y-1.5">
            <div className="flex justify-between gap-3">
              <dt>Version</dt>
              <dd className="tabular text-zinc-300">{saved.version}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>Last change</dt>
              <dd className="text-right text-zinc-300">
                <RelativeTime value={saved.updatedAt} />
                {saved.updatedBy && <> by {saved.updatedBy.name}</>}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>Last evaluated</dt>
              <dd className="text-zinc-300">
                <RelativeTime value={saved.lastEvaluatedAt} fallback="Never" />
              </dd>
            </div>
            {env.requireApproval && (
              <div className="flex justify-between gap-3">
                <dt>Approvals</dt>
                <dd className="text-amber-300">Required (except turning off)</dd>
              </div>
            )}
          </dl>
          {flag.dependents.length > 0 && (
            <div className="mt-3 border-t border-zinc-800 pt-3">
              <div className="mb-1.5">Prerequisite of</div>
              <div className="flex flex-wrap gap-1.5">
                {flag.dependents.map((d) => (
                  <Link key={d} to={`/feature-flags/${encodeURIComponent(d)}`} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 hover:text-zinc-50">
                    {d}
                  </Link>
                ))}
              </div>
            </div>
          )}
          {flag.experiments.some((x) => x.envKey === env.key && x.status === 'running') && (
            <div className="mt-3 flex items-start gap-2 border-t border-zinc-800 pt-3 text-violet-200">
              <FlaskConical className="mt-px size-3.5 shrink-0" />
              <span>An experiment is running here. Changing who gets which variation skews its results.</span>
            </div>
          )}
        </Card>
      </div>

      {reviewing && (
        <ReviewModal
          flag={flag}
          env={env}
          before={draft.baseCfg}
          after={{ ...cfg, enabled: saved.enabled }}
          baseVersion={draft.base}
          onClose={() => setReviewing(false)}
          onSaved={(next) => {
            setReviewing(false);
            if (next) setDraft({ base: next.version, baseCfg: next.config, cfg: next.config });
          }}
        />
      )}
    </div>
  );
}

function PrerequisiteRow({
  selfKey,
  prereq,
  taken,
  disabled,
  onChange,
  onRemove,
}: {
  selfKey: string;
  prereq: FlagPrerequisite;
  taken: string[];
  disabled: boolean;
  onChange: (next: FlagPrerequisite) => void;
  onRemove: () => void;
}) {
  const list = useFlagList(false);
  const target = useFlag(prereq.flagKey);
  const options = (list.data?.flags ?? [])
    .filter((f) => f.key !== selfKey && (f.key === prereq.flagKey || !taken.includes(f.key)))
    .map((f) => ({ value: f.key, label: f.name === f.key ? f.key : `${f.key} · ${f.name}` }));
  if (prereq.flagKey && !options.some((o) => o.value === prereq.flagKey)) options.unshift({ value: prereq.flagKey, label: prereq.flagKey });
  const variations = target.data?.variations ?? [];
  return (
    <div className="flex flex-wrap items-start gap-2">
      <Select
        aria-label="Prerequisite flag"
        className="w-64"
        inputSize="sm"
        placeholder="Choose a flag…"
        value={prereq.flagKey}
        disabled={disabled}
        options={options}
        onChange={(e) => onChange({ flagKey: e.target.value, variations: [] })}
      />
      <span className="pt-1.5 text-xs text-zinc-500">is on and serves</span>
      <div className="min-w-56 flex-1">
        {disabled ? (
          <ValueChips values={prereq.variations} className="pt-1.5" />
        ) : (
          <MultiSelect
            options={variations.map((v) => ({ value: v.key, label: v.key, hint: formatValue(v.value, 30) }))}
            value={prereq.variations}
            onChange={(next) => onChange({ ...prereq, variations: next })}
            placeholder={prereq.flagKey ? 'Choose variations…' : 'Choose a flag first'}
            emptyText={target.isLoading ? 'Loading…' : 'No variations'}
            disabled={!prereq.flagKey}
          />
        )}
      </div>
      {!disabled && (
        <IconButton label="Remove prerequisite" onClick={onRemove}>
          <Trash2 />
        </IconButton>
      )}
    </div>
  );
}

function RuleCard({
  index,
  count,
  rule,
  variations,
  segments,
  attributes,
  disabled,
  rollout,
  onShowRollouts,
  onChange,
  onMove,
  onDuplicate,
  onRemove,
}: {
  index: number;
  count: number;
  rule: FlagRule;
  variations: FlagVariation[];
  segments: Array<{ key: string; name: string }>;
  attributes: string[];
  disabled: boolean;
  rollout?: FlagRolloutInfo;
  onShowRollouts: () => void;
  onChange: (next: FlagRule) => void;
  onMove: (delta: -1 | 1) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/30">
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5">
        <span className="tabular flex size-5 shrink-0 items-center justify-center rounded bg-zinc-800 text-[11px] font-semibold text-zinc-400">{index + 1}</span>
        <input
          aria-label="Rule name"
          className="focus-ring min-w-0 flex-1 rounded bg-transparent px-1 py-1 text-[13px] font-medium text-zinc-100 placeholder:text-zinc-500 disabled:cursor-default"
          placeholder={`Rule ${index + 1}`}
          value={rule.name ?? ''}
          maxLength={100}
          disabled={disabled}
          onChange={(e) => onChange({ ...rule, name: e.target.value || undefined })}
        />
        {rollout && (
          <Badge tone="accent">
            <Rocket className="size-3" />
            {rollout.status === 'paused' ? 'Paused' : 'Rolling out'} at {rollout.percent}%
          </Badge>
        )}
        {!disabled && (
          <>
            <IconButton label="Move up" size="sm" disabled={index === 0} onClick={() => onMove(-1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label="Move down" size="sm" disabled={index === count - 1} onClick={() => onMove(1)}>
              <ArrowDown />
            </IconButton>
            <Menu
              width="w-44"
              trigger={({ toggle }) => (
                <IconButton label="Rule actions" size="sm" onClick={toggle}>
                  <Ellipsis />
                </IconButton>
              )}
              items={[{ label: 'Duplicate', icon: <Copy />, onClick: onDuplicate }, 'divider', { label: 'Delete rule', icon: <Trash2 />, danger: true, onClick: onRemove }]}
            />
          </>
        )}
      </div>
      <div className="space-y-3 p-3">
        <ConditionsEditor conditions={rule.conditions} onChange={(conditions) => onChange({ ...rule, conditions })} segments={segments} attributes={attributes} disabled={disabled} />
        <div className="flex items-start gap-2">
          <span className="mt-1.5 w-9 shrink-0 text-right text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">serve</span>
          <div className="min-w-0 flex-1">
            <ServeEditor serve={rule.serve} variations={variations} onChange={(serve) => onChange({ ...rule, serve })} disabled={disabled} />
          </div>
        </div>
        {rollout && <RolloutNote rollout={rollout} onShowRollouts={onShowRollouts} />}
      </div>
    </div>
  );
}

function RolloutNote({ rollout, onShowRollouts }: { rollout: FlagRolloutInfo; onShowRollouts: () => void }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-accent-500/25 bg-accent-500/[0.06] px-3 py-2 text-xs text-accent-100">
      <Rocket className="size-3.5 text-accent-300" />
      <span className="flex-1">
        A progressive rollout of <b>{rollout.variation}</b> manages what this serves ({rollout.percent}%
        {rollout.nextStepAt && rollout.status === 'running' ? `, next step ${formatDateTime(rollout.nextStepAt)}` : ''}). Changing it by hand stops the rollout.
      </span>
      <button type="button" className="cursor-pointer text-accent-300 hover:text-accent-200" onClick={onShowRollouts}>
        View rollout →
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------------- review

function ReviewModal({
  flag,
  env,
  before,
  after,
  baseVersion,
  onClose,
  onSaved,
}: {
  flag: FlagDetail;
  env: FlagEnvironment;
  before: FlagEnvConfig;
  after: FlagEnvConfig;
  baseVersion: number;
  onClose: () => void;
  onSaved: (applied: { version: number; config: FlagEnvConfig } | null) => void;
}) {
  const qc = useQueryClient();
  const [note, setNote] = useState<ChangeNote>({ comment: '', scheduleAt: '' });
  const approval = env.requireApproval;
  const changes = diffEnvConfig(before, after);
  const save = useAction(() => flagsApi.setConfig(flag.key, env.key, { config: after, baseVersion, comment: note.comment || undefined, scheduleAt: scheduleIso(note) }), {
    invalidate: [FLAGS],
    onSuccess: (res) => {
      (res.status === 'applied' ? toast.success : toast.info)(outcomeMessage(res, env.name));
      const next = res.flag.envs[env.key];
      // Applied: start again from what was saved. Pending or scheduled: the saved config hasn't moved.
      onSaved(res.status === 'applied' && next ? { version: next.version, config: next.config } : res.status === 'unchanged' ? null : { version: baseVersion, config: before });
    },
    onError: (err) => {
      // A stale base version: reload so the page shows what changed underneath the draft.
      if (err instanceof ApiError && err.status === 409) {
        void qc.invalidateQueries({ queryKey: [FLAGS] });
        onClose();
      }
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`Save targeting in ${env.name}`}
      description={approval ? `${env.name} requires approval. A teammate reviews this before it applies.` : 'SDKs pick this up within seconds.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Keep editing
          </Button>
          <Button loading={save.isPending} onClick={() => save.mutate()}>
            {note.scheduleAt ? (approval ? 'Request scheduled change' : 'Schedule') : approval ? 'Request approval' : 'Save now'}
          </Button>
        </>
      }
    >
      <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
        <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Changes</div>
        <ul className="space-y-1 text-[13px] text-zinc-200">
          {changes.map((c) => (
            <li key={c} className="flex items-center gap-2">
              <span className="size-1 rounded-full bg-accent-400" />
              {c}
            </li>
          ))}
        </ul>
        <div className="mt-2.5 grid gap-1 border-t border-zinc-800 pt-2.5 text-xs text-zinc-500">
          <div>
            Default rule: <span className="text-zinc-300">{describeServe(after.fallthrough)}</span>
          </div>
          <div>
            {pluralize(after.rules.length, 'rule')} · {after.targets.reduce((s, t) => s + t.values.length, 0)} individual targets · {after.prerequisites.length} prerequisites
          </div>
        </div>
      </div>
      <ChangeNoteFields value={note} onChange={setNote} approval={approval} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------------- simulator

const SAMPLE_CONTEXT = '{\n  "targetingKey": "user-1042",\n  "email": "ada@acme.io",\n  "plan": "enterprise",\n  "country": "GB"\n}';

function Simulator({ flag, env, draft, enabled }: { flag: FlagDetail; env: FlagEnvironment; draft: FlagEnvConfig | null; enabled: boolean }) {
  const [text, setText] = useState(SAMPLE_CONTEXT);
  const [asOn, setAsOn] = useState(false);
  const [result, setResult] = useState<Explained | null>(null);
  const parsed = useMemo((): { ctx: EvalContext | null; error: string | null } => {
    try {
      const v: unknown = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v)) return { ctx: null, error: 'The context must be a JSON object' };
      return { ctx: v as EvalContext, error: null };
    } catch {
      return { ctx: null, error: 'Not valid JSON yet' };
    }
  }, [text]);
  const forceOn = asOn && !enabled;
  const config = draft || forceOn ? { ...(draft ?? flag.envs[env.key]!.config), enabled: enabled || forceOn } : undefined;
  const run = useAction((ctx: EvalContext) => flagsApi.simulate(flag.key, env.key, ctx, config), { onSuccess: setResult });
  const rules = (config ?? flag.envs[env.key]!.config).rules;
  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <div className="text-[13px] font-semibold text-zinc-100">Simulate an evaluation</div>
          <div className="text-xs text-zinc-500">{draft ? 'Uses your unsaved targeting' : `Uses the saved targeting in ${env.name}`}</div>
        </div>
        {draft && <Badge tone="amber">Draft</Badge>}
      </div>
      <Field label="Evaluation context" error={parsed.error && text.trim() ? parsed.error : undefined}>
        <Textarea mono rows={6} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="Evaluation context JSON" />
      </Field>
      <div className="mt-3 flex items-center justify-between gap-2">
        {!enabled ? <Toggle size="sm" checked={asOn} onChange={setAsOn} label="As if turned on" /> : <span />}
        <Button size="sm" icon={<Play />} disabled={!parsed.ctx} loading={run.isPending} onClick={() => parsed.ctx && run.mutate(parsed.ctx)}>
          Evaluate
        </Button>
      </div>
      {result && (
        <div className="mt-4 space-y-3 border-t border-zinc-800 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            {result.variant ? <VariationChip variations={flag.variations} variation={result.variant} /> : <Badge tone="rose">No variation</Badge>}
            <ReasonBadge reason={result.reason} />
            {result.bucket !== undefined && <span className="tabular text-xs text-zinc-500">bucket {(result.bucket / 1000).toFixed(3)}%</span>}
          </div>
          <pre className="overflow-x-auto rounded-md bg-zinc-950/70 px-2.5 py-2 font-mono text-xs text-zinc-200">{formatValue(result.value, 400)}</pre>
          {result.errorCode && (
            <p className="text-xs text-rose-300">
              {result.errorCode}
              {result.errorDetails ? `: ${result.errorDetails}` : ''}
            </p>
          )}
          {result.ruleIndex !== undefined && (
            <p className="text-xs text-zinc-500">
              Matched <span className="text-zinc-300">{rules[result.ruleIndex]?.name || `rule ${result.ruleIndex + 1}`}</span>
            </p>
          )}
          {result.trace && result.trace.length > 0 && (
            <ol className="space-y-1.5">
              {result.trace.map((step, i) => (
                <li key={i} className="text-xs">
                  <div className="flex items-start gap-1.5">
                    {step.matched ? <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-400" /> : <Circle className="mt-px size-3.5 shrink-0 text-zinc-600" />}
                    <span className={step.matched ? 'text-zinc-200' : 'text-zinc-500'}>{step.label}</span>
                    {step.detail && <span className="ml-auto truncate pl-2 font-mono text-[11px] text-zinc-500">{step.detail}</span>}
                  </div>
                  {step.conditions && (
                    <ul className="mt-1 ml-5 space-y-0.5 border-l border-zinc-800 pl-2.5">
                      {step.conditions.map((c, j) => (
                        <li key={j} className={clsx('flex gap-1.5 font-mono text-[11px]', c.matched ? 'text-emerald-300/90' : 'text-zinc-500')}>
                          <span className="truncate">
                            {c.op === 'in_segment' ? 'context' : c.attribute} {c.negate ? 'not ' : ''}
                            {c.op} {c.values.join(', ')}
                          </span>
                          <span className="ml-auto shrink-0 text-zinc-600">{c.op === 'in_segment' ? '' : `= ${formatValue(c.actual, 24)}`}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </Card>
  );
}
