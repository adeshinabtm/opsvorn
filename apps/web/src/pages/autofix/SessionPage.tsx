// One fix session: root cause with cited evidence, the patch and its validation, approval, the draft pull request and CI.
import { clsx } from 'clsx';
import {
  ArrowUpRight,
  Ban,
  Check,
  CircleAlert,
  CircleX,
  Cpu,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitPullRequestArrow,
  GitPullRequestDraft,
  History,
  Lightbulb,
  ListChecks,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Undo2,
  Wand2,
} from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import {
  AUTOFIX_PROBLEM_LABELS,
  AUTOFIX_SOURCE_LABELS,
  AUTOFIX_STEP_LABELS,
  AUTOFIX_STEPS,
  type AutofixConfidence,
  type AutofixRetryStep,
  type AutofixSession,
  type AutofixStep,
  type AutofixStepState,
} from '@shared/autofix';
import type { AiCitation, AiCitationKind } from '@shared/assistant';
import { CopyButton, CopyField, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { Field, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, buttonClass, Card, type BadgeTone } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { AnswerMarkdown } from '../assistant/markdown';
import { Markdown } from '../incidents/markdown';
import { AF_KEY, autofixApi, useAutofixSession } from './api';
import { DiffView } from './diff';
import { EvidencePanel, SmartLink } from './Evidence';
import {
  AutofixStatusBadge,
  Callout,
  CheckIcon,
  CiBadge,
  CiStateIcon,
  CI_STATE_LABELS,
  DiffStat,
  FixerBadge,
  formatDurationMs,
  shortSha,
  SourceBadge,
  StepStateIcon,
} from './parts';

const CONFIDENCE: Record<AutofixConfidence, { label: string; tone: BadgeTone }> = {
  high: { label: 'High confidence', tone: 'emerald' },
  medium: { label: 'Medium confidence', tone: 'amber' },
  low: { label: 'Low confidence', tone: 'rose' },
};

/** Turns the root cause's [E3] references into the assistant's numbered citation chips. */
function citeMarkdown(s: AutofixSession): { source: string; citations: AiCitation[] } {
  const items = s.evidence?.items ?? [];
  const citations: AiCitation[] = items.map((it) => ({
    ref: Number(it.id.slice(1)),
    kind: it.kind as unknown as AiCitationKind,
    title: it.title,
    url: it.url ?? '',
    tool: 'autofix',
  }));
  const source = (s.rootCause?.markdown ?? '').replace(/\[E(\d{1,3})\]/g, '[$1]');
  return { source, citations };
}

/** The latest state of each pipeline step, from the session's activity log. */
function stepStates(s: AutofixSession): Record<AutofixStep, AutofixStepState | 'pending'> {
  const out = Object.fromEntries(AUTOFIX_STEPS.map((k) => [k, 'pending'])) as Record<AutofixStep, AutofixStepState | 'pending'>;
  for (const e of s.steps) out[e.step] = e.state;
  if (s.status === 'running' || s.status === 'opening') out[s.step] = 'started';
  if (s.status === 'awaiting_approval') out.approval = 'info';
  return out;
}

function Stepper({ s }: { s: AutofixSession }) {
  const states = stepStates(s);
  return (
    <Card className="mb-5 overflow-x-auto px-4 py-3">
      <ol className="flex min-w-max items-center gap-1">
        {AUTOFIX_STEPS.map((step, i) => {
          const st = states[step];
          const current = s.step === step && !['merged', 'closed'].includes(s.status);
          return (
            <li key={step} className="flex items-center gap-1">
              {i > 0 && <span className={clsx('mx-1 h-px w-6', st === 'pending' ? 'bg-zinc-800' : 'bg-zinc-600')} />}
              <span
                className={clsx(
                  'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs',
                  current ? 'bg-zinc-800/80 text-zinc-100 ring-1 ring-zinc-700' : st === 'pending' ? 'text-zinc-600' : 'text-zinc-300',
                )}
              >
                <StepStateIcon state={st} className="size-3.5" />
                {AUTOFIX_STEP_LABELS[step]}
              </span>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

function RejectModal({ s, onClose }: { s: AutofixSession; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const reject = useAction(() => autofixApi.reject(s.id, reason.trim()), { invalidate: [AF_KEY], success: 'Patch rejected', onSuccess: onClose });
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Ban />}
      title="Reject this patch?"
      description="No pull request opens. You can retry the session later."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={reject.isPending} onClick={() => reject.mutate()}>
            Reject patch
          </Button>
        </>
      }
    >
      <Field label="Reason" hint="Optional. Recorded in the session's activity.">
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="The guard hides a real bug upstream" maxLength={1000} />
      </Field>
    </Modal>
  );
}

function HeaderActions({ s, onReject }: { s: AutofixSession; onReject: () => void }) {
  const inv = { invalidate: [AF_KEY] };
  const approve = useAction(() => autofixApi.approve(s.id), { ...inv, success: 'Approved: opening the draft pull request' });
  const retry = useAction((step: AutofixRetryStep) => autofixApi.retry(s.id, step), { ...inv, success: (_d, step) => `Retrying from ${AUTOFIX_STEP_LABELS[step].toLowerCase()}` });
  const refresh = useAction(() => autofixApi.refresh(s.id), { ...inv, success: 'Pull request and CI checked' });
  const canContinue = s.actions.retry.includes('pull_request') && !s.blockedReason && s.status !== 'awaiting_approval';
  const retries = s.actions.retry.filter((r) => r !== 'pull_request' || !canContinue);

  const onApprove = async () => {
    const ok = await confirmDialog({
      title: 'Approve and open a draft pull request?',
      message: `Opsvorn pushes a branch to ${s.repo ?? 'the repository'} and opens a draft pull request with this patch (+${s.additions ?? 0} −${s.deletions ?? 0}). Nothing is merged.`,
      confirmLabel: 'Approve',
    });
    if (ok) approve.mutate();
  };

  return (
    <>
      {s.prUrl && (
        <a href={s.prUrl} target="_blank" rel="noreferrer noopener" className={buttonClass('secondary', 'md')}>
          <GitPullRequestArrow className="size-4" />
          Pull request #{s.prNumber}
          <ExternalLink className="size-3.5 text-zinc-500" />
        </a>
      )}
      {s.actions.refresh && (
        <Button icon={<RefreshCw />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
          Check now
        </Button>
      )}
      {retries.length > 0 && (
        <Menu
          trigger={({ toggle }) => (
            <Button icon={<RotateCcw />} loading={retry.isPending} onClick={toggle}>
              Retry
            </Button>
          )}
          header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-medium text-zinc-500">Run again from</div>}
          items={retries.map((step) => ({ label: AUTOFIX_STEP_LABELS[step], onClick: () => retry.mutate(step) }))}
        />
      )}
      {canContinue && (
        <Button icon={<GitPullRequestDraft />} loading={retry.isPending} onClick={() => retry.mutate('pull_request')}>
          Continue to pull request
        </Button>
      )}
      {s.actions.reject && (
        <Button variant="ghost" icon={<Ban />} onClick={onReject}>
          Reject
        </Button>
      )}
      {s.actions.approve && (
        <Button variant="primary" icon={<Check />} loading={approve.isPending} onClick={() => void onApprove()}>
          Approve and open pull request
        </Button>
      )}
    </>
  );
}

function Banners({ s }: { s: AutofixSession }) {
  const pr = s.pullRequest;
  return (
    <div className="mb-5 space-y-2 empty:hidden">
      {s.status === 'awaiting_approval' && !s.blockedReason && !s.actions.approve && (
        <Callout tone="amber" icon={<ShieldCheck />} title="Waiting for approval">
          A person with the role the autofix policy names approves the patch before its draft pull request opens.
        </Callout>
      )}
      {s.blockedReason && (
        <Callout tone="amber" icon={<CircleAlert />} title="No pull request can open yet">
          {s.blockedReason}
        </Callout>
      )}
      {s.status === 'failed' && s.error && (
        <Callout tone="rose" icon={<CircleX />} title="The session failed">
          {s.error}
          {s.actions.retry.length > 0 && ' Fix the cause, then retry it.'}
        </Callout>
      )}
      {s.status === 'suggested' && !s.patch && (
        <Callout tone="violet" icon={<Lightbulb />} title="Suggestion only">
          Opsvorn could not write a patch it is confident in. The root cause and suggestion below are for a person to act on.
        </Callout>
      )}
      {pr?.revertedAt && (
        <Callout tone="amber" icon={<Undo2 />} title="The fix was reverted">
          {pr.revertSha ? (
            <>
              Commit <span className="font-mono">{shortSha(pr.revertSha)}</span> on {pr.base} reverted the merged fix <RelativeTime value={pr.revertedAt} />.
            </>
          ) : (
            <>
              The merged fix was reverted <RelativeTime value={pr.revertedAt} />.
            </>
          )}
        </Callout>
      )}
    </div>
  );
}

function RootCauseCard({ s }: { s: AutofixSession }) {
  const rc = s.rootCause;
  const cited = useMemo(() => citeMarkdown(s), [s]);
  if (!rc)
    return (
      <SectionCard title="Root cause" icon={<Lightbulb />}>
        <EmptyState compact icon={<Lightbulb />} title={s.status === 'running' ? 'Working out the root cause…' : 'No root cause yet'} />
      </SectionCard>
    );
  const conf = CONFIDENCE[rc.confidence];
  return (
    <SectionCard
      title="Root cause"
      icon={<Lightbulb />}
      actions={
        <div className="flex items-center gap-1.5">
          <Badge tone={conf.tone}>{conf.label}</Badge>
          <Badge tone={rc.via === 'model' ? 'violet' : 'sky'} icon={rc.via === 'model' ? <Cpu /> : <Wand2 />} title={rc.via === 'model' ? 'Explained by the AI model' : 'Explained without a model'}>
            {rc.via === 'model' ? (s.provider?.name ?? 'AI model') : 'Offline analysis'}
          </Badge>
        </div>
      }
    >
      <p className="mb-3 text-[14px] leading-relaxed font-medium text-zinc-100">{rc.summary}</p>
      <AnswerMarkdown source={cited.source} citations={cited.citations} />
      {rc.suggestion && (
        <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
          <div className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">What to change</div>
          <Markdown source={rc.suggestion} />
        </div>
      )}
    </SectionCard>
  );
}

function PatchCard({ s }: { s: AutofixSession }) {
  const p = s.patch;
  if (!p) return null;
  return (
    <SectionCard
      title="Patch"
      icon={<FileDiff />}
      description={p.summary}
      actions={
        <div className="flex items-center gap-2">
          <FixerBadge fixer={p.fixer} />
          <DiffStat additions={p.additions} deletions={p.deletions} />
          <CopyButton text={p.diff} label="Copy diff" />
        </div>
      }
    >
      {p.notes.length > 0 && (
        <ul className="mb-3 list-disc space-y-0.5 pl-5 text-xs text-zinc-400">
          {p.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      <DiffView diff={p.diff} />
      {p.tests && (
        <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
          <div className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">How to verify</div>
          <Markdown source={p.tests} />
        </div>
      )}
    </SectionCard>
  );
}

function ValidationCard({ s }: { s: AutofixSession }) {
  const v = s.validation;
  if (!v) return null;
  return (
    <SectionCard
      title="Validation"
      icon={<ListChecks />}
      actions={v.ok ? <Badge tone="emerald">Passed</Badge> : <Badge tone="rose">Failed</Badge>}
      bodyClassName="p-0"
    >
      <ul className="divide-y divide-zinc-800/70">
        {v.checks.map((c) => (
          <li key={c.id} className="flex items-start gap-2.5 px-4 py-2">
            <CheckIcon status={c.status} className="mt-px" />
            <div className="min-w-0">
              <div className="text-[13px] text-zinc-200">{c.label}</div>
              {c.detail && <div className="text-xs break-words text-zinc-500">{c.detail}</div>}
            </div>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function PullRequestCard({ s }: { s: AutofixSession }) {
  const pr = s.pullRequest;
  if (!pr) return null;
  const stateTone: Record<typeof pr.state, BadgeTone> = { open: 'accent', merged: 'emerald', closed: 'neutral' };
  return (
    <SectionCard
      title={pr.provider === 'gitlab' ? 'Merge request' : 'Pull request'}
      icon={<GitPullRequestArrow />}
      actions={
        <div className="flex items-center gap-1.5">
          {pr.draft && pr.state === 'open' && <Badge tone="neutral">Draft</Badge>}
          <Badge tone={stateTone[pr.state]}>{pr.state === 'open' ? 'Open' : pr.state === 'merged' ? 'Merged' : 'Closed'}</Badge>
        </div>
      }
    >
      <a href={pr.url} target="_blank" rel="noreferrer noopener" className="group mb-3 block">
        <div className="text-[13px] font-medium text-zinc-100 group-hover:underline">
          {pr.title} <span className="font-mono text-zinc-500">{pr.provider === 'gitlab' ? '!' : '#'}{pr.number}</span>
        </div>
        <div className="mt-0.5 inline-flex items-center gap-1 text-xs text-zinc-500">
          {pr.repo} <ArrowUpRight className="size-3" />
        </div>
      </a>
      <DescriptionList
        className="text-xs"
        items={[
          [
            'Branch',
            <span className="flex min-w-0 items-center gap-1 font-mono" title={`${pr.branch} → ${pr.base}`}>
              <GitBranch className="size-3 shrink-0 text-zinc-500" />
              <span className="min-w-0 truncate">{pr.branch}</span>
              <span className="shrink-0 text-zinc-600">→</span>
              <span className="shrink-0">{pr.base}</span>
            </span>,
          ],
          pr.headSha && ['Head', <span className="font-mono">{shortSha(pr.headSha)}</span>],
          ['Opened', <RelativeTime value={pr.openedAt} />],
          pr.mergedAt && ['Merged', <RelativeTime value={pr.mergedAt} />],
          pr.mergeSha && ['Merge commit', <span className="font-mono">{shortSha(pr.mergeSha)}</span>],
          pr.closedAt && !pr.mergedAt && ['Closed', <RelativeTime value={pr.closedAt} />],
          pr.revertedAt && ['Reverted', <span className="text-orange-300">{formatDateTime(pr.revertedAt)}</span>],
        ]}
      />
    </SectionCard>
  );
}

function CiCard({ s }: { s: AutofixSession }) {
  const ci = s.ci;
  if (!ci) return null;
  return (
    <SectionCard
      title="CI"
      icon={<ShieldCheck />}
      actions={<CiBadge state={ci.state} />}
      description={ci.checkedAt ? <>Checked <RelativeTime value={ci.checkedAt} /></> : undefined}
      bodyClassName={ci.checks.length ? 'p-0' : undefined}
    >
      {ci.checks.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {ci.checks.map((c, i) => (
            <li key={`${c.name}-${i}`} className="flex items-center gap-2 px-4 py-2 text-[13px]">
              <CiStateIcon state={c.state} />
              {c.url ? (
                <SmartLink href={c.url} className="min-w-0 flex-1 truncate text-zinc-200 hover:underline">
                  {c.name}
                </SmartLink>
              ) : (
                <span className="min-w-0 flex-1 truncate text-zinc-200">{c.name}</span>
              )}
              <span className="text-[11px] text-zinc-500">{CI_STATE_LABELS[c.state]}</span>
              {c.source === 'devtools' && <Badge tone="slate">CI visibility</Badge>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-zinc-500">{ci.state === 'none' ? 'No checks reported for the pull request yet.' : CI_STATE_LABELS[ci.state]}</p>
      )}
    </SectionCard>
  );
}

function DetailsCard({ s }: { s: AutofixSession }) {
  return (
    <SectionCard title="Details" icon={<ScrollText />}>
      <DescriptionList
        className="text-xs"
        items={[
          ['Source', s.evidence?.sourceUrl ? <SmartLink href={s.evidence.sourceUrl} className="text-accent-300 hover:underline">{AUTOFIX_SOURCE_LABELS[s.source]}</SmartLink> : AUTOFIX_SOURCE_LABELS[s.source]],
          s.sourceRef && ['Reference', <span className="font-mono break-all">{s.sourceRef}</span>],
          ['Problem', AUTOFIX_PROBLEM_LABELS[s.problem]],
          s.service && ['Service', <span className="font-mono">{s.service}</span>],
          s.env && ['Environment', <span className="font-mono">{s.env}</span>],
          s.repo && ['Repository', <span className="font-mono break-all">{s.repo}</span>],
          s.baseRef && ['Base', <span className="font-mono">{shortSha(s.baseRef)}</span>],
          s.connection && ['Connection', connectionLabel(s.connection)],
          s.provider && ['Model', `${s.provider.name}${s.provider.model ? ` · ${s.provider.model}` : ''}`],
          s.approvedBy && ['Approved', <>{s.approvedBy.name} · <RelativeTime value={s.approvedAt} /></>],
          s.incidentId && ['Incident', <SmartLink href={`/incidents/${s.incidentId}`} className="text-accent-300 hover:underline">Open incident</SmartLink>],
          ['Started', <>{s.createdBy ? `${s.createdBy.name} · ` : ''}<RelativeTime value={s.createdAt} /></>],
          s.attempts > 1 && ['Attempts', String(s.attempts)],
          ['Session', <CopyField value={s.id} />],
        ]}
      />
    </SectionCard>
  );
}

function ActivityCard({ s }: { s: AutofixSession }) {
  const steps = [...s.steps].reverse();
  return (
    <SectionCard title="Activity" icon={<History />} bodyClassName="p-0">
      {steps.length ? (
        <ol className="max-h-[32rem] divide-y divide-zinc-800/60 overflow-y-auto">
          {steps.map((e) => (
            <li key={e.id} className="flex items-start gap-2.5 px-4 py-2">
              <StepStateIcon state={e.state} className="mt-px size-3.5" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                  <span className="font-medium text-zinc-400">{AUTOFIX_STEP_LABELS[e.step]}</span>
                  {e.durationMs !== null && <span>{formatDurationMs(e.durationMs)}</span>}
                  <span className="ml-auto shrink-0">
                    <RelativeTime value={e.at} />
                  </span>
                </div>
                <div className="text-xs break-words text-zinc-300">{e.message}</div>
                {e.actor && <div className="text-[11px] text-zinc-600">by {e.actor}</div>}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="px-4 py-3 text-xs text-zinc-500">Nothing yet.</p>
      )}
    </SectionCard>
  );
}

// Each item carries the "·" before it and the row is shifted left inside a clipped box, so the separator of whichever item starts a line is hidden.
function MetaList({ items }: { items: ReactNode[] }) {
  return (
    <div className="min-w-0 overflow-hidden">
      <div className="-ml-4 flex flex-wrap items-center gap-y-2">
        {items.filter(Boolean).map((item, i) => (
          <span key={i} className="inline-flex min-w-0 items-center">
            <span aria-hidden className="w-4 shrink-0 text-center text-zinc-700">
              ·
            </span>
            {item}
          </span>
        ))}
      </div>
    </div>
  );
}

function connectionLabel(c: NonNullable<AutofixSession['connection']>) {
  const provider = c.provider === 'gitlab' ? 'GitLab' : 'GitHub';
  return c.name.toLowerCase().includes(provider.toLowerCase()) ? c.name : `${c.name} (${provider})`;
}

function SessionView({ s }: { s: AutofixSession }) {
  useDocumentTitle(`${s.title} · Autofix`);
  const [rejecting, setRejecting] = useState(false);
  return (
    <div>
      <PageHeader
        back={{ to: '/autofix', label: 'Autofix' }}
        icon={<Wand2 />}
        title={s.title}
        meta={
          <>
            <AutofixStatusBadge status={s.status} reverted={Boolean(s.pullRequest?.revertedAt)} />
            <SourceBadge source={s.source} />
            {s.fixer && <FixerBadge fixer={s.fixer} />}
            <MetaList
              items={[
                s.service && <span className="font-mono">{s.service}</span>,
                s.repo && <span className="font-mono">{s.repo}</span>,
                <span>
                  Started <RelativeTime value={s.createdAt} />
                  {s.createdBy && ` by ${s.createdBy.name}`}
                </span>,
              ]}
            />
          </>
        }
        actions={<HeaderActions s={s} onReject={() => setRejecting(true)} />}
      />
      <Stepper s={s} />
      <Banners s={s} />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,360px)]">
        <div className="min-w-0 space-y-5">
          <RootCauseCard s={s} />
          <PatchCard s={s} />
          <SectionCard title="Evidence" icon={<ScrollText />}>
            {s.evidence ? (
              <EvidencePanel e={s.evidence} />
            ) : (
              <EmptyState compact icon={<ScrollText />} title={s.status === 'running' ? 'Gathering evidence…' : 'No evidence was gathered'} />
            )}
          </SectionCard>
        </div>
        <div className="min-w-0 space-y-5">
          <PullRequestCard s={s} />
          <CiCard s={s} />
          <ValidationCard s={s} />
          <DetailsCard s={s} />
          <ActivityCard s={s} />
        </div>
      </div>
      {rejecting && <RejectModal s={s} onClose={() => setRejecting(false)} />}
    </div>
  );
}

export default function SessionPage() {
  const { id } = useParams();
  const q = useAutofixSession(id);
  return <QueryState query={q}>{(s) => <SessionView s={s} />}</QueryState>;
}
