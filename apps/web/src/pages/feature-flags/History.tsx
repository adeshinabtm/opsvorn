import { clsx } from 'clsx';
import { Archive, ArchiveRestore, Check, CircleSlash, Plus, Power, Rocket, Settings2, ShieldAlert, SlidersHorizontal, X } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { FlagChange, FlagChangeKind, FlagDetail, FlagEnvironment } from '@shared/flags';
import { EmptyState, LoadingState, RelativeTime } from '../../components/data';
import { Field, SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { formatDateTime } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { flagsApi, FLAGS, useFlagChanges } from './api';
import { ChangeStatusBadge, EnvName } from './parts';

const KINDS: Record<FlagChangeKind, { icon: ReactNode; label: string }> = {
  create: { icon: <Plus />, label: 'Created' },
  settings: { icon: <Settings2 />, label: 'Settings' },
  config: { icon: <SlidersHorizontal />, label: 'Targeting' },
  toggle: { icon: <Power />, label: 'On / off' },
  archive: { icon: <Archive />, label: 'Archived' },
  restore: { icon: <ArchiveRestore />, label: 'Restored' },
  rollout: { icon: <Rocket />, label: 'Rollout' },
  guard: { icon: <ShieldAlert />, label: 'Release guard' },
};

const ACTORS: Record<string, string> = { rollout: 'progressive rollout', guard: 'release guard', schedule: 'schedule' };

type Filter = 'all' | 'waiting' | 'applied' | 'closed';

export function FlagHistory({ flag, environments }: { flag: FlagDetail; environments: FlagEnvironment[] }) {
  const changes = useFlagChanges(flag.key);
  const [env, setEnv] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const list = useMemo(
    () =>
      (changes.data ?? []).filter((c) => {
        if (env === '-' ? c.envKey !== null : env && c.envKey !== env) return false;
        if (filter === 'waiting') return c.status === 'pending' || c.status === 'scheduled';
        if (filter === 'applied') return c.status === 'applied';
        if (filter === 'closed') return c.status === 'rejected' || c.status === 'cancelled' || c.status === 'failed';
        return true;
      }),
    [changes.data, env, filter],
  );
  const waiting = (changes.data ?? []).filter((c) => c.status === 'pending' || c.status === 'scheduled').length;
  if (changes.isLoading) return <LoadingState />;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<Filter>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'waiting', label: 'Waiting', count: waiting },
            { value: 'applied', label: 'Applied' },
            { value: 'closed', label: 'Rejected & failed' },
          ]}
        />
        <Select inputSize="sm" className="w-48" value={env} onChange={(e) => setEnv(e.target.value)}>
          <option value="">All environments</option>
          {environments.map((e) => (
            <option key={e.key} value={e.key}>
              {e.name}
            </option>
          ))}
          <option value="-">Flag settings only</option>
        </Select>
        <span className="ml-auto text-xs text-zinc-500">Every change is kept, with who asked, who approved and exactly what changed.</span>
      </div>
      <ChangeList changes={list} environments={environments} empty={changes.data?.length ? 'No changes match the filters.' : 'No changes yet.'} />
    </div>
  );
}

export function ChangeList({ changes, environments, showFlag, empty }: { changes: FlagChange[]; environments: FlagEnvironment[]; showFlag?: boolean; empty: ReactNode }) {
  if (!changes.length)
    return (
      <Card>
        <EmptyState compact icon={<SlidersHorizontal />} title={empty} />
      </Card>
    );
  return (
    <Card className="divide-y divide-zinc-800/70">
      {changes.map((c) => (
        <ChangeRow key={c.id} change={c} environments={environments} showFlag={showFlag} />
      ))}
    </Card>
  );
}

