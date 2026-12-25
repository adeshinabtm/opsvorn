import { clsx } from 'clsx';
import { CircleCheck, CircleX, Code2, Ellipsis, Plus, RotateCcw, Save, Trash2, UsersRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { LIMITS, matchCondition, targetingKeyOf, validateSegment, type EvalContext, type FlagCondition, type FlagSegment, type FlagsSnapshot, type SegmentRule } from '@shared/flags';
import { CopyButton, DescriptionList, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, TagInput, Textarea } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import NotFound from '../NotFound';
import { flagsApi, FLAGS, useSegment, useSegments } from './api';
import { ConditionsEditor, emptyCondition } from './editors';
import { newId, stableJson } from './parts';
import { membership } from './Segments';

interface Draft {
  name: string;
  description: string;
  tags: string[];
  included: string;
  excluded: string;
  rules: SegmentRule[];
}

const draftOf = (s: FlagSegment): Draft => ({
  name: s.name,
  description: s.description,
  tags: s.tags,
  included: s.included.join('\n'),
  excluded: s.excluded.join('\n'),
  rules: s.rules,
});

/** Keys typed one per line (commas also separate); blanks and duplicates dropped. */
export const parseKeys = (text: string) => [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))];

export default function SegmentPage() {
  const { key = '' } = useParams();
  const segment = useSegment(key);
  useDocumentTitle(segment.data ? `${segment.data.name} · Segments` : 'Segment');
  if (segment.error instanceof ApiError && segment.error.status === 404) return <NotFound />;
  if (segment.isLoading) return <LoadingState />;
  if (segment.error) return <ErrorState error={segment.error} onRetry={() => void segment.refetch()} />;
  if (!segment.data) return null;
  return <SegmentView segment={segment.data} />;
}

