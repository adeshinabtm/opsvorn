import { clsx } from 'clsx';
import { Activity, Archive, ArchiveRestore, Clock, Crosshair, Ellipsis, Flag, GitPullRequestArrow, History, Rocket, Settings2, Trash2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { FlagDetail, FlagEnvironment } from '@shared/flags';
import { CopyButton, ErrorState, LoadingState, PageHeader, Tabs } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import NotFound from '../NotFound';
import { flagsApi, FLAGS, useEnvironments, useFlag } from './api';
import { ChangeNoteFields, scheduleIso, type ChangeNote } from './editors';
import { FlagHistory } from './History';
import { FlagMonitoring } from './Monitoring';
import { EnvDot, NamedSwitch, outcomeMessage, StaleBadge, useParam } from './parts';
import { FlagRollouts } from './Rollouts';
import { FlagSettings } from './FlagSettings';
import { Targeting } from './Targeting';

const TABS = ['targeting', 'rollouts', 'monitoring', 'history', 'settings'] as const;
type Tab = (typeof TABS)[number];

export default function FlagPage() {
  const { key = '' } = useParams();
  const flag = useFlag(key);
  const envs = useEnvironments();
  useDocumentTitle(flag.data ? flag.data.name : 'Feature flag');
  if (flag.error instanceof ApiError && flag.error.status === 404) return <NotFound />;
  if (flag.isLoading || envs.isLoading) return <LoadingState />;
  if (flag.error || envs.error) return <ErrorState error={flag.error ?? envs.error} onRetry={() => void Promise.all([flag.refetch(), envs.refetch()])} />;
  if (!flag.data || !envs.data) return null;
  return <FlagView flag={flag.data} environments={envs.data} />;
}

function FlagView({ flag, environments }: { flag: FlagDetail; environments: FlagEnvironment[] }) {
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const [tab, setTab] = useParam<Tab>('tab', 'targeting', TABS);
  const fallbackEnv = environments.find((e) => e.production)?.key ?? environments[0]?.key ?? '';
  const [envParam, setEnv] = useParam<string>('env', '');
  const env = environments.find((e) => e.key === envParam) ?? environments.find((e) => e.key === fallbackEnv);
  const [toggleTo, setToggleTo] = useState<boolean | null>(null);
  const editable = canEdit && !flag.archived;

  const archive = useAction(() => (flag.archived ? flagsApi.restore(flag.key) : flagsApi.archive(flag.key)), {
    invalidate: [FLAGS],
    success: (f) => (f.archived ? `Archived ${f.key}` : `Restored ${f.key}`),
  });
  const remove = useAction(() => flagsApi.remove(flag.key), {
    invalidate: [FLAGS],
    success: `Deleted ${flag.key}`,
    onSuccess: () => navigate('/feature-flags'),
  });
  const confirmArchive = async () => {
    if (flag.archived) return archive.mutate();
    const ok = await confirmDialog({
      title: `Archive ${flag.name}?`,
      message: 'SDKs stop receiving it and get FLAG_NOT_FOUND, so code falls back to its default value. You can restore it later.',
      confirmLabel: 'Archive',
      danger: true,
    });
    if (ok) archive.mutate();
  };
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${flag.name} for good?`,
      message: 'Its targeting, history, rollouts and exposures are removed. This cannot be undone.',
      confirmLabel: 'Delete flag',
      danger: true,
      typeToConfirm: flag.key,
    });
    if (ok) remove.mutate();
  };

  const s = env ? flag.envs[env.key] : undefined;
  return (
    <>
      <PageHeader
        back={{ to: '/feature-flags', label: 'Feature flags' }}
        icon={<Flag />}
        title={flag.name}
        description={flag.description || undefined}
        meta={
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <span className="inline-flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-950/60 py-0.5 pr-0.5 pl-2 font-mono text-zinc-300">
              {flag.key}
              <CopyButton text={flag.key} size="xs" />
            </span>
            <Badge tone="slate">{flag.type}</Badge>
            <Badge tone={flag.temporary ? 'neutral' : 'violet'} title={flag.temporary ? 'A release flag, removed once rolled out' : 'A long-lived operational or permission flag'}>
              {flag.temporary ? 'Temporary' : 'Permanent'}
            </Badge>
            {flag.clientSide && <Badge tone="sky">Client-side</Badge>}
            <StaleBadge reasons={flag.stale} />
            {flag.tags.map((t) => (
              <Badge key={t} tone="neutral">
                {t}
              </Badge>
            ))}
            {flag.owner && <span>Owned by {flag.owner.name}</span>}
          </div>
        }
        actions={
          canEdit && (
            <Menu
              trigger={({ toggle }) => <IconButton label="Flag actions" variant="secondary" onClick={toggle}><Ellipsis /></IconButton>}
              items={[
                { label: flag.archived ? 'Restore' : 'Archive', icon: flag.archived ? <ArchiveRestore /> : <Archive />, onClick: () => void confirmArchive() },
                ...(isAdmin
                  ? ['divider' as const, { label: 'Delete…', icon: <Trash2 />, danger: true, disabled: !flag.archived, hint: flag.archived ? undefined : 'Archive first', onClick: () => void confirmDelete() }]
                  : []),
              ]}
            />
          )
        }
      />

      {flag.archived && (
        <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-zinc-700/80 bg-zinc-900/60 px-4 py-3 text-[13px] text-zinc-300">
          <Archive className="size-4 text-zinc-500" />
          <span className="flex-1">This flag is archived. SDKs no longer receive it and fall back to their default value.</span>
          {canEdit && (
            <Button size="sm" icon={<ArchiveRestore />} loading={archive.isPending} onClick={() => archive.mutate()}>
              Restore
            </Button>
          )}
        </div>
      )}

      <div className="mb-5 flex flex-wrap items-stretch gap-2">
        {environments.map((e) => {
          const es = flag.envs[e.key];
          const active = e.key === env?.key;
          const rolling = es?.rollout && ['running', 'paused'].includes(es.rollout.status);
          return (
            <button
              key={e.key}
              type="button"
              onClick={() => setEnv(e.key === fallbackEnv ? '' : e.key)}
              aria-pressed={active}
              className={clsx(
                'focus-ring min-w-40 cursor-pointer rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                active ? 'border-accent-500/50 bg-accent-500/[0.07]' : 'border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700',
              )}
            >
              <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                <EnvDot color={e.color} />
                {e.name}
                <span className={clsx('ml-auto rounded px-1.5 py-px text-[10px] font-semibold tracking-wide uppercase', es?.enabled ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-800 text-zinc-500')}>
                  {es?.enabled ? 'On' : 'Off'}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
                <span className="max-w-48 truncate">{es?.enabled ? es.serving : `serving ${flag.envs[e.key]?.config.offVariation ?? 'off'}`}</span>
                {rolling && (
                  <span className="inline-flex items-center gap-0.5 text-accent-300">
                    <Rocket className="size-3" />
                    {es.rollout!.percent}%
                  </span>
                )}
                {!rolling && !!es?.enabled && (es.rules > 0 || es.targets > 0) && (
                  <span className="whitespace-nowrap">· {es.rules > 0 ? pluralize(es.rules, 'rule') : pluralize(es.targets, 'target')}</span>
                )}
                {!!es?.pending && <span className="whitespace-nowrap text-amber-300">{es.pending} pending</span>}
              </div>
            </button>
          );
        })}
        {env && s && (
          <div className="ml-auto flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-2.5">
            <div className="text-right">
              <div className="text-[13px] font-medium text-zinc-100">
                {s.enabled ? 'Serving targeting' : 'Off'} in {env.name}
              </div>
              <div className="text-xs text-zinc-500">{s.enabled ? 'Rules, targets and the default rule apply' : `Everyone gets ${s.config.offVariation}`}</div>
            </div>
            <NamedSwitch name={`${flag.name} in ${env.name}`}>
              <Toggle checked={s.enabled} disabled={!editable} onChange={(on) => setToggleTo(on)} />
            </NamedSwitch>
          </div>
        )}
      </div>

      {env && s && (s.pending > 0 || s.scheduled > 0) && (
        <button
          type="button"
          onClick={() => setTab('history')}
          className="mb-5 flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-4 py-2.5 text-left text-[13px] text-amber-100 hover:border-amber-500/40"
        >
          {s.pending ? <GitPullRequestArrow className="size-4 text-amber-300" /> : <Clock className="size-4 text-sky-300" />}
          <span className="flex-1">
            {[s.pending && `${pluralize(s.pending, 'change')} awaiting approval`, s.scheduled && `${pluralize(s.scheduled, 'change')} scheduled`].filter(Boolean).join(' · ')} in {env.name}
          </span>
          <span className="text-xs text-amber-300/80">Review in history →</span>
        </button>
      )}

      <Tabs
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'targeting', label: 'Targeting', icon: <Crosshair /> },
          { value: 'rollouts', label: 'Rollouts', icon: <Rocket /> },
          { value: 'monitoring', label: 'Monitoring', icon: <Activity /> },
          { value: 'history', label: 'History', icon: <History /> },
          { value: 'settings', label: 'Settings', icon: <Settings2 /> },
        ]}
      />

      {!env ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-[13px] text-amber-200">
          <TriangleAlert className="size-4" />
          No environments yet. <Link to="/feature-flags/setup" className="underline">Add one in Setup</Link>.
        </div>
      ) : tab === 'targeting' ? (
        <Targeting key={env.key} flag={flag} env={env} canEdit={editable} onShowRollouts={() => setTab('rollouts')} />
      ) : tab === 'rollouts' ? (
        <FlagRollouts flag={flag} env={env} environments={environments} canEdit={editable} isAdmin={isAdmin} />
      ) : tab === 'monitoring' ? (
        <FlagMonitoring flag={flag} env={env} canEdit={canEdit} />
      ) : tab === 'history' ? (
        <FlagHistory flag={flag} environments={environments} />
      ) : (
        <FlagSettings flag={flag} canEdit={editable} />
      )}

      {toggleTo !== null && env && <ToggleModal flag={flag} env={env} enabled={toggleTo} onClose={() => setToggleTo(null)} />}
    </>
  );
}

function ToggleModal({ flag, env, enabled, onClose }: { flag: FlagDetail; env: FlagEnvironment; enabled: boolean; onClose: () => void }) {
  const [note, setNote] = useState<ChangeNote>({ comment: '', scheduleAt: '' });
  const s = flag.envs[env.key]!;
  const approval = env.requireApproval && enabled;
  const toggle = useAction(() => flagsApi.toggle(flag.key, env.key, { enabled, comment: note.comment || undefined, scheduleAt: scheduleIso(note) }), {
    invalidate: [FLAGS],
    onSuccess: (res) => {
      (res.status === 'applied' ? toast.success : toast.info)(outcomeMessage(res, env.name));
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Turn ${enabled ? 'on' : 'off'} in ${env.name}`}
      description={
        enabled
          ? s.rules || s.targets
            ? `Contexts in ${env.name} go through the flag's targeting; anyone no rule or target matches gets ${s.serving || 'the default rule'}.`
            : `Everyone in ${env.name} gets ${s.serving || 'the default rule'} on the next evaluation.`
          : `Everyone in ${env.name} gets the off variation (${s.config.offVariation}) on the next evaluation. Turning a flag off never waits for approval.`
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={enabled ? 'primary' : 'danger'} loading={toggle.isPending} onClick={() => toggle.mutate()}>
            {note.scheduleAt ? 'Schedule' : approval ? 'Request approval' : enabled ? 'Turn on' : 'Turn off'}
          </Button>
        </>
      }
    >
      {approval && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-100">
          <GitPullRequestArrow className="mt-px size-3.5 shrink-0 text-amber-300" />
          {env.name} requires approval: someone else on the team reviews this before it applies.
        </div>
      )}
      <ChangeNoteFields value={note} onChange={setNote} approval={approval} />
    </Modal>
  );
}
