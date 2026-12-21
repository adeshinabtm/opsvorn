import { clsx } from 'clsx';
import {
  Activity,
  Archive,
  ArrowLeft,
  BellRing,
  Biohazard,
  ChevronDown,
  CircleDot,
  ExternalLink,
  Eye,
  Gauge,
  MessageSquare,
  RotateCcw,
  Send,
  Siren,
  Telescope,
  UserRound,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { ARCHIVE_REASONS, ARCHIVE_REASON_LABELS, type SiemSignalDetail, type SiemSignalEvent } from '@shared/siem';
import { CopyButton, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Field, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, ButtonLink } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useDocumentTitle, useServices, useUsers } from '../../lib/hooks';
import { useCommentSignal, usePageSignal, useSiemSettings, useSignal, useUpdateSignal } from './api';
import {
  entityPath,
  ENTITY_ICONS,
  LogSamples,
  logsUrl,
  MiniLabel,
  MitreTag,
  rulePath,
  RuleTypeBadge,
  SecurityHeader,
  SeverityBadge,
  SeverityDot,
  SEVERITIES_DESC,
  SEVERITY_STYLE,
  signalPath,
  SignalStatusBadge,
  tacticName,
  techniqueName,
} from './common';

const FACT_LABELS: Record<string, string> = {
  windowMinutes: 'Window (min)',
  bucketMinutes: 'Bucket (min)',
  learningDays: 'Learning (days)',
  baselineStdDev: 'Baseline std dev',
  zScore: 'Z-score',
  fromIp: 'From IP',
  toIp: 'To IP',
  distanceKm: 'Distance (km)',
  speedKmh: 'Speed (km/h)',
};

const factLabel = (key: string) => FACT_LABELS[key] ?? key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

export default function SignalDetailPage() {
  const { id } = useParams();
  const query = useSignal(id);
  useDocumentTitle(query.data ? query.data.title : 'Signal');
  return (
    <div>
      <SecurityHeader tab="signals" />
      {query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <LoadingState />
      ) : (
        <SignalView signal={query.data} />
      )}
    </div>
  );
}