function SegmentView({ segment }: { segment: FlagSegment }) {
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const all = useSegments();
  const [base, setBase] = useState(segment);
  const [draft, setDraft] = useState(() => draftOf(segment));
  const [stale, setStale] = useState(false);
  const included = useMemo(() => parseKeys(draft.included), [draft.included]);
  const excluded = useMemo(() => parseKeys(draft.excluded), [draft.excluded]);
  const next = { included, excluded, rules: draft.rules };
  const dirty = stableJson({ ...draftOf(base), included: base.included, excluded: base.excluded }) !== stableJson({ ...draft, included, excluded });
  if (segment.version !== base.version) {
    setBase(segment);
    if (!dirty) setDraft(draftOf(segment));
    else setStale(true);
  }
  const segmentKeys = useMemo(() => new Set((all.data ?? []).map((s) => s.key)), [all.data]);
  const error = validateSegment(next, all.data ? segmentKeys : undefined) ?? (draft.rules.some((r) => r.conditions.some((c) => c.op === 'in_segment' && c.values.includes(segment.key))) ? 'A segment cannot contain itself' : null);
  const others = (all.data ?? []).filter((s) => s.key !== segment.key).map((s) => ({ key: s.key, name: s.name }));
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const setRule = (i: number, conditions: FlagCondition[]) => set({ rules: draft.rules.map((r, j) => (j === i ? { ...r, conditions } : r)) });

  const save = useAction(
    () =>
      flagsApi.updateSegment(segment.key, {
        name: draft.name.trim(),
        description: draft.description,
        tags: draft.tags,
        included,
        excluded,
        rules: draft.rules,
        baseVersion: base.version,
      }),
    {
      invalidate: [FLAGS],
      success: 'Segment saved',
      silent: true,
      onSuccess: (s) => {
        setBase(s);
        setDraft(draftOf(s));
        setStale(false);
      },
      onError: (err) => toast.error(err instanceof ApiError ? err.message : 'Could not save the segment'),
    },
  );
  const remove = useAction(() => flagsApi.deleteSegment(segment.key), {
    invalidate: [FLAGS],
    success: `Deleted segment ${segment.key}`,
    onSuccess: () => navigate('/feature-flags/segments'),
  });
  const confirmDelete = async () => {
    const ok = await confirmDialog({ title: `Delete ${segment.name}?`, message: 'Flags can no longer target it. This cannot be undone.', confirmLabel: 'Delete segment', danger: true });
    if (ok) remove.mutate();
  };
  const reload = () => {
    setDraft(draftOf(segment));
    setStale(false);
  };

  const disabled = !canEdit;
  return (
    <div className="pb-16">
      <PageHeader
        back={{ to: '/feature-flags/segments', label: 'Segments' }}
        icon={<UsersRound />}
        title={segment.name}
        description={segment.description || undefined}
        meta={
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <span className="inline-flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-950/60 py-0.5 pr-0.5 pl-2 font-mono text-zinc-300">
              {segment.key}
              <CopyButton text={segment.key} size="xs" />
            </span>
            <span>{membership(segment)}</span>
            {segment.tags.map((t) => (
              <Badge key={t} tone="slate">
                {t}
              </Badge>
            ))}
          </div>
        }
        actions={
          canEdit && (
            <Menu
              trigger={({ toggle }) => (
                <IconButton label="Segment actions" variant="secondary" onClick={toggle}>
                  <Ellipsis />
                </IconButton>
              )}
              items={[
                {
                  label: 'Delete…',
                  icon: <Trash2 />,
                  danger: true,
                  disabled: segment.usedBy.length > 0,
                  hint: segment.usedBy.length ? 'In use by flags' : undefined,
                  onClick: () => void confirmDelete(),
                },
              ]}
            />
          )
        }
      />

      {stale && (
        <div className="mb-4 flex items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-2.5 text-[13px] text-amber-100">
          <span className="flex-1">Someone else saved this segment while you were editing. Saving now would fail.</span>
          <Button size="sm" icon={<RotateCcw />} onClick={reload}>
            Load latest
          </Button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <SectionCard title="Details" bodyClassName="space-y-4 p-4">
            <FormGrid>
              <Field label="Name" required>
                <Input value={draft.name} disabled={disabled} onChange={(e) => set({ name: e.target.value })} maxLength={200} />
              </Field>
              <Field label="Tags">
                {disabled ? <div className="flex min-h-8 items-center text-xs text-zinc-400">{draft.tags.join(', ') || '—'}</div> : <TagInput value={draft.tags} onChange={(tags) => set({ tags })} />}
              </Field>
            </FormGrid>
            <Field label="Description">
              <Textarea rows={2} value={draft.description} disabled={disabled} onChange={(e) => set({ description: e.target.value })} maxLength={2000} placeholder="Who is in this segment?" />
            </Field>
          </SectionCard>

          <div className="grid gap-4 md:grid-cols-2">
            <KeyList
              title="Included"
              description="Always in the segment, whatever the rules say."
              value={draft.included}
              count={included.length}
              disabled={disabled}
              onChange={(v) => set({ included: v })}
            />
            <KeyList
              title="Excluded"
              description="Never in the segment, even when a rule matches."
              value={draft.excluded}
              count={excluded.length}
              disabled={disabled}
              onChange={(v) => set({ excluded: v })}
            />
          </div>

          <SectionCard
            title="Rules"
            description="A context is in the segment when any rule matches; conditions within a rule must all match."
            bodyClassName="space-y-3 p-4"
            actions={
              canEdit && (
                <Button size="xs" variant="ghost" icon={<Plus />} disabled={draft.rules.length >= LIMITS.rules} onClick={() => set({ rules: [...draft.rules, { id: newId(), conditions: [emptyCondition()] }] })}>
                  Add rule
                </Button>
              )
            }
          >
            {draft.rules.length === 0 && <p className="text-xs text-zinc-500">No rules; membership comes from the included keys only.</p>}
            {draft.rules.map((r, i) => (
              <div key={r.id}>
                {i > 0 && <div className="mb-3 flex items-center gap-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase before:h-px before:flex-1 before:bg-zinc-800 after:h-px after:flex-1 after:bg-zinc-800">or</div>}
                <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
                  <div className="mb-2 flex items-center justify-between text-xs font-medium text-zinc-400">
                    Rule {i + 1}
                    {canEdit && (
                      <IconButton label="Remove rule" size="sm" onClick={() => set({ rules: draft.rules.filter((_, j) => j !== i) })}>
                        <Trash2 />
                      </IconButton>
                    )}
                  </div>
                  <ConditionsEditor conditions={r.conditions} segments={others} disabled={disabled} onChange={(c) => setRule(i, c)} />
                </div>
              </div>
            ))}
          </SectionCard>
        </div>

        <div className="space-y-4">
          <MembershipTester segment={segment} draft={next} all={all.data ?? []} />
          <SectionCard title="Used by" bodyClassName="p-0">
            {segment.usedBy.length === 0 ? (
              <p className="px-4 py-4 text-xs text-zinc-500">No flag targets this segment yet. Add an “is in segment” condition to a flag rule.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/70">
                {segment.usedBy.map((k) => (
                  <li key={k}>
                    <Link to={`/feature-flags/${encodeURIComponent(k)}`} className="block px-4 py-2 font-mono text-xs text-zinc-200 hover:bg-zinc-800/30 hover:text-accent-300">
                      {k}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          <SectionCard title="About" bodyClassName="p-4">
            <DescriptionList
              items={[
                ['Version', segment.version],
                ['Created', <RelativeTime key="c" value={segment.createdAt} />],
                ['Updated', <RelativeTime key="u" value={segment.updatedAt} />],
              ]}
            />
          </SectionCard>
        </div>
      </div>

      {canEdit && dirty && (
        <div data-bottom-bar className="sticky bottom-4 z-10 mt-4 flex items-center gap-3 rounded-xl border border-accent-500/30 bg-zinc-900/95 px-4 py-2.5 shadow-xl shadow-black/40 backdrop-blur">
          <span className="flex-1 text-[13px] text-zinc-300">
            {error ? <span className="text-rose-300">{error}</span> : 'Unsaved changes. Saving applies them to every flag and environment that uses this segment right away.'}
          </span>
          <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={reload}>
            Discard
          </Button>
          <Button size="sm" variant="primary" icon={<Save />} loading={save.isPending} disabled={!!error || stale || !draft.name.trim()} onClick={() => save.mutate()}>
            Save segment
          </Button>
        </div>
      )}
    </div>
  );
}

function KeyList({ title, description, value, count, disabled, onChange }: { title: string; description: string; value: string; count: number; disabled: boolean; onChange: (v: string) => void }) {
  return (
    <SectionCard
      title={title}
      description={description}
      actions={<span className="tabular text-xs text-zinc-500">{formatNumber(count)}</span>}
      bodyClassName="p-3"
    >
      <Textarea
        mono
        rows={7}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={'user-123\nuser-456\nada@example.com'}
        spellCheck={false}
        aria-label={`${title} targeting keys`}
      />
      <p className="mt-1.5 text-[11px] text-zinc-600">Targeting keys, one per line (or comma separated). Paste up to {formatNumber(LIMITS.segmentValues)} in total.</p>
    </SectionCard>
  );
}

type Verdict = { inside: boolean; why: string } | { error: string };

/** A context that satisfies the segment's first rule where that is easy to guess, so the tester starts with a match. */
function sampleContext(segment: FlagSegment): string {
  const ctx: Record<string, unknown> = { targetingKey: 'user-123' };
  for (const c of segment.rules[0]?.conditions ?? []) {
    const v = c.values[0];
    if (c.negate || !c.attribute || c.attribute in ctx) continue;
    if (c.op === 'exists') ctx[c.attribute] = true;
    else if (v === undefined) continue;
    else if (c.op === 'in' || c.op === 'contains' || c.op === 'semver_eq') ctx[c.attribute] = v;
    else if (c.op === 'starts_with') ctx[c.attribute] = `${v}1`;
    else if (c.op === 'ends_with') ctx[c.attribute] = `ada${v}`;
    else if (['lt', 'lte', 'gt', 'gte'].includes(c.op) && Number.isFinite(Number(v))) ctx[c.attribute] = Number(v) + (c.op === 'gt' ? 1 : c.op === 'lt' ? -1 : 0);
  }
  if (Object.keys(ctx).length === 1) ctx.plan = 'enterprise';
  return JSON.stringify(ctx, null, 2);
}

/** Checks a context against the edited (unsaved) segment, in the browser, with the SDK's evaluator. */
function MembershipTester({ segment, draft, all }: { segment: FlagSegment; draft: Pick<FlagSegment, 'included' | 'excluded' | 'rules'>; all: FlagSegment[] }) {
  const [text, setText] = useState(() => sampleContext(segment));
  const verdict = useMemo((): Verdict | null => {
    if (!text.trim()) return null;
    let ctx: EvalContext;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'The context must be a JSON object' };
      ctx = parsed as EvalContext;
    } catch {
      return { error: 'Invalid JSON' };
    }
    const snap: FlagsSnapshot = { flags: {}, segments: Object.fromEntries(all.map((s) => [s.key, { key: s.key, included: s.included, excluded: s.excluded, rules: s.rules }])) };
    snap.segments[segment.key] = { key: segment.key, ...draft };
    const unit = targetingKeyOf(ctx);
    if (unit !== undefined && draft.included.includes(unit)) return { inside: true, why: `“${unit}” is in the included keys` };
    if (unit !== undefined && draft.excluded.includes(unit)) return { inside: false, why: `“${unit}” is in the excluded keys` };
    const hit = draft.rules.findIndex((r) => r.conditions.length > 0 && r.conditions.every((c) => matchCondition(snap, c, ctx, 1)));
    if (hit >= 0) return { inside: true, why: `Rule ${hit + 1} matches` };
    return { inside: false, why: draft.rules.length ? 'No rule matches' : unit === undefined ? 'No targetingKey, and the segment has no rules' : 'Not included, and the segment has no rules' };
  }, [text, all, segment.key, draft]);
  return (
    <SectionCard title="Test a context" description="Uses your unsaved edits." icon={<Code2 />} bodyClassName="space-y-2 p-3">
      <Textarea mono rows={6} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="Evaluation context (JSON)" />
      {verdict && (
        <div
          className={clsx(
            'flex items-start gap-2 rounded-lg px-3 py-2 text-[13px]',
            'error' in verdict ? 'bg-rose-500/10 text-rose-200' : verdict.inside ? 'bg-emerald-500/10 text-emerald-200' : 'bg-zinc-800/60 text-zinc-300',
          )}
        >
          {'error' in verdict ? (
            verdict.error
          ) : (
            <>
              {verdict.inside ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : <CircleX className="mt-0.5 size-4 shrink-0 text-zinc-500" />}
              <div>
                <div className="font-medium">{verdict.inside ? 'In the segment' : 'Not in the segment'}</div>
                <div className="text-xs opacity-80">{verdict.why}</div>
              </div>
            </>
          )}
        </div>
      )}
    </SectionCard>
  );
}
