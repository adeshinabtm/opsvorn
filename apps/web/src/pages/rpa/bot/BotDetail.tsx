import { useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  Copy,
  Download,
  EllipsisVertical,
  GitBranch,
  HeartPulse,
  Hourglass,
  Paperclip,
  Play,
  Rocket,
  Settings2,
  Trash2,
  Users,
  Workflow,
  Zap,
} from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { RpaBot } from '@shared/rpa';
import { PageHeader, QueryState, SectionCard, Tabs } from '../../../components/data';
import { Toggle } from '../../../components/form';
import { Menu, type MenuItem } from '../../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { relativeTime } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { botExportUrl, rpaApi, useRpaBot } from '../api';
import { Designer } from '../designer/Designer';
import { BotIcon, BotKindBadge, RpaNav, RunStatusBadge, formatRate, formatRunMs, successTone } from '../parts';
import { RunHistory } from '../RunHistory';
import { AssetsTab } from './AssetsTab';
import { HealthTab } from './HealthTab';
import { PublishModal } from './PublishModal';
import { RunBotModal } from './RunBotModal';
import { SettingsTab } from './SettingsTab';
import { TriggersTab } from './TriggersTab';
import { VersionsTab } from './VersionsTab';

const TABS = ['designer', 'runs', 'health', 'versions', 'triggers', 'settings', 'assets'] as const;
type BotTab = (typeof TABS)[number];

export default function BotDetail() {
  const { id } = useParams<{ id: string }>();
  const bot = useRpaBot(id);
  useDocumentTitle(bot.data?.name ? `${bot.data.name} · RPA bots` : 'RPA bot');
  return <QueryState query={bot}>{(b) => <BotPage key={b.id} bot={b} />}</QueryState>;
}

