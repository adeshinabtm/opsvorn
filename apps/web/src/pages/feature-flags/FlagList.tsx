import { clsx } from 'clsx';
import { Archive, BrushCleaning, Flag, GitPullRequestArrow, Plus, Rocket, Tag, ToggleRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { FlagEnvironment, FlagListResponse, FlagSummary } from '@shared/flags';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Avatar, Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { flagsApi, FLAGS, useFlagList } from './api';
import { NewFlagModal } from './NewFlagModal';
import { EnvDot, FlagsShell, outcomeMessage, StaleBadge, useParam } from './parts';

const VIEWS = ['all', 'on', 'rolling', 'stale', 'archived'] as const;
type View = (typeof VIEWS)[number];

export default function FlagList() {
  useDocumentTitle('Feature flags');
  const canEdit = useCan('responder');
  const [view, setView] = useParam<View>('view', 'all', VIEWS);
  const [q, setQ] = useParam<string>('q', '');
  const [tag, setTag] = useParam<string>('tag', '');
  const list = useFlagList(view === 'archived');
  const [createOpen, setCreateOpen] = useState(false);

  const create = canEdit && (
    <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
      New flag
    </Button>
  );

  return (
    <FlagsShell
      title="Feature flags"
      description="Release safely: target users, roll out progressively behind monitor and SLO guards, and measure impact. OpenFeature compatible."
      actions={create}
    >
      {createOpen && <NewFlagModal open onClose={() => setCreateOpen(false)} tags={list.data?.tags ?? []} />}
      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data && !list.data.stats.total && !list.data.stats.archived ? (
        <Card>
          <EmptyState
            icon={<Flag />}
            title="No feature flags yet"
            description="Wrap a change in a flag, turn it on for your team, then roll it out to everyone a step at a time. Opsvorn rolls back on its own if a guarded monitor or SLO alerts."
            action={create}
          />
        </Card>
      ) : list.data ? (
        <FlagTable data={list.data} view={view} setView={setView} q={q} setQ={setQ} tag={tag} setTag={setTag} canEdit={canEdit} />
      ) : null}
    </FlagsShell>
  );
}

