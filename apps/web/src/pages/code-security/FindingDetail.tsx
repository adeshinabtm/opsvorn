import { IGNORE_REASON_LABELS, LANGUAGE_LABELS, cweName, owaspLabel, type CodeFindingDetail, type FindingEvent, type FlowStep, type SecretInfo } from '@shared/codesec';
import { clsx } from 'clsx';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  CircleCheck,
  CirclePlus,
  Eye,
  EyeOff,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  KeyRound,
  MessageSquare,
  RotateCcw,
  Route,
  ShieldAlert,
  Siren,
  TimerReset,
  Undo2,
  UserRound,
  Wand2,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { CodeBlock, CopyButton, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Textarea } from '../../components/form';
import { Badge, Button, Card, ExternalA, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDate, formatDateTime, formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { useAddComment, useCodeFinding, useUpdateFinding } from './api';
import { AssignPopover, IgnoreModal, SeverityMenu, type ManualIgnoreReason } from './triage';
import { CodeSecHeader, CodeSeverityBadge, CweChips, FindingStateBadge, MetaChip, PathLine, ProductionBadge, SlaCell, ToolBadge, formatRequests, isActive, shortSha } from './util';

export const FLOW_META: Record<FlowStep['kind'], { label: string; tone: BadgeTone; dot: string; text: string }> = {
  source: { label: 'Source', tone: 'sky', dot: 'bg-sky-400', text: 'text-sky-300' },
  step: { label: 'Step', tone: 'neutral', dot: 'bg-zinc-400', text: 'text-zinc-300' },
  call: { label: 'Call', tone: 'violet', dot: 'bg-violet-400', text: 'text-violet-300' },
  sanitizer: { label: 'Unapplied check', tone: 'amber', dot: 'bg-amber-400', text: 'text-amber-300' },
  sink: { label: 'Sink', tone: 'rose', dot: 'bg-rose-500', text: 'text-rose-300' },
};

const EVENT_META: Record<FindingEvent['kind'], { icon: LucideIcon; tone: string; label: string }> = {
  created: { icon: CirclePlus, tone: 'text-accent-300', label: 'found this' },
  seen: { icon: Eye, tone: 'text-zinc-500', label: 'saw this again' },
  fixed: { icon: CircleCheck, tone: 'text-emerald-400', label: 'marked this fixed' },
  reopened: { icon: RotateCcw, tone: 'text-rose-400', label: 'reopened this' },
  ignored: { icon: EyeOff, tone: 'text-zinc-400', label: 'ignored this' },
  unignored: { icon: Undo2, tone: 'text-amber-300', label: 'restored this' },
  assigned: { icon: UserRound, tone: 'text-sky-300', label: 'changed the assignee' },
  comment: { icon: MessageSquare, tone: 'text-zinc-300', label: 'commented' },
  severity: { icon: Gauge, tone: 'text-orange-300', label: 'changed the severity' },
  alerted: { icon: Siren, tone: 'text-rose-400', label: 'raised an alert' },
  expired: { icon: TimerReset, tone: 'text-amber-300', label: 'ended the ignore period' },
};

export const VALIDATION_LABELS: Record<SecretInfo['validation'], string> = {
  checksum: 'Checksum verified',
  format: 'Structure decoded',
  pair: 'Key and secret pair',
  entropy: 'High entropy',
  pattern: 'Pattern match',
};

export default function FindingDetail() {
  const { id } = useParams();
  const q = useCodeFinding(id);
  useDocumentTitle(q.data ? `${q.data.title} · Code security` : 'Finding · Code security');
  if (q.isLoading)
    return (
      <>
        <CodeSecHeader tab="findings" />
        <LoadingState />
      </>
    );
  if (q.error && (q.error as { status?: number }).status === 404) return <NotFound />;
  if (q.error || !q.data)
    return (
      <>
        <CodeSecHeader tab="findings" />
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  return <FindingBody f={q.data} />;
}

function FindingBody({ f }: { f: CodeFindingDetail }) {
  const canTriage = useCan('responder');
  const update = useUpdateFinding(f.id);
  const [ignoring, setIgnoring] = useState<ManualIgnoreReason | null>(null);
  const manual = typeof f.meta.manualSeverity === 'string';
  const location = `${f.path}:${f.line}`;
  return (
    <>
      <CodeSecHeader tab="findings" />
      <Link to="/code-security/findings" className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
        <ArrowLeft className="size-3.5" />
        Findings
      </Link>
      <div className="mb-5 flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <CodeSeverityBadge severity={f.severity} />
            <FindingStateBadge state={f.state} />
            {f.kind === 'secret' && (
              <Badge tone="amber" icon={<KeyRound />}>
                Secret
              </Badge>
            )}
            <ProductionBadge production={f.production} />
            <ToolBadge tool={f.tool} />
            {f.reducedFidelity && (
              <Badge tone="slate" title="Found by the fallback engine (TypeScript was unavailable). Results may be less precise.">
                Reduced fidelity
              </Badge>
            )}
          </div>
          <h2 className="mt-2 text-xl font-semibold tracking-tight text-zinc-50">{f.title}</h2>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Link to={`/code-security/repos/${f.repoId}`} className="hover:opacity-80">
              <MetaChip label="repo">{f.repo}</MetaChip>
            </Link>
            <MetaChip label="branch">{f.branch}</MetaChip>
            <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 py-0.5 pr-0.5 pl-1.5">
              <PathLine path={f.path} line={f.line} className="text-[11px]" />
              <CopyButton text={location} size="xs" />
            </span>
            <CweChips cwe={f.cwe} max={4} />
            {f.owasp && <span className="text-[11px] text-zinc-500">{owaspLabel(f.owasp)}</span>}
          </div>
        </div>
        {canTriage && (
          <div className="flex flex-wrap items-center gap-2">
            {f.state === 'ignored' ? (
              <Button size="sm" icon={<RotateCcw />} loading={update.isPending} onClick={() => update.mutate({ ignore: null })}>
                Restore
              </Button>
            ) : (
              <Button size="sm" icon={<EyeOff />} onClick={() => setIgnoring(f.kind === 'secret' ? 'revoked' : 'false_positive')}>
                Ignore
              </Button>
            )}
            <AssignPopover value={f.assigneeId} onChange={(assigneeId) => update.mutate({ assigneeId })} disabled={update.isPending} />
            <SeverityMenu value={f.severity} manual={manual} onChange={(severity) => update.mutate({ severity })} disabled={update.isPending} />
          </div>
        )}
      </div>

      {f.state === 'ignored' && f.ignoreReason && (
        <div className="mb-4 flex items-start gap-3 rounded-lg border border-zinc-700/70 bg-zinc-900/70 px-4 py-3 text-[13px]">
          <EyeOff className="mt-0.5 size-4 shrink-0 text-zinc-400" />
          <div className="min-w-0">
            <div className="text-zinc-200">
              Ignored: {IGNORE_REASON_LABELS[f.ignoreReason]}
              {f.ignoredUntil && <span className="text-zinc-400"> until {formatDate(f.ignoredUntil)}</span>}
            </div>
            {f.ignoreComment && <p className="mt-0.5 text-xs whitespace-pre-line text-zinc-400">{f.ignoreComment}</p>}
            {f.ignoreReason === 'inline' && <p className="mt-0.5 text-xs text-zinc-500">An opsvorn-ignore comment in the code suppresses this finding.</p>}
          </div>
        </div>
      )}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <Card className="overflow-hidden">
            <div className="border-b border-zinc-800/70 px-4 py-3">
              <p className="text-[13px] leading-relaxed whitespace-pre-line text-zinc-200">{f.message}</p>
            </div>
            <div className="p-3">
              <Excerpt f={f} />
            </div>
          </Card>
          {f.flow.length > 0 && <FlowCard f={f} />}
          <FixCard f={f} />
          <ActivityCard f={f} canComment={canTriage} />
        </div>
        <div className="min-w-0 space-y-4">
          <DetailsCard f={f} manual={manual} />
          <RuntimeCard f={f} />
          {f.secret && <SecretCard f={f} secret={f.secret} canTriage={canTriage} onRevoke={() => setIgnoring('revoked')} />}
        </div>
      </div>

      {ignoring && (
        <IgnoreModal
          open
          count={1}
          secrets={f.kind === 'secret'}
          initialReason={ignoring}
          loading={update.isPending}
          onClose={() => setIgnoring(null)}
          onSubmit={(ignore) => update.mutate({ ignore }, { onSuccess: () => setIgnoring(null) })}
        />
      )}
    </>
  );
}

/** Source lines around the finding with the flagged lines and same-file flow steps marked. */
function Excerpt({ f }: { f: CodeFindingDetail }) {
  const ex = f.excerpt;
  if (!ex?.lines.length) {
    return f.snippet ? <CodeBlock code={f.snippet} /> : <p className="px-1 py-2 text-xs text-zinc-500">No source excerpt was uploaded with this result.</p>;
  }
  const marks = new Map<number, FlowStep['kind']>();
  for (const s of f.flow) if (s.path === f.path) marks.set(s.line, s.kind);
  const end = Math.max(f.line, f.endLine);
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950" role="region" aria-label={`Source around ${f.path}:${f.line}`}>
      <table className="w-full border-collapse font-mono text-xs leading-5 [tab-size:4]">
        <tbody>
          {ex.lines.map((text, i) => {
            const n = ex.startLine + i;
            const hit = n >= f.line && n <= end;
            const kind = marks.get(n);
            return (
              <tr key={n} className={clsx(hit ? 'bg-rose-500/[0.12]' : kind ? 'bg-zinc-800/40' : undefined)}>
                <td
                  className={clsx(
                    'tabular w-12 border-r border-zinc-800/80 px-3 text-right align-top select-none',
                    hit ? 'border-l-2 border-l-rose-500 text-rose-300' : 'text-zinc-600',
                  )}
                >
                  {n}
                </td>
                <td className="w-5 pl-1.5 align-middle" aria-label={kind ? FLOW_META[kind].label : undefined}>
                  {kind && <span className={clsx('block size-2 rounded-full', FLOW_META[kind].dot)} title={FLOW_META[kind].label} />}
                </td>
                <td className={clsx('pr-4 whitespace-pre', hit ? 'text-zinc-100' : 'text-zinc-400')}>{text || ' '}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function FlowCard({ f }: { f: CodeFindingDetail }) {
  return (
    <SectionCard
      title="Data flow"
      icon={<Waypoints />}
      description="How untrusted input reaches the dangerous call. Steps in this file are marked in the code above."
    >
      <ol className="relative space-y-3">
        {f.flow.map((s, i) => {
          const m = FLOW_META[s.kind];
          return (
            <li key={i} className="relative flex gap-3">
              {i < f.flow.length - 1 && <span className="absolute top-5 bottom-[-14px] left-[9px] w-px bg-zinc-800" aria-hidden />}
              <span className={clsx('tabular relative z-10 flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-zinc-950', m.dot)}>{i + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={clsx('text-[11px] font-semibold tracking-wide uppercase', m.text)}>{m.label}</span>
                  <PathLine path={s.path} line={s.line} className="text-[11px]" />
                </div>
                <div className="mt-0.5 font-mono text-xs break-all text-zinc-300">{s.label}</div>
              </div>
            </li>
          );
        })}
      </ol>
    </SectionCard>
  );
}

function DiffView({ diff }: { diff: string }) {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800/80 py-1 pr-1 pl-3 text-[11px] font-medium text-zinc-500">
        Suggested change
        <CopyButton text={diff} size="xs" label="Copy patch" />
      </div>
      <pre className="overflow-x-auto py-2 font-mono text-xs leading-5 [tab-size:4]">
        {diff.split('\n').map((l, i) => (
          <div
            key={i}
            className={clsx(
              'px-3',
              l.startsWith('+') && !l.startsWith('+++')
                ? 'bg-emerald-500/10 text-emerald-300'
                : l.startsWith('-') && !l.startsWith('---')
                  ? 'bg-rose-500/10 text-rose-300'
                  : l.startsWith('@@')
                    ? 'text-sky-300'
                    : 'text-zinc-500',
            )}
          >
            {l || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}

function FixCard({ f }: { f: CodeFindingDetail }) {
  const help = f.help?.trim();
  if (!f.fix && !f.autofix && !help && !f.helpUri) return null;
  return (
    <SectionCard title="How to fix" icon={<Wand2 />} bodyClassName="space-y-3 p-4">
      {f.fix && <p className="text-[13px] leading-relaxed whitespace-pre-line text-zinc-200">{f.fix}</p>}
      {f.autofix && <DiffView diff={f.autofix} />}
      {help && help !== f.fix && <p className="text-xs leading-relaxed whitespace-pre-line text-zinc-400">{help}</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {f.helpUri && /^https?:\/\//i.test(f.helpUri) && (
          <ExternalA href={f.helpUri} className="inline-flex items-center gap-1">
            <BookOpen className="size-3.5" />
            Rule documentation
          </ExternalA>
        )}
        {f.cwe.map((c) => (
          <span key={c} className="text-zinc-500">
            <span className="font-mono text-zinc-400">{c}</span> {cweName(c) !== c && cweName(c)}
          </span>
        ))}
      </div>
    </SectionCard>
  );
}

function DetailsCard({ f, manual }: { f: CodeFindingDetail; manual: boolean }) {
  return (
    <SectionCard title="Details">
      <DescriptionList
        items={[
          [
            'Rule',
            <span key="r" className="block">
              <span className="block text-zinc-200">{f.ruleName}</span>
              <Link to={`/code-security/findings?rule=${encodeURIComponent(f.ruleId)}&state=all`} className="font-mono text-[11px] text-zinc-500 hover:text-accent-300">
                {f.ruleId}
              </Link>
            </span>,
          ],
          ['Severity', <span key="s">{manual ? 'Set by hand' : f.rule?.severityOverride ? 'Rule override' : 'Rule default'}</span>],
          ['Language', LANGUAGE_LABELS[f.language] ?? f.language],
          f.tool !== 'opsvorn' && ['Imported from', f.tool],
          [
            'Introduced',
            f.introducedIn ? (
              <span key="i" className="flex flex-wrap items-center gap-1.5">
                {f.introducedIn.pr ? (
                  <span className="inline-flex items-center gap-1">
                    <GitPullRequest className="size-3.5 text-zinc-500" />#{f.introducedIn.pr}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="size-3.5 text-zinc-500" />
                    {f.introducedIn.branch}
                  </span>
                )}
                {f.introducedIn.commit && (
                  <span className="inline-flex items-center gap-1 font-mono text-xs text-zinc-400">
                    <GitCommitHorizontal className="size-3.5 text-zinc-500" />
                    {shortSha(f.introducedIn.commit)}
                  </span>
                )}
              </span>
            ) : (
              '—'
            ),
          ],
          ['First seen', <RelativeTime key="fs" value={f.firstSeenAt} />],
          ['Last seen', <RelativeTime key="ls" value={f.lastSeenAt} />],
          f.fixedAt && ['Fixed', <RelativeTime key="fx" value={f.fixedAt} />],
          isActive(f.state) &&
            f.slaDueAt && [
              'Fix by',
              <span key="sla" className="flex items-center gap-2">
                {formatDate(f.slaDueAt)}
                <SlaCell finding={f} />
              </span>,
            ],
          ['Assignee', f.assigneeName ?? <span className="text-zinc-500">Unassigned</span>],
          ['Fingerprint', <CopyField key="fp" value={f.fingerprint} />],
        ]}
      />
    </SectionCard>
  );
}

function RuntimeCard({ f }: { f: CodeFindingDetail }) {
  const p = f.production;
  const repoLink = (
    <Link to={`/code-security/repos/${f.repoId}`} className="text-accent-300 hover:underline">
      repository settings
    </Link>
  );
  return (
    <SectionCard title="Runtime context" icon={<Activity />} description={p ? <>Checked <RelativeTime value={p.checkedAt} /></> : undefined}>
      {!p ? (
        <p className="text-xs leading-relaxed text-zinc-500">Not checked yet. Map the repository to its telemetry services in the {repoLink} to see whether production traffic reaches this code.</p>
      ) : !p.reachable ? (
        <div className="space-y-2 text-xs leading-relaxed text-zinc-500">
          <p>
            No production traffic reached this code
            {p.services.length ? (
              <>
                {' '}
                in <span className="text-zinc-300">{p.services.join(', ')}</span>
              </>
            ) : null}
            . The finding still counts, but ranks below reachable ones.
          </p>
          {!p.services.length && <p>The repository is not mapped to any service. Add one in the {repoLink}.</p>}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-md border border-violet-500/25 bg-violet-500/[0.07] px-3 py-2 text-xs text-violet-200">
            <ShieldAlert className="size-4 shrink-0" />
            Production traffic reaches this code{p.requestsPerDay !== undefined ? `: ${formatRequests(p.requestsPerDay)}` : ''}.
          </div>
          <DescriptionList
            items={[
              p.service && ['Service', p.service],
              p.env && ['Environment', p.env],
              p.route && [
                'Handler',
                <span key="h" className="flex min-w-0 items-start gap-1.5 font-mono text-xs">
                  <Route className="mt-0.5 size-3.5 shrink-0 text-zinc-500" />
                  <span className="min-w-0 break-all">
                    {p.route.method} {p.route.path}
                    <span className="block text-zinc-500">
                      {p.route.file}:{p.route.line}
                    </span>
                  </span>
                </span>,
              ],
              !p.route && p.resource && ['Resource', <span key="res" className="font-mono text-xs">{p.resource}</span>],
              p.requestsPerDay !== undefined && ['Requests', `${formatNumber(p.requestsPerDay)} per day`],
              p.errorRate !== undefined && ['Error rate', `${(p.errorRate * 100).toFixed(p.errorRate < 0.01 ? 2 : 1)}%`],
              ['Matched by', p.matched === 'route' ? 'Route handler' : p.matched === 'file' ? 'File in spans' : '—'],
              p.owner && [
                'On call',
                p.owner.onCall.length ? (
                  <span key="oc" className="text-zinc-200">
                    {p.owner.onCall.join(', ')}
                  </span>
                ) : (
                  <span className="text-zinc-500">Nobody on call{p.owner.service ? ` for ${p.owner.service}` : ''}</span>
                ),
              ],
            ]}
          />
        </div>
      )}
    </SectionCard>
  );
}

function SecretCard({ f, secret, canTriage, onRevoke }: { f: CodeFindingDetail; secret: SecretInfo; canTriage: boolean; onRevoke: () => void }) {
  return (
    <SectionCard title="Leaked secret" icon={<KeyRound />}>
      <DescriptionList
        items={[
          ['Detector', secret.detectorName],
          [
            'Value',
            <span key="v" className="font-mono text-xs text-amber-200">
              {secret.preview} <span className="text-zinc-500">({secret.length} chars)</span>
            </span>,
          ],
          ['Confidence', VALIDATION_LABELS[secret.validation]],
          [
            'Keyed hash',
            <span key="h" className="flex items-center gap-1">
              <span className="truncate font-mono text-[11px] text-zinc-400" title="Add to the secrets allowlist in Settings to accept this value everywhere">
                {secret.hash.slice(0, 16)}…
              </span>
              <CopyButton text={secret.hash} size="xs" label="Copy hash" />
            </span>,
          ],
          secret.commits?.length ? ['In commits', secret.commits.slice(0, 5).map(shortSha).join(', ') + (secret.commits.length > 5 ? ` +${secret.commits.length - 5}` : '')] : null,
          [
            'Locations',
            <Link key="l" to={`/code-security/findings?secret=${secret.hash}&state=all&branch=all`} className="text-accent-300 hover:underline">
              Every place this value appears
            </Link>,
          ],
        ]}
      />
      <p className="mt-3 text-[11px] leading-relaxed text-zinc-500">Opsvorn keeps only this masked preview and a keyed hash, never the value. Rotate the credential first, then mark it revoked.</p>
      {canTriage && isActive(f.state) && (
        <Button size="sm" className="mt-3" icon={<CircleCheck />} onClick={onRevoke}>
          Mark as revoked
        </Button>
      )}
    </SectionCard>
  );
}

function ActivityCard({ f, canComment }: { f: CodeFindingDetail; canComment: boolean }) {
  const [text, setText] = useState('');
  const add = useAddComment(f.id);
  const events = [...f.events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <SectionCard title="Activity" icon={<MessageSquare />} bodyClassName="p-0">
      {canComment && (
        <form
          className="space-y-2 border-b border-zinc-800/70 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) add.mutate(text.trim(), { onSuccess: () => setText('') });
          }}
        >
          <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a comment…" aria-label="Comment" maxLength={4000} />
          <div className="flex justify-end">
            <Button type="submit" size="sm" variant="primary" loading={add.isPending} disabled={!text.trim()}>
              Comment
            </Button>
          </div>
        </form>
      )}
      {!events.length ? (
        <EmptyState compact title="No activity yet" />
      ) : (
        <ol className="divide-y divide-zinc-800/60">
          {events.map((e) => {
            const m = EVENT_META[e.kind] ?? EVENT_META.seen;
            const Icon = m.icon;
            return (
              <li key={e.id} className="flex gap-3 px-4 py-2.5">
                <Icon className={clsx('mt-0.5 size-4 shrink-0', m.tone)} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-1.5 text-[13px]">
                    <span className="font-medium text-zinc-200">{e.actor}</span>
                    <span className="text-zinc-500">{m.label}</span>
                    {e.scanId && (
                      <Link to={`/code-security/scans/${e.scanId}`} className="text-xs text-zinc-500 hover:text-accent-300">
                        in scan{e.commit ? ` ${shortSha(e.commit)}` : ''}
                      </Link>
                    )}
                    <span className="ml-auto text-[11px] text-zinc-600" title={formatDateTime(e.at)}>
                      <RelativeTime value={e.at} />
                    </span>
                  </div>
                  {e.note && <p className={clsx('mt-0.5 text-xs whitespace-pre-line', e.kind === 'comment' ? 'text-zinc-300' : 'text-zinc-500')}>{e.note}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </SectionCard>
  );
}