/** One change: what, where, who, its review state and a diff of the config. */
export function ChangeRow({ change: c, environments, showFlag }: { change: FlagChange; environments: FlagEnvironment[]; showFlag?: boolean }) {
  const user = useUser();
  const canRespond = useCan('responder');
  const isAdmin = useCan('admin');
  const [review, setReview] = useState<'approve' | 'reject' | null>(null);
  const cancel = useAction(() => flagsApi.cancelChange(c.id), { invalidate: [FLAGS], success: 'Change cancelled' });
  const env = environments.find((e) => e.key === c.envKey);
  const kind = KINDS[c.kind] ?? KINDS.config;
  const mine = c.requestedBy?.id === user.id;
  const open = c.status === 'pending' || c.status === 'scheduled';
  const by = c.requestedBy?.name ?? (c.actor ? 'Opsvorn' : 'Someone');
  const via = c.actor ? ACTORS[c.actor] ?? c.actor : null;
  return (
    <div className={clsx('flex gap-3 px-4 py-3', c.status === 'pending' && 'bg-amber-500/[0.03]')}>
      <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-zinc-800/70 text-zinc-400 [&_svg]:size-3.5" title={kind.label}>
        {kind.icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {showFlag && (
            <Link to={`/feature-flags/${encodeURIComponent(c.flagKey)}${c.envKey ? `?env=${encodeURIComponent(c.envKey)}` : ''}`} className="font-mono text-[13px] text-zinc-100 hover:text-accent-300">
              {c.flagKey}
            </Link>
          )}
          {env ? <EnvName env={env} className="text-xs text-zinc-400" /> : c.envKey ? <span className="text-xs text-zinc-400">{c.envKey}</span> : <span className="text-xs text-zinc-500">All environments</span>}
          <ChangeStatusBadge status={c.status} />
        </div>
        <p className="mt-1 text-[13px] break-words text-zinc-200">{c.summary || kind.label}</p>
        {c.comment && <p className="mt-1 border-l-2 border-zinc-700 pl-2 text-xs whitespace-pre-wrap text-zinc-400">{c.comment}</p>}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-zinc-500">
          <span>
            {c.status === 'pending' || c.status === 'scheduled' ? 'Requested by' : 'By'} <span className="text-zinc-300">{by}</span>
            {via && <> via {via}</>}
          </span>
          <span>·</span>
          <RelativeTime value={c.appliedAt ?? c.createdAt} />
          {c.scheduledFor && (
            <>
              <span>·</span>
              <span className={c.status === 'scheduled' ? 'text-sky-300' : ''}>
                {c.status === 'scheduled' || c.status === 'pending' ? 'Runs' : 'Was due'} {formatDateTime(c.scheduledFor)}
              </span>
            </>
          )}
          {c.reviewedBy && c.status !== 'cancelled' && (
            <>
              <span>·</span>
              <span>
                {c.status === 'rejected' ? 'Rejected' : 'Approved'} by <span className="text-zinc-300">{c.reviewedBy.name}</span>
              </span>
            </>
          )}
          {c.status === 'cancelled' && c.reviewedBy && (
            <>
              <span>·</span>
              <span>Cancelled by {c.reviewedBy.name}</span>
            </>
          )}
        </div>
        {c.reviewComment && <p className="mt-1 text-xs text-zinc-400 italic">“{c.reviewComment}”</p>}
        {c.error && <p className="mt-1 text-xs text-rose-300">{c.error}</p>}
        {(c.before !== null || c.after !== null) && c.kind !== 'create' && <ChangeDiff before={c.before} after={c.after} />}
      </div>
      {open && canRespond && (
        <div className="flex shrink-0 items-start gap-1.5">
          {c.status === 'pending' && (
            <>
              <Button size="xs" variant="primary" icon={<Check />} disabled={mine} title={mine ? 'Someone else has to approve your change' : undefined} onClick={() => setReview('approve')}>
                Approve
              </Button>
              <Button size="xs" variant="secondary" icon={<X />} onClick={() => setReview('reject')}>
                Reject
              </Button>
            </>
          )}
          {(mine || isAdmin) && (
            <Button size="xs" variant="ghost" icon={<CircleSlash />} loading={cancel.isPending} onClick={() => cancel.mutate(undefined)}>
              Cancel
            </Button>
          )}
        </div>
      )}
      {review && <ReviewChangeModal change={c} decision={review} onClose={() => setReview(null)} />}
    </div>
  );
}

function ReviewChangeModal({ change, decision, onClose }: { change: FlagChange; decision: 'approve' | 'reject'; onClose: () => void }) {
  const [comment, setComment] = useState('');
  const act = useAction(() => flagsApi.review(change.id, decision, comment.trim()), {
    invalidate: [FLAGS],
    silent: true,
    onSuccess: (res: FlagChange) => {
      if (res.status === 'failed') toast.error(`Approved, but it could not be applied: ${res.error ?? 'unknown error'}`);
      else if (res.status === 'scheduled') toast.success(`Approved; it runs ${formatDateTime(res.scheduledFor)}`);
      else toast.success(decision === 'approve' ? 'Approved and applied' : 'Change rejected');
      onClose();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof ApiError ? err.message : 'Could not review the change');
      if (err instanceof ApiError && err.status === 409) onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={decision === 'approve' ? 'Approve change' : 'Reject change'}
      description={`${change.flagKey}${change.envKey ? ` in ${change.envKey}` : ''}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Back
          </Button>
          <Button variant={decision === 'approve' ? 'primary' : 'danger'} loading={act.isPending} onClick={() => act.mutate(undefined)}>
            {decision === 'approve' ? (change.scheduledFor && new Date(change.scheduledFor).getTime() > Date.now() ? 'Approve for the schedule' : 'Approve and apply') : 'Reject'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-[13px] text-zinc-200">
          {change.summary}
          {change.comment && <div className="mt-1 text-xs text-zinc-400">“{change.comment}” — {change.requestedBy?.name ?? 'Someone'}</div>}
        </div>
        <ChangeDiff before={change.before} after={change.after} open />
        <Field label="Comment" hint={decision === 'reject' ? 'Tell the requester what to change.' : 'Optional; kept with the change.'}>
          <Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={1000} placeholder={decision === 'approve' ? 'Looks good' : 'Why not?'} />
        </Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------- diff

type DiffLine = { kind: ' ' | '+' | '-'; text: string } | { kind: '…'; count: number };

const MAX_CELLS = 400_000;
const CONTEXT = 3;

const KEY_ORDER = [
  'key',
  'id',
  'name',
  'enabled',
  'offVariation',
  'prerequisites',
  'targets',
  'rules',
  'fallthrough',
  'flagKey',
  'variation',
  'variations',
  'attribute',
  'op',
  'values',
  'negate',
  'conditions',
  'serve',
  'rollout',
  'bucketBy',
  'weights',
  'weight',
];
const keyRank = (k: string) => {
  const i = KEY_ORDER.indexOf(k);
  return i < 0 ? KEY_ORDER.length : i;
};

/** Stored configs come back in jsonb's key order (shortest key first); put keys in reading order. */
function readable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(readable);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.entries(v)
      .sort(([a], [b]) => keyRank(a) - keyRank(b))
      .map(([k, x]) => [k, readable(x)]),
  );
}

/** Line diff of two JSON documents (LCS), with long unchanged runs collapsed; null when too large. */
export function jsonDiff(before: unknown, after: unknown): DiffLine[] | null {
  const a = before === null || before === undefined ? [] : JSON.stringify(readable(before), null, 2).split('\n');
  const b = after === null || after === undefined ? [] : JSON.stringify(readable(after), null, 2).split('\n');
  if (a.length * b.length > MAX_CELLS) return null;
  const n = a.length;
  const m = b.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const raw: Array<{ kind: ' ' | '+' | '-'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ kind: ' ', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) raw.push({ kind: '-', text: a[i++]! });
    else raw.push({ kind: '+', text: b[j++]! });
  }
  while (i < n) raw.push({ kind: '-', text: a[i++]! });
  while (j < m) raw.push({ kind: '+', text: b[j++]! });
  const out: DiffLine[] = [];
  const near = (k: number) => raw.slice(Math.max(0, k - CONTEXT), k + CONTEXT + 1).some((l) => l.kind !== ' ');
  let skipped = 0;
  raw.forEach((l, k) => {
    if (l.kind !== ' ' || near(k)) {
      if (skipped) out.push({ kind: '…', count: skipped });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped) out.push({ kind: '…', count: skipped });
  return out;
}

function ChangeDiff({ before, after, open }: { before: unknown; after: unknown; open?: boolean }) {
  const [show, setShow] = useState(!!open);
  const lines = useMemo(() => (show ? jsonDiff(before, after) : null), [show, before, after]);
  const changed = lines?.filter((l) => l.kind === '+' || l.kind === '-').length ?? 0;
  return (
    <div className="mt-2">
      {!open && (
        <button type="button" className="text-[11px] text-zinc-500 hover:text-zinc-300" onClick={() => setShow((s) => !s)}>
          {show ? 'Hide diff' : 'Show diff'}
        </button>
      )}
      {show &&
        (lines === null ? (
          <div className="mt-1.5 grid gap-2 md:grid-cols-2">
            <pre className="max-h-72 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-400">{JSON.stringify(before, null, 2)}</pre>
            <pre className="max-h-72 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">{JSON.stringify(after, null, 2)}</pre>
          </div>
        ) : (
          <div className="mt-1.5 max-h-80 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 py-1 font-mono text-[11px] leading-[1.6]">
            {changed === 0 && <div className="px-3 text-zinc-500">No difference in the stored document.</div>}
            {lines.map((l, k) =>
              l.kind === '…' ? (
                <div key={k} className="px-3 text-zinc-600">
                  ⋯ {l.count} unchanged {l.count === 1 ? 'line' : 'lines'}
                </div>
              ) : (
                <div
                  key={k}
                  className={clsx('px-3 whitespace-pre', l.kind === '+' ? 'bg-emerald-500/10 text-emerald-200' : l.kind === '-' ? 'bg-rose-500/10 text-rose-200' : 'text-zinc-500')}
                >
                  <span className="mr-2 inline-block w-2 select-none">{l.kind}</span>
                  {l.text}
                </div>
              ),
            )}
          </div>
        ))}
    </div>
  );
}
