import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArchiveRestore, Eye, GitCompare, History, Rocket } from 'lucide-react';
import { useState } from 'react';
import { walkSteps, stepTitle, type RpaBot, type RpaDefinition, type RpaStep, type RpaVersion } from '@shared/rpa';
import { EmptyState, QueryState, SectionCard } from '../../../components/data';
import { Select } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Badge, Button } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { formatDateTime, relativeTime } from '../../../lib/format';
import { toast } from '../../../lib/toast';
import { rpaApi, useRpaVersions } from '../api';
import { stepIcon, stepSummary } from '../designer/meta';
import { DiffList } from './DiffList';

/** Published versions with notes, side-by-side comparison and one-click rollback. */
export function VersionsTab({ bot, onShowStep }: { bot: RpaBot; onShowStep: (stepId: string) => void }) {
  const versions = useRpaVersions(bot.id);
  return (
    <QueryState query={versions}>
      {(list) =>
        list.length === 0 ? (
          <EmptyState icon={<History />} title="Nothing published yet" description="Publish the draft to create version 1. Every publish is kept, so you can compare versions and roll back." />
        ) : (
          <VersionsBody bot={bot} versions={list} onShowStep={onShowStep} />
        )
      }
    </QueryState>
  );
}

function VersionsBody({ bot, versions, onShowStep }: { bot: RpaBot; versions: RpaVersion[]; onShowStep: (stepId: string) => void }) {
  const qc = useQueryClient();
  const canEdit = useCan('responder');
  const latest = versions[0]!.version;
  const [from, setFrom] = useState(String(versions[1]?.version ?? latest));
  const [to, setTo] = useState(bot.draftChanged ? 'draft' : String(latest));
  const [viewing, setViewing] = useState<number | null>(null);
  const [rolling, setRolling] = useState<number | null>(null);
  const diff = useQuery({
    queryKey: ['rpa', 'bot', bot.id, 'diff', from, to, bot.updatedAt, bot.publishedVersion],
    queryFn: () => rpaApi.diff(bot.id, from, to),
    enabled: from !== to,
  });
  const options = [{ value: 'draft', label: bot.draftChanged ? 'Draft (unpublished changes)' : 'Draft' }, ...versions.map((v) => ({ value: String(v.version), label: `Version ${v.version}` }))];

  const rollback = async (v: RpaVersion) => {
    const ok = await confirmDialog({
      title: `Roll back to version ${v.version}?`,
      message: `This publishes a copy of version ${v.version} as version ${latest + 1}. New runs use it right away; nothing is deleted, so you can roll forward again.${bot.draftChanged ? ' Your unpublished draft is kept as it is.' : ''}`,
      confirmLabel: `Publish version ${latest + 1}`,
    });
    if (!ok) return;
    setRolling(v.version);
    try {
      const updated = await rpaApi.rollback(bot.id, v.version);
      qc.setQueryData(['rpa', 'bot', bot.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(`Version ${v.version} is live again`, { description: `Published as version ${updated.publishedVersion}.` });
    } catch (err) {
      toast.error('Could not roll back', { description: errorMessage(err) });
    } finally {
      setRolling(null);
    }
  };

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <SectionCard title="Versions" description="Runs always record the version they used." icon={<History />} bodyClassName="p-0">
        <ul className="divide-y divide-zinc-800/80">
          {versions.map((v) => {
            const live = v.version === bot.publishedVersion;
            return (
              <li key={v.id} className={clsx('flex items-start gap-3 px-4 py-3', live && 'bg-emerald-500/[0.03]')}>
                <span
                  className={clsx(
                    'tabular mt-0.5 flex h-6 min-w-9 items-center justify-center rounded-md px-1.5 text-xs font-semibold ring-1',
                    live ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30' : 'bg-zinc-800/60 text-zinc-300 ring-zinc-700/70',
                  )}
                >
                  v{v.version}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={clsx('text-sm', v.note ? 'text-zinc-100' : 'text-zinc-500 italic')}>{v.note || 'No release note'}</span>
                    {live && (
                      <Badge tone="emerald" icon={<Rocket className="size-3" />}>
                        Live
                      </Badge>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-500">
                    <span title={formatDateTime(v.publishedAt)}>{relativeTime(v.publishedAt)}</span>
                    {v.publishedByName && <> by {v.publishedByName}</>} · {v.stepCount} {v.stepCount === 1 ? 'step' : 'steps'} · {v.runs} {v.runs === 1 ? 'run' : 'runs'}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button size="xs" variant="ghost" icon={<Eye className="size-3.5" />} onClick={() => setViewing(v.version)}>
                    View
                  </Button>
                  {v.version > 1 && (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<GitCompare className="size-3.5" />}
                      onClick={() => {
                        setFrom(String(versions.find((x) => x.version < v.version)?.version ?? v.version - 1));
                        setTo(String(v.version));
                      }}
                    >
                      Changes
                    </Button>
                  )}
                  {canEdit && !live && (
                    <Button size="xs" variant="ghost" icon={<ArchiveRestore className="size-3.5" />} loading={rolling === v.version} onClick={() => void rollback(v)}>
                      Roll back
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </SectionCard>

      <SectionCard
        title="Compare"
        icon={<GitCompare />}
        actions={
          <div className="flex items-center gap-1.5">
            <Select inputSize="sm" value={from} onChange={(e) => setFrom(e.target.value)} options={options} aria-label="From" />
            <span className="text-xs text-zinc-500">to</span>
            <Select inputSize="sm" value={to} onChange={(e) => setTo(e.target.value)} options={options} aria-label="To" />
          </div>
        }
      >
        {from === to ? (
          <p className="text-sm text-zinc-500">Pick two different versions.</p>
        ) : diff.isLoading ? (
          <p className="text-sm text-zinc-500">Comparing…</p>
        ) : diff.error ? (
          <p className="text-sm text-rose-300">{errorMessage(diff.error)}</p>
        ) : (
          <>
            <p className="mb-3 text-xs text-zinc-500">
              From <span className="text-zinc-300">{diff.data?.from}</span> to <span className="text-zinc-300">{diff.data?.to}</span>
            </p>
            <DiffList changes={diff.data?.changes ?? []} empty="These versions are identical." onStep={to === 'draft' ? onShowStep : undefined} />
          </>
        )}
      </SectionCard>

      {viewing !== null && <VersionModal botId={bot.id} version={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function VersionModal({ botId, version, onClose }: { botId: string; version: number; onClose: () => void }) {
  const detail = useQuery({ queryKey: ['rpa', 'bot', botId, 'version', version], queryFn: () => rpaApi.version(botId, version), staleTime: Infinity });
  return (
    <Modal open onClose={onClose} title={`Version ${version}`} description={detail.data?.note || undefined} icon={<History />} size="lg">
      <QueryState query={detail}>
        {(d) => (
          <div className="flex flex-col gap-4">
            <p className="text-xs text-zinc-500">
              Published {formatDateTime(d.publishedAt)}
              {d.publishedByName && <> by {d.publishedByName}</>}
            </p>
            <Outline definition={d.definition} />
          </div>
        )}
      </QueryState>
    </Modal>
  );
}

/** A read-only outline of a definition's steps. */
export function Outline({ definition }: { definition: RpaDefinition }) {
  const rows: Array<{ step: RpaStep; depth: number }> = [];
  walkSteps(definition.steps, ({ step, depth }) => rows.push({ step, depth }));
  if (!rows.length) return <p className="text-sm text-zinc-500">No steps.</p>;
  return (
    <ol className="flex max-h-[55vh] flex-col overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 py-1.5">
      {rows.map(({ step, depth }) => {
        const Icon = stepIcon(step.type);
        const summary = stepSummary(step);
        return (
          <li key={step.id} className={clsx('flex items-center gap-2 py-1 pr-3 text-[13px]', step.disabled && 'opacity-50')} style={{ paddingLeft: 12 + depth * 18 }}>
            <Icon className="size-3.5 shrink-0 text-zinc-500" />
            <span className="shrink-0 text-zinc-100">{stepTitle(step)}</span>
            {summary && <span className="min-w-0 truncate font-mono text-xs text-zinc-500">{summary}</span>}
          </li>
        );
      })}
    </ol>
  );
}