function SignalView({ signal: s }: { signal: SiemSignalDetail }) {
  const canTriage = useCan('responder');
  const user = useUser();
  const users = useUsers();
  const update = useUpdateSignal(s.id);
  const [paging, setPaging] = useState(false);
  const first = Date.parse(s.firstSeen);
  const last = Date.parse(s.lastSeen);
  const explorer = s.logsQuery ? logsUrl(s.logsQuery, first - 15 * 60_000, last + 5 * 60_000) : null;
  const factItems = Object.entries(s.facts ?? {});

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <Link to="/security/signals" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ArrowLeft className="size-3.5" /> Signals
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <SeverityBadge severity={s.severity} />
              <SignalStatusBadge status={s.status} reason={s.archiveReason} />
              {s.alertId && (
                <Link to={`/alerts/${s.alertId}`}>
                  <Badge tone="rose" icon={<BellRing />}>
                    Paged · alert #{s.alertId}
                  </Badge>
                </Link>
              )}
            </div>
            <h2 className="mt-2 text-xl font-semibold tracking-tight text-balance text-zinc-50">{s.title}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-zinc-500">
              {s.ruleId ? (
                <Link to={rulePath(s.ruleId)} className="text-zinc-300 hover:text-zinc-50">
                  {s.ruleName}
                </Link>
              ) : (
                <span className="text-zinc-300">{s.ruleName}</span>
              )}
              <RuleTypeBadge type={s.ruleType} />
              {(s.technique || s.tactic) && <MitreTag tactic={s.tactic} technique={s.technique} />}
              <span title={formatDateTime(s.firstSeen)}>
                First seen <RelativeTime value={s.firstSeen} />
              </span>
              <span title={formatDateTime(s.lastSeen)}>
                last seen <RelativeTime value={s.lastSeen} />
              </span>
              <span className="tabular">
                {formatNumber(s.count)} detection{s.count === 1 ? '' : 's'} · {formatNumber(s.matchCount)} log{s.matchCount === 1 ? '' : 's'}
              </span>
            </div>
          </div>

          {canTriage && (
            <div className="flex flex-wrap items-center gap-2">
              {s.status === 'open' && (
                <Button size="sm" icon={<Eye />} loading={update.isPending && update.variables?.status === 'under_review'} onClick={() => update.mutate({ status: 'under_review', assigneeId: s.assignee ? undefined : user.id })}>
                  Investigate
                </Button>
              )}
              {s.status !== 'archived' ? (
                <Menu
                  width="w-56"
                  header={<div className="px-3 py-2 text-[11px] font-medium text-zinc-500">Archive as…</div>}
                  trigger={({ toggle }) => (
                    <Button size="sm" icon={<Archive />} onClick={toggle}>
                      Archive <ChevronDown className="size-3" />
                    </Button>
                  )}
                  items={ARCHIVE_REASONS.map((r) => ({ label: ARCHIVE_REASON_LABELS[r], onClick: () => update.mutate({ status: 'archived', archiveReason: r }) }))}
                />
              ) : (
                <Button size="sm" icon={<RotateCcw />} onClick={() => update.mutate({ status: 'open' })}>
                  Reopen
                </Button>
              )}
              <Menu
                width="w-60"
                trigger={({ toggle }) => (
                  <Button size="sm" icon={<UserRound />} onClick={toggle}>
                    {s.assignee ? (s.assignee.id === user.id ? 'Assigned to you' : s.assignee.name) : 'Assign'}
                    <ChevronDown className="size-3" />
                  </Button>
                )}
                items={[
                  ...(s.assignee?.id !== user.id ? [{ label: 'Assign to me', icon: <UserRound />, onClick: () => update.mutate({ assigneeId: user.id }) }] : []),
                  ...(s.assignee ? [{ label: 'Unassign', onClick: () => update.mutate({ assigneeId: null }) }] : []),
                  'divider' as const,
                  ...(users.data ?? [])
                    .filter((u) => u.id !== user.id && u.id !== s.assignee?.id)
                    .slice(0, 12)
                    .map((u) => ({ label: u.name, icon: <Avatar name={u.name} size="xs" />, hint: u.email, onClick: () => update.mutate({ assigneeId: u.id }) })),
                ]}
              />
              <Menu
                width="w-44"
                header={<div className="px-3 py-2 text-[11px] font-medium text-zinc-500">Change severity</div>}
                trigger={({ toggle }) => (
                  <Button size="sm" icon={<Gauge />} onClick={toggle}>
                    Severity <ChevronDown className="size-3" />
                  </Button>
                )}
                items={SEVERITIES_DESC.map((sev) => ({
                  label: SEVERITY_STYLE[sev].label,
                  icon: <SeverityDot severity={sev} />,
                  disabled: sev === s.severity,
                  onClick: () => update.mutate({ severity: sev }),
                }))}
              />
              <Button size="sm" variant={s.alertId ? 'secondary' : 'danger'} icon={<BellRing />} onClick={() => setPaging(true)}>
                {s.alertId ? 'Page again' : 'Page on-call'}
              </Button>
            </div>
          )}
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="What happened" icon={<Siren />}>
            <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-200">{s.message}</p>
            {factItems.length > 0 && (
              <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2.5 border-t border-zinc-800/70 pt-4 sm:grid-cols-3">
                {factItems.map(([k, v]) => (
                  <div key={k} className="min-w-0">
                    <MiniLabel>{factLabel(k)}</MiniLabel>
                    <div className="mt-0.5 truncate font-mono text-xs text-zinc-200" title={String(v)}>
                      {typeof v === 'number' ? formatNumber(v) : v}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {s.intel.length > 0 && (
              <div className="mt-4 flex flex-col gap-2 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-rose-200">
                  <Biohazard className="size-3.5" /> Threat intel match{s.intel.length === 1 ? '' : 'es'}
                </div>
                {s.intel.map((m) => (
                  <div key={`${m.listId}:${m.indicator}:${m.value}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-300">
                    <span className="font-mono text-zinc-100">{m.value}</span>
                    {m.indicator !== m.value && <span className="text-zinc-500">in {m.indicator}</span>}
                    {m.threat && <Badge tone="rose">{m.threat}</Badge>}
                    <Link to={`/security/intel/${m.listId}`} className="text-zinc-500 hover:text-zinc-200">
                      {m.listName}
                    </Link>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>

          <SectionCard
            title="Matching logs"
            description={s.samples.length ? `${s.samples.length} sample${s.samples.length === 1 ? '' : 's'} kept with the signal` : undefined}
            bodyClassName="p-0"
            actions={
              explorer && (
                <ButtonLink to={explorer} size="xs" variant="ghost" icon={<ExternalLink />}>
                  View in Log Explorer
                </ButtonLink>
              )
            }
          >
            <LogSamples logs={s.samples} empty="No samples were kept for this signal." />
            {s.logsQuery && (
              <div className="flex items-center gap-2 border-t border-zinc-800/70 px-4 py-2">
                <span className="text-[11px] text-zinc-500">Query</span>
                <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-300" title={s.logsQuery}>
                  {s.logsQuery}
                </code>
                <CopyButton text={s.logsQuery} size="xs" />
              </div>
            )}
          </SectionCard>

          {(s.rule?.triage || s.rule?.description) && (
            <SectionCard title="How to triage" description={s.rule?.name} icon={<Telescope />}>
              {s.rule?.description && <p className="mb-3 text-xs leading-relaxed text-zinc-400">{s.rule.description}</p>}
              {s.rule?.triage && <TriageText text={s.rule.triage} />}
            </SectionCard>
          )}

          <Timeline signal={s} canComment={canTriage} />
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Entities" description="Who and what was involved" bodyClassName="p-0">
            {s.entities.length === 0 ? (
              <EmptyState compact title="No entities found" />
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {s.entities.map((e) => {
                  const Icon = ENTITY_ICONS[e.type];
                  return (
                    <li key={`${e.type}:${e.value}`} className="flex items-center gap-2.5 px-4 py-2">
                      <Icon className="size-3.5 shrink-0 text-zinc-500" />
                      <Link to={entityPath(e.type, e.value)} className={clsx('min-w-0 flex-1 truncate text-xs text-zinc-200 hover:text-zinc-50', e.type === 'ip' && 'font-mono')} title={e.value}>
                        {e.value}
                      </Link>
                      <Link to={`/security/signals?entity=${encodeURIComponent(`${e.type}:${e.value}`)}&t=30d`} className="shrink-0 text-[11px] text-zinc-500 hover:text-zinc-200">
                        Signals
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </SectionCard>

          <SectionCard title="Details" bodyClassName="px-4 py-3">
            <DescriptionList
              items={[
                ['Rule', s.ruleId ? <Link to={rulePath(s.ruleId)} className="text-zinc-200 hover:text-zinc-50">{s.ruleName}</Link> : s.ruleName],
                s.tactic ? ['Tactic', <span key="t">{tacticName(s.tactic)} <span className="text-zinc-500">{s.tactic}</span></span>] : null,
                s.technique ? ['Technique', <span key="q">{techniqueName(s.technique)} <span className="text-zinc-500">{s.technique}</span></span>] : null,
                s.source ? ['Source', <span key="s" className="font-mono text-xs">{s.source}</span>] : null,
                ...Object.entries(s.groupValues).map(([k, v]) => [<span key={k} className="font-mono text-[11px]">{k}</span>, <span key={`${k}v`} className="font-mono text-xs break-all">{v || '—'}</span>] as [ReactNode, ReactNode]),
                ['Created', formatDateTime(s.createdAt)],
                ['Signal ID', <span key="id" className="flex items-center gap-1 font-mono text-[11px]">{s.id.slice(0, 13)}… <CopyButton text={s.id} size="xs" /></span>],
              ]}
            />
          </SectionCard>

          <SectionCard title="Related signals" description="Same entities, last 7 days" bodyClassName="p-0">
            {s.related.length === 0 ? (
              <EmptyState compact title="No related signals" />
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {s.related.map((r) => (
                  <li key={r.id}>
                    <Link to={signalPath(r.id)} className="flex items-start gap-2.5 px-4 py-2 hover:bg-zinc-800/25">
                      <SeverityDot severity={r.severity} className="mt-1" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs text-zinc-200">{r.title}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                          <RelativeTime value={r.lastSeen} />
                          <span>·</span>
                          <span className={clsx(r.status === 'open' && 'text-rose-300/80')}>{r.status === 'under_review' ? 'under review' : r.status}</span>
                        </div>
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      </div>

      <PageModal signal={s} open={paging} onClose={() => setPaging(false)} />
    </div>
  );
}

/** Rule triage notes: numbered or bulleted lines become a list, the rest stays as paragraphs. */
function TriageText({ text }: { text: string }) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const isItem = (l: string) => /^(\d+[.)]|[-*•])\s+/.test(l);
  const blocks: { list: boolean; lines: string[] }[] = [];
  for (const l of lines) {
    const list = isItem(l);
    const lastBlock = blocks[blocks.length - 1];
    if (lastBlock && lastBlock.list === list) lastBlock.lines.push(l);
    else blocks.push({ list, lines: [l] });
  }
  return (
    <div className="flex flex-col gap-2 text-[13px] leading-relaxed text-zinc-300">
      {blocks.map((b, i) =>
        b.list ? (
          <ol key={i} className="flex flex-col gap-1.5">
            {b.lines.map((l, j) => (
              <li key={j} className="flex gap-2">
                <span className="tabular mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-zinc-800 text-[10px] text-zinc-400">{j + 1}</span>
                <span>{l.replace(/^(\d+[.)]|[-*•])\s+/, '')}</span>
              </li>
            ))}
          </ol>
        ) : (
          b.lines.map((l, j) => <p key={`${i}-${j}`}>{l}</p>)
        ),
      )}
    </div>
  );
}

const EVENT_ICONS: Record<SiemSignalEvent['kind'], typeof Siren> = {
  created: Siren,
  detected: Activity,
  status: CircleDot,
  assigned: UserRound,
  comment: MessageSquare,
  paged: BellRing,
  notified: Send,
  severity: Gauge,
};

function Timeline({ signal: s, canComment }: { signal: SiemSignalDetail; canComment: boolean }) {
  const [text, setText] = useState('');
  const comment = useCommentSignal(s.id, () => setText(''));
  const events = [...s.events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <SectionCard title="Activity" description="Detections, triage and paging, newest first" bodyClassName="p-0">
      {canComment && (
        <form
          className="flex flex-col gap-2 border-b border-zinc-800/70 px-4 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) comment.mutate(text.trim());
          }}
        >
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="Add a note: what you checked, who you contacted…" aria-label="Comment" />
          <div className="flex justify-end">
            <Button type="submit" size="sm" icon={<MessageSquare />} loading={comment.isPending} disabled={!text.trim()}>
              Comment
            </Button>
          </div>
        </form>
      )}
      <ol className="flex flex-col px-4 py-2">
        {events.map((e, i) => {
          const Icon = EVENT_ICONS[e.kind] ?? CircleDot;
          return (
            <li key={e.id} className="relative flex gap-3 py-2">
              {i < events.length - 1 && <span className="absolute top-8 bottom-[-0.5rem] left-[11px] w-px bg-zinc-800" />}
              <span
                className={clsx(
                  'relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full border',
                  e.kind === 'paged' ? 'border-rose-500/40 bg-rose-500/15 text-rose-300' : e.kind === 'comment' ? 'border-accent-500/30 bg-accent-500/10 text-accent-200' : 'border-zinc-700 bg-zinc-900 text-zinc-400',
                )}
              >
                <Icon className="size-3" />
              </span>
              <div className="min-w-0 flex-1 pt-0.5">
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                  {e.user && <span className="font-medium text-zinc-200">{e.user.name}</span>}
                  {e.kind !== 'comment' && <span className="text-zinc-400">{e.text}</span>}
                  <span className="text-[11px] text-zinc-600" title={formatDateTime(e.at)}>
                    <RelativeTime value={e.at} />
                  </span>
                </div>
                {e.kind === 'comment' && <p className="mt-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[13px] whitespace-pre-wrap text-zinc-200">{e.text}</p>}
                {e.kind === 'paged' && typeof e.meta.alertId === 'number' && (
                  <Link to={`/alerts/${e.meta.alertId}`} className="mt-0.5 inline-block text-[11px] text-rose-300 hover:text-rose-200">
                    Open alert #{e.meta.alertId}
                  </Link>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </SectionCard>
  );
}

function PageModal({ signal: s, open, onClose }: { signal: SiemSignalDetail; open: boolean; onClose: () => void }) {
  const services = useServices();
  const settings = useSiemSettings();
  const [serviceId, setServiceId] = useState<string>('');
  const page = usePageSignal(s.id, onClose);
  const fallback = settings.data?.settings.serviceId ?? '';
  const chosen = serviceId || fallback;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Page on-call"
      description="Creates an alert on the service so its escalation policy pages whoever is on call."
      icon={<BellRing />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<BellRing />} loading={page.isPending} disabled={!chosen} onClick={() => page.mutate(chosen || null)}>
            Page now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
          <SeverityBadge severity={s.severity} />
          <div className="min-w-0 text-xs">
            <div className="font-medium text-zinc-100">{s.title}</div>
            <div className="mt-0.5 line-clamp-2 text-zinc-500">{s.message}</div>
          </div>
        </div>
        <Field label="Service" hint={fallback ? 'Defaults to the security service from SIEM settings.' : 'Set a default security service in SIEM settings to skip this step.'}>
          <Select
            value={chosen}
            onChange={(e) => setServiceId(e.target.value)}
            placeholder="Choose a service…"
            options={(services.data ?? []).map((svc) => ({ value: svc.id, label: svc.name }))}
          />
        </Field>
        {s.alertId && <p className="text-xs text-amber-300/90">This signal already paged (alert #{s.alertId}). Paging again adds to the same alert if it is still open.</p>}
      </div>
    </Modal>
  );
}