function FlagTable({
  data,
  view,
  setView,
  q,
  setQ,
  tag,
  setTag,
  canEdit,
}: {
  data: FlagListResponse;
  view: View;
  setView: (v: View) => void;
  q: string;
  setQ: (v: string) => void;
  tag: string;
  setTag: (v: string) => void;
  canEdit: boolean;
}) {
  const navigate = useNavigate();
  const { stats, environments } = data;
  const prod = environments.find((e) => e.production) ?? environments[0];
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return data.flags.filter((f) => {
      if (view === 'archived' ? !f.archived : f.archived) return false;
      if (view === 'on' && !(prod && f.envs[prod.key]?.enabled)) return false;
      if (view === 'rolling' && !Object.values(f.envs).some((e) => e.rollout && ['running', 'paused'].includes(e.rollout.status))) return false;
      if (view === 'stale' && !f.stale.length) return false;
      if (tag && !f.tags.includes(tag)) return false;
      if (needle && !`${f.key} ${f.name} ${f.description} ${f.tags.join(' ')} ${f.owner?.name ?? ''}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [data.flags, view, prod, tag, q]);

  return (
    <>
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Flags" value={stats.total} sub={`${stats.temporary} temporary`} icon={<Flag />} />
        <Stat label={`On in ${prod?.name ?? 'production'}`} value={stats.onInProduction} icon={<ToggleRight />} tone="emerald" />
        <Stat label="Rolling out" value={stats.activeRollouts} icon={<Rocket />} tone={stats.activeRollouts ? 'accent' : 'neutral'} to="/feature-flags/changes" />
        <Stat
          label="Awaiting approval"
          value={stats.pendingApprovals}
          icon={<GitPullRequestArrow />}
          tone={stats.pendingApprovals ? 'amber' : 'neutral'}
          to="/feature-flags/changes"
        />
        <Stat label="Ready to clean up" value={stats.stale} icon={<BrushCleaning />} tone={stats.stale ? 'amber' : 'neutral'} to="/feature-flags/cleanup" />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search flags…" className="sm:w-72" />
        <SegmentedControl
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'all', label: 'All' },
            { value: 'on', label: `On in ${prod?.name ?? 'prod'}` },
            { value: 'rolling', label: 'Rolling out', count: stats.activeRollouts || undefined },
            { value: 'stale', label: 'Stale', count: stats.stale || undefined },
            { value: 'archived', label: 'Archived', icon: <Archive /> },
          ]}
        />
        {data.tags.length > 0 && (
          <Select
            aria-label="Tag"
            inputSize="sm"
            className="w-40"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="All tags"
            options={data.tags.map((t) => ({ value: t, label: t }))}
          />
        )}
        <span className="ml-auto text-xs text-zinc-500">{pluralize(shown.length, 'flag')}</span>
      </div>

      <Card className="overflow-hidden">
        {shown.length ? (
          <Table>
            <THead>
              <TH>Flag</TH>
              {environments.map((e) => (
                <TH key={e.key} className="w-40">
                  <span className="inline-flex items-center gap-1.5 normal-case">
                    <EnvDot color={e.color} />
                    {e.name}
                  </span>
                </TH>
              ))}
              <TH className="text-right">Evals 24h</TH>
              <TH priority={3}>Owner</TH>
            </THead>
            <tbody>
              {shown.map((f) => (
                <TR key={f.id} onClick={() => navigate(`/feature-flags/${encodeURIComponent(f.key)}`)}>
                  <TD className="max-w-md">
                    <div className="flex min-w-0 items-center gap-2 max-sm:flex-wrap max-sm:gap-y-1">
                      <span className="truncate font-medium text-zinc-100">{f.name}</span>
                      {f.type !== 'boolean' && <Badge tone="slate">{f.type}</Badge>}
                      {f.clientSide && (
                        <Badge tone="sky" title="Available to client-side SDK keys">
                          client
                        </Badge>
                      )}
                      <StaleBadge reasons={f.stale} />
                      {f.archived && <Badge tone="neutral">Archived</Badge>}
                    </div>
                    <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-zinc-500 max-sm:flex-wrap max-sm:gap-y-0.5">
                      <span className="truncate font-mono">{f.key}</span>
                      {f.tags.slice(0, 3).map((t) => (
                        <span key={t} className="inline-flex shrink-0 items-center gap-0.5 text-zinc-500">
                          <Tag className="size-3" />
                          {t}
                        </span>
                      ))}
                    </div>
                  </TD>
                  {environments.map((e) => (
                    <TD key={e.key}>
                      <EnvCell flag={f} env={e} canEdit={canEdit && !f.archived} />
                    </TD>
                  ))}
                  <TD className="text-right tabular text-zinc-400">{f.evaluations24h ? formatCompact(f.evaluations24h) : <span className="text-zinc-600">—</span>}</TD>
                  <TD priority={3}>
                    <div className="flex items-center gap-2">
                      {f.owner ? <Avatar name={f.owner.name} size="xs" /> : <span className="size-5 shrink-0" />}
                      <div className="min-w-0 text-xs leading-tight">
                        <div className="max-w-32 truncate text-[13px] text-zinc-400" title={f.owner?.email}>
                          {f.owner?.name ?? <span className="text-zinc-600">No owner</span>}
                        </div>
                        <div className="mt-0.5 whitespace-nowrap text-zinc-600">
                          Updated <RelativeTime value={f.updatedAt} />
                        </div>
                      </div>
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<Flag />} title="No flags match" description="Try another search, tag or view." />
        )}
      </Card>
    </>
  );
}

function EnvCell({ flag, env, canEdit }: { flag: FlagSummary; env: FlagEnvironment; canEdit: boolean }) {
  const s = flag.envs[env.key];
  const toggle = useAction((enabled: boolean) => flagsApi.toggle(flag.key, env.key, { enabled }), {
    invalidate: [FLAGS],
    onSuccess: (res) => (res.status === 'pending' ? toast.info(outcomeMessage(res, env.name)) : toast.success(outcomeMessage(res, env.name))),
  });
  if (!s) return <span className="text-zinc-600">—</span>;
  const rolling = s.rollout && ['running', 'paused'].includes(s.rollout.status);
  return (
    <div className="flex min-w-0 max-w-56 items-center gap-2.5" onClick={(e) => e.stopPropagation()}>
      <Toggle
        ariaLabel={`${flag.name} in ${env.name}`}
        size="sm"
        checked={s.enabled}
        disabled={!canEdit || toggle.isPending}
        onChange={async (enabled) => {
          if (env.production || env.requireApproval) {
            const ok = await confirmDialog({
              title: `Turn ${enabled ? 'on' : 'off'} ${flag.name} in ${env.name}?`,
              message: enabled
                ? env.requireApproval
                  ? `${env.name} needs approval: this sends a request to turn the flag on.`
                  : `Users in ${env.name} start getting "${s.serving || 'the default rule'}".`
                : `Everyone in ${env.name} gets the off variation right away.`,
              confirmLabel: enabled ? (env.requireApproval ? 'Request' : 'Turn on') : 'Turn off',
              danger: !enabled,
            });
            if (!ok) return;
          }
          toggle.mutate(enabled);
        }}
      />
      <div className="min-w-0 text-xs leading-tight">
        <div className={clsx('truncate', s.enabled ? 'text-zinc-300' : 'text-zinc-600')} title={s.serving}>
          {s.enabled ? s.serving || 'on' : 'off'}
        </div>
        {(rolling || s.pending > 0 || s.scheduled > 0 || s.rules > 0 || s.targets > 0) && (
          <div className="mt-0.5 flex items-center gap-1.5 whitespace-nowrap text-[11px] text-zinc-500">
            {rolling && (
              <span className={clsx('inline-flex items-center gap-0.5', s.rollout!.status === 'paused' ? 'text-amber-300' : 'text-accent-300')}>
                <Rocket className="size-3" />
                {s.rollout!.percent}%
              </span>
            )}
            {s.pending > 0 && <span className="text-amber-300">{s.pending} pending</span>}
            {s.scheduled > 0 && <span className="text-sky-300">{s.scheduled} scheduled</span>}
            {!rolling && !s.pending && !s.scheduled && (s.rules > 0 || s.targets > 0) && <span>{s.rules > 0 ? pluralize(s.rules, 'rule') : pluralize(s.targets, 'target')}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