function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function BotPage({ bot }: { bot: RpaBot }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab') as BotTab | null;
  const tab: BotTab = requested && TABS.includes(requested) ? requested : bot.publishedVersion === null ? 'designer' : 'runs';
  const setTab = (t: BotTab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.set('tab', t);
        next.delete('step');
        return next;
      },
      { replace: true },
    );

  const [designerMounted, setDesignerMounted] = useState(tab === 'designer');
  if (tab === 'designer' && !designerMounted) setDesignerMounted(true);
  const [dirty, setDirty] = useState(false);
  const saveRef = useRef<(() => Promise<boolean>) | null>(null);
  const [focus, setFocus] = useState<{ stepId: string | null; nonce: number } | null>(() => {
    const step = params.get('step');
    return step ? { stepId: step, nonce: 1 } : null;
  });
  const showStep = (stepId: string | null) => {
    setTab('designer');
    setFocus((f) => ({ stepId, nonce: (f?.nonce ?? 0) + 1 }));
  };

  const [running, setRunning] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [toggling, setToggling] = useState(false);

  const openPublish = async () => {
    if (dirty && saveRef.current) {
      setPreparing(true);
      const ok = await saveRef.current();
      setPreparing(false);
      if (!ok) return;
    }
    setPublishing(true);
  };

  const setEnabled = async (enabled: boolean) => {
    setToggling(true);
    try {
      const updated = await rpaApi.updateBot(bot.id, { enabled });
      qc.setQueryData(['rpa', 'bot', bot.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
      void qc.invalidateQueries({ queryKey: ['rpa', 'overview'] });
      toast.success(enabled ? 'Bot enabled' : 'Bot disabled', { description: enabled ? undefined : 'Its triggers stop firing and it cannot be run until you enable it again.' });
    } catch (err) {
      toast.error('Could not change the bot', { description: errorMessage(err) });
    } finally {
      setToggling(false);
    }
  };

  const clone = async () => {
    try {
      const copy = await rpaApi.cloneBot(bot.id);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
      toast.success('Bot cloned', { description: 'The copy starts as an unpublished draft without triggers.' });
      navigate(`/rpa/bots/${copy.id}?tab=designer`);
    } catch (err) {
      toast.error('Could not clone the bot', { description: errorMessage(err) });
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${bot.name}?`,
      message: 'Its versions, triggers, run history, screenshots and files are deleted. Webhook URLs stop working. This cannot be undone.',
      confirmLabel: 'Delete bot',
      danger: true,
      typeToConfirm: bot.name,
    });
    if (!ok) return;
    try {
      await rpaApi.deleteBot(bot.id);
      qc.removeQueries({ queryKey: ['rpa', 'bot', bot.id] });
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success('Bot deleted');
      navigate('/rpa/bots');
    } catch (err) {
      toast.error('Could not delete the bot', { description: errorMessage(err) });
    }
  };

  const published = bot.publishedVersion !== null;
  const changes = bot.draftChanged || dirty;
  const menu: MenuItem[] = [
    { label: 'Export published version', icon: <Download />, disabled: !published, onClick: () => download(botExportUrl(bot.id, 'published')) },
    { label: 'Export draft', icon: <Download />, onClick: () => download(botExportUrl(bot.id, 'draft')) },
    ...(canEdit
      ? ([
          { label: 'Clone', icon: <Copy />, onClick: () => void clone() },
          'divider',
          { label: 'Delete bot', icon: <Trash2 />, danger: true, onClick: () => void remove() },
        ] as MenuItem[])
      : []),
  ];

  const errors = bot.issues.filter((i) => i.level === 'error').length;
  const runDisabledReason = !published ? 'Publish the bot first' : !bot.enabled ? 'Enable the bot first' : undefined;

  return (
    <div>
      <PageHeader
        back={{ to: '/rpa/bots', label: 'Bots' }}
        icon={<BotIcon bot={bot} className="size-9" />}
        title={bot.name}
        description={bot.description || undefined}
        meta={
          <>
            <BotKindBadge kind={bot.kind} />
            {published ? (
              <Badge tone="emerald" icon={<Rocket />} title="The version that triggers and manual runs use">
                v{bot.publishedVersion} live
              </Badge>
            ) : (
              <Badge tone="amber" title="Publish the bot to run it outside the designer">
                Not published
              </Badge>
            )}
            {published && changes && (
              <Badge tone="sky" title="The draft differs from the published version">
                Unpublished changes
              </Badge>
            )}
            {!bot.enabled && <Badge tone="slate">Disabled</Badge>}
            {bot.serviceId && bot.serviceName && (
              <Link to={`/services/${bot.serviceId}`} title="Failures page this service's on-call">
                <Badge tone="violet">{bot.serviceName}</Badge>
              </Link>
            )}
            {bot.ownerTeam && (
              <Badge tone="neutral" icon={<Users />}>
                {bot.ownerTeam}
              </Badge>
            )}
            {bot.tags.slice(0, 6).map((t) => (
              <Badge key={t} tone="accent">
                {t}
              </Badge>
            ))}
          </>
        }
        actions={
          <>
            {canEdit && <Toggle checked={bot.enabled} onChange={(v) => void setEnabled(v)} disabled={toggling} label="Enabled" size="sm" className="mr-1" />}
            {canEdit && (
              <Button icon={<Play />} onClick={() => setRunning(true)} disabled={Boolean(runDisabledReason)} title={runDisabledReason ?? 'Start a run of the published version'}>
                Run now
              </Button>
            )}
            {canEdit && (
              <Button
                variant={changes || !published ? 'primary' : 'secondary'}
                icon={<Rocket />}
                loading={preparing}
                disabled={published && !changes}
                onClick={() => void openPublish()}
                title={published && !changes ? 'The draft matches the published version' : errors ? `Fix ${errors} error${errors === 1 ? '' : 's'} first` : 'Review the changes and publish a new version'}
              >
                {published && !changes ? 'Published' : 'Publish'}
              </Button>
            )}
            <Menu
              items={menu}
              trigger={({ toggle }) => (
                <IconButton label="More actions" variant="secondary" onClick={toggle}>
                  <EllipsisVertical />
                </IconButton>
              )}
            />
          </>
        }
      />
      <RpaNav />

      {tab !== 'designer' && <Facts bot={bot} />}

      <Tabs<BotTab>
        className="mb-4"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'designer', label: dirty ? 'Designer •' : 'Designer', icon: <Workflow />, count: errors || null },
          { value: 'runs', label: 'Runs', icon: <Play />, count: bot.stats.runs || null },
          { value: 'health', label: 'Health', icon: <HeartPulse /> },
          { value: 'versions', label: 'Versions', icon: <GitBranch />, count: bot.publishedVersion },
          { value: 'triggers', label: 'Triggers', icon: <Zap />, count: bot.triggers.length || null },
          { value: 'settings', label: 'Settings', icon: <Settings2 /> },
          { value: 'assets', label: 'Assets', icon: <Paperclip /> },
        ]}
      />

      {designerMounted && (
        <div hidden={tab !== 'designer'}>
          <Designer bot={bot} active={tab === 'designer'} onDirtyChange={setDirty} saveRef={saveRef} focus={focus} />
        </div>
      )}
      {tab === 'runs' && <RunsTab bot={bot} onRun={() => setRunning(true)} canRun={canEdit && !runDisabledReason} />}
      {tab === 'health' && <HealthTab bot={bot} onShowStep={showStep} onOpenSettings={() => setTab('settings')} />}
      {tab === 'versions' && <VersionsTab bot={bot} onShowStep={showStep} />}
      {tab === 'triggers' && <TriggersTab bot={bot} />}
      {tab === 'settings' && <SettingsTab bot={bot} />}
      {tab === 'assets' && <AssetsTab bot={bot} />}

      <RunBotModal bot={bot} open={running} onClose={() => setRunning(false)} />
      <PublishModal
        bot={bot}
        open={publishing}
        onClose={() => setPublishing(false)}
        onShowStep={(stepId) => {
          setPublishing(false);
          showStep(stepId);
        }}
      />
    </div>
  );
}

/** One line of the facts people look for first: how the last run went and what happens next. */
function Facts({ bot }: { bot: RpaBot }) {
  const items: Array<{ label: string; value: ReactNode }> = [
    {
      label: 'Last run',
      value: bot.lastRun ? (
        <Link to={`/rpa/runs/${bot.lastRun.id}`} className="flex items-center gap-2 hover:opacity-80">
          <RunStatusBadge status={bot.lastRun.status} />
          <span className="text-zinc-400">{relativeTime(bot.lastRun.at)}</span>
        </Link>
      ) : (
        <span className="text-zinc-500">Never</span>
      ),
    },
    {
      label: 'Success · 14 days',
      value: <span className={successTone(bot.stats.successRate)}>{formatRate(bot.stats.successRate)}</span>,
    },
    { label: 'Typical duration', value: <span className="text-zinc-200">{formatRunMs(bot.stats.p50Ms)}</span> },
    {
      label: 'Next scheduled run',
      value: bot.nextRunAt ? (
        <span className="flex items-center gap-1.5 text-zinc-200" title={bot.nextRunAt}>
          <CalendarClock className="size-3.5 text-zinc-500" />
          {relativeTime(bot.nextRunAt)}
        </span>
      ) : (
        <span className="text-zinc-500">None</span>
      ),
    },
    {
      label: 'Now',
      value:
        bot.running || bot.queued ? (
          <span className="text-sky-300">
            {bot.running} running{bot.queued ? `, ${bot.queued} queued` : ''}
          </span>
        ) : (
          <span className="text-zinc-500">Idle</span>
        ),
    },
  ];
  return (
    <Card className="mb-4 grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-3 sm:grid-cols-3 lg:grid-cols-5">
      {items.map((i) => (
        <div key={i.label} className="min-w-0">
          <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{i.label}</div>
          <div className="mt-1 flex min-h-6 items-center text-sm tabular-nums">{i.value}</div>
        </div>
      ))}
    </Card>
  );
}

function RunsTab({ bot, onRun, canRun }: { bot: RpaBot; onRun: () => void; canRun: boolean }) {
  const [debug, setDebug] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      {bot.pendingApprovals > 0 && (
        <Card className="flex flex-wrap items-center gap-3 border-amber-500/30 bg-amber-500/[0.06] px-4 py-3">
          <Hourglass className="size-4 text-amber-300" />
          <span className="text-sm text-amber-100">
            {bot.pendingApprovals === 1 ? 'A run is' : `${bot.pendingApprovals} runs are`} waiting for an approval.
          </span>
          <ButtonLink to={`/rpa/approvals?botId=${bot.id}`} size="sm" variant="secondary" className="ml-auto">
            Review
          </ButtonLink>
        </Card>
      )}
      <SectionCard
        title="Run history"
        description="Every run of this bot, newest first. Open a run for its steps, screenshots, logs and trace."
        actions={<Toggle checked={debug} onChange={setDebug} label="Show designer test runs" size="sm" />}
        bodyClassName="p-0"
      >
        <RunHistory
          query={{ botId: bot.id, includeDebug: debug }}
          empty={
            <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
              <p className="text-sm text-zinc-400">{bot.publishedVersion === null ? 'Publish the bot, then run it or add a trigger.' : 'No runs yet.'}</p>
              {canRun && (
                <Button size="sm" variant="primary" icon={<Play />} onClick={onRun}>
                  Run now
                </Button>
              )}
            </div>
          }
        />
      </SectionCard>
    </div>
  );
}
