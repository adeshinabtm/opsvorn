import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Activity, BookmarkCheck, Briefcase, CheckCircle2, ClipboardCopy, PlayCircle, RotateCcw, ShieldOff, UserRound, XCircle } from 'lucide-react';
import { Badge, Button, ExternalA } from '../../components/ui';
import { CodeBlock, DescriptionList, ErrorState, LoadingState, RelativeTime, copyText } from '../../components/data';
import { Field, Select, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { useAction, useUsers } from '../../lib/hooks';
import { formatDate, formatDateTime } from '../../lib/format';
import { toast } from '../../lib/toast';
import { appsecApi, useFinding, type AppsecFinding, type FindingDetail, type FindingStatus, type FindingUpdate, type LicenseCategory } from './api';
import { FINDING_STATUS_LABEL, FindingStatusBadge, KIND_ICON, KIND_LABEL, LICENSE_CATEGORY_LABEL, LICENSE_CATEGORY_TONE, SeverityBadge } from './util';

// ---------------------------------------------------------------------------------------- status modal

export type ReasonStatus = 'risk_accepted' | 'false_positive';

const ADD_DAYS = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Asks for the reason (and optional expiry) required to accept a risk or dismiss a false positive. */
export function StatusModal({
  status,
  count,
  pending,
  onClose,
  onSubmit,
}: {
  status: ReasonStatus | null;
  count: number;
  pending: boolean;
  onClose: () => void;
  onSubmit: (patch: FindingUpdate) => void;
}) {
  const [reason, setReason] = useState('');
  const [until, setUntil] = useState('');
  useEffect(() => {
    if (status) {
      setReason('');
      setUntil(status === 'risk_accepted' ? ADD_DAYS(90) : '');
    }
  }, [status]);
  const accept = status === 'risk_accepted';
  const submit = () => {
    if (!reason.trim()) return;
    onSubmit({ status: status!, reason: reason.trim(), until: accept && until ? new Date(`${until}T23:59:59`).toISOString() : null });
  };
  return (
    <Modal
      open={status !== null}
      onClose={onClose}
      icon={accept ? <BookmarkCheck /> : <XCircle />}
      title={accept ? `Accept the risk of ${count === 1 ? 'this finding' : `${count} findings`}` : `Mark ${count === 1 ? 'this finding' : `${count} findings`} as a false positive`}
      description={
        accept
          ? 'Accepted findings leave the active list until the expiry date, then reopen automatically if the issue is still present.'
          : 'False positives stay dismissed while the issue keeps matching. The reason is recorded in the audit log.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={pending} disabled={!reason.trim()} onClick={submit}>
            {accept ? 'Accept risk' : 'Mark false positive'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Reason" required hint="Visible to everyone reviewing this finding.">
          <Textarea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={accept ? 'e.g. Only reachable from the internal admin network; upgrade planned for Q3.' : 'e.g. The vulnerable function is never called by this service.'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
            }}
          />
        </Field>
        {accept && (
          <Field label="Expires" hint="Leave empty to accept indefinitely.">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="date"
                value={until}
                min={ADD_DAYS(1)}
                onChange={(e) => setUntil(e.target.value)}
                className="h-8 rounded-lg border border-zinc-700/80 bg-zinc-950/60 px-2.5 text-[13px] text-zinc-100 focus:border-accent-500/70 focus:outline-none"
              />
              {[30, 90, 365].map((d) => (
                <Button key={d} size="xs" variant={until === ADD_DAYS(d) ? 'secondary' : 'ghost'} onClick={() => setUntil(ADD_DAYS(d))}>
                  {d === 365 ? '1 year' : `${d} days`}
                </Button>
              ))}
              <Button size="xs" variant={until === '' ? 'secondary' : 'ghost'} onClick={() => setUntil('')}>
                Never
              </Button>
            </div>
          </Field>
        )}
      </div>
    </Modal>
  );
}

// -------------------------------------------------------------------------------------- finding drawer

export function FindingDrawer({ id, onClose, onSelect }: { id: string | null; onClose: () => void; onSelect: (id: string) => void }) {
  const q = useFinding(id);
  const d = q.data && q.data.finding.id === id ? q.data : undefined;
  return (
    <Drawer
      open={id !== null}
      onClose={onClose}
      size="lg"
      title={d ? d.finding.title : 'Finding'}
      description={
        d ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1 [&_svg]:size-3">
              {KIND_ICON[d.finding.kind]}
              {KIND_LABEL[d.finding.kind]}
            </span>
            <span>·</span>
            <span>{d.finding.service ?? 'No service'}</span>
            <span>·</span>
            <span>
              First seen <RelativeTime value={d.finding.firstSeen} />
            </span>
          </span>
        ) : undefined
      }
      footer={d ? <DrawerFooter d={d} /> : undefined}
    >
      {d ? <FindingBody d={d} onSelect={onSelect} /> : q.error ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : <LoadingState />}
    </Drawer>
  );
}

function DrawerFooter({ d }: { d: FindingDetail }) {
  const canWrite = useCan('responder');
  const f = d.finding;
  const createCase = useAction(() => appsecApi.createCase(f.id), {
    silent: true,
    invalidate: ['appsec'],
    onSuccess: (r) => toast.success(r.created ? 'Case created' : 'This finding already has a case'),
    onError: async (err) => {
      if (err instanceof ApiError && err.status === 501) {
        const ok = await copyText(d.markdown);
        toast.info(ok ? 'Cases are not available on this server. The finding was copied as Markdown so you can paste it into your tracker.' : 'Cases are not available on this server.');
      } else toast.error(errorMessage(err));
    },
  });
  return (
    <>
      <Button
        variant="ghost"
        icon={<ClipboardCopy />}
        onClick={async () => {
          if (await copyText(d.markdown)) toast.success('Copied as Markdown');
        }}
      >
        Copy as Markdown
      </Button>
      {f.caseUrl ? (
        f.caseUrl.startsWith('/') ? (
          <Link to={f.caseUrl} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-800 px-3 text-[13px] font-medium text-zinc-100 hover:bg-zinc-700">
            <Briefcase className="size-4" />
            Open case
          </Link>
        ) : (
          <ExternalA href={f.caseUrl} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-800 px-3 text-[13px] font-medium text-zinc-100 hover:bg-zinc-700">
            Open case
          </ExternalA>
        )
      ) : (
        canWrite && (
          <Button variant="secondary" icon={<Briefcase />} loading={createCase.isPending} onClick={() => createCase.mutate()}>
            Create case
          </Button>
        )
      )}
    </>
  );
}

function FindingBody({ d, onSelect }: { d: FindingDetail; onSelect: (id: string) => void }) {
  const f = d.finding;
  const canWrite = useCan('responder');
  const me = useUser();
  const users = useUsers();
  const [reasonFor, setReasonFor] = useState<ReasonStatus | null>(null);
  const update = useAction((patch: FindingUpdate) => appsecApi.updateFinding(f.id, patch), {
    invalidate: ['appsec'],
    success: (_r, patch) => (patch.status ? `Marked ${FINDING_STATUS_LABEL[patch.status].toLowerCase()}` : 'Assignee updated'),
    onSuccess: () => setReasonFor(null),
  });
  const set = (status: FindingStatus) => update.mutate({ status });
  const active = f.status === 'open' || f.status === 'in_progress';

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        <SeverityBadge severity={f.severity} score={f.score} />
        <FindingStatusBadge status={f.status} until={f.statusUntil} />
        {f.reachable && (
          <Badge tone="rose" icon={<Activity />}>
            Reachable
          </Badge>
        )}
        {f.kind === 'vulnerability' && f.details.dev === true && <Badge tone="slate">Dev dependency</Badge>}
      </div>

      {canWrite && (
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            {f.status === 'open' && (
              <Button size="sm" variant="secondary" icon={<PlayCircle />} disabled={update.isPending} onClick={() => set('in_progress')}>
                Start work
              </Button>
            )}
            {active && (
              <>
                <Button size="sm" variant="secondary" icon={<BookmarkCheck />} onClick={() => setReasonFor('risk_accepted')}>
                  Accept risk…
                </Button>
                <Button size="sm" variant="secondary" icon={<XCircle />} onClick={() => setReasonFor('false_positive')}>
                  False positive…
                </Button>
                <Button size="sm" variant="ghost" icon={<CheckCircle2 />} disabled={update.isPending} onClick={() => set('fixed')}>
                  Mark fixed
                </Button>
              </>
            )}
            {!active && (
              <Button size="sm" variant="secondary" icon={<RotateCcw />} disabled={update.isPending} onClick={() => set('open')}>
                Reopen
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <UserRound className="size-3.5 text-zinc-500" />
            <span className="text-xs text-zinc-500">Assignee</span>
            <Select
              inputSize="sm"
              className="w-56"
              aria-label="Assignee"
              value={f.assignee?.id ?? ''}
              placeholder="Unassigned"
              options={(users.data ?? []).map((u) => ({ value: u.id, label: u.id === me.id ? `${u.name} (you)` : u.name }))}
              onChange={(e) => update.mutate({ assigneeId: e.target.value || null })}
            />
            {f.assignee?.id !== me.id && (
              <Button size="xs" variant="ghost" onClick={() => update.mutate({ assigneeId: me.id })}>
                Assign to me
              </Button>
            )}
          </div>
        </div>
      )}

      {(f.statusReason || (f.statusBy && f.status !== 'open')) && (
        <div className="rounded-lg border border-zinc-800 px-3 py-2.5 text-xs leading-relaxed text-zinc-400">
          <span className="text-zinc-200">{FINDING_STATUS_LABEL[f.status]}</span>
          {f.statusBy?.name && <> by {f.statusBy.name}</>}
          {f.statusAt && (
            <>
              {' '}
              <RelativeTime value={f.statusAt} />
            </>
          )}
          {f.statusUntil && <> · until {formatDate(f.statusUntil)}</>}
          {f.statusReason && <div className="mt-1 whitespace-pre-wrap text-zinc-300">“{f.statusReason}”</div>}
        </div>
      )}

      <section>
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Remediation</h3>
        <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] px-3 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-200">{d.remediation}</div>
      </section>

      <KindDetails d={d} />

      {d.manifests.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Found in</h3>
          <div className="flex flex-col gap-1">
            {d.manifests.map((m) => (
              <div key={m.sbomId + m.manifest} className="flex items-center gap-2 text-[13px]">
                <span className="font-mono text-zinc-200">{m.manifest}</span>
                <Badge tone={m.direct ? 'accent' : 'neutral'}>{m.direct ? 'Direct' : 'Transitive'}</Badge>
                {m.dev && <Badge tone="slate">Dev</Badge>}
              </div>
            ))}
          </div>
        </section>
      )}

      {d.related.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Same issue elsewhere</h3>
          <div className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
            {d.related.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => onSelect(r.id)}
                className="flex cursor-pointer items-center gap-3 px-3 py-2 text-left text-[13px] transition-colors hover:bg-zinc-800/40"
              >
                <SeverityBadge severity={r.severity} />
                <span className="min-w-0 flex-1 truncate text-zinc-200">{r.service ?? 'No service'}</span>
                <FindingStatusBadge status={r.status} />
              </button>
            ))}
          </div>
        </section>
      )}

      <StatusModal status={reasonFor} count={1} pending={update.isPending} onClose={() => setReasonFor(null)} onSubmit={(patch) => update.mutate(patch)} />
    </div>
  );
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function aliasHref(alias: string): string | null {
  if (/^CVE-\d{4}-\d+$/i.test(alias)) return `https://nvd.nist.gov/vuln/detail/${alias.toUpperCase()}`;
  if (/^GHSA-/i.test(alias)) return `https://github.com/advisories/${alias}`;
  return `https://osv.dev/vulnerability/${encodeURIComponent(alias)}`;
}

function KindDetails({ d }: { d: FindingDetail }) {
  const f = d.finding;
  const det = f.details;
  if (f.kind === 'vulnerability') {
    const runtime = det.runtime as { source: string; lastSeen: string; version: string | null } | undefined;
    const aliases = [f.ruleId, ...strs(det.aliases).filter((a) => a !== f.ruleId)];
    return (
      <>
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Vulnerability</h3>
          <DescriptionList
            items={[
              [
                'Package',
                <span key="p" className="font-mono">
                  {f.packageName}@{f.packageVersion} <span className="font-sans text-xs text-zinc-500">({f.ecosystem})</span>
                </span>,
              ],
              ['Fixed in', f.fixedVersion ? <span className="font-mono text-emerald-300">{f.fixedVersion}</span> : <span className="text-zinc-500">No fixed version published</span>],
              [
                'Identifiers',
                <span key="a" className="flex flex-wrap gap-x-3 gap-y-1">
                  {aliases.map((a) => {
                    const href = aliasHref(a);
                    return href ? (
                      <ExternalA key={a} href={href} className="font-mono text-xs text-accent-300 hover:text-accent-200">
                        {a}
                      </ExternalA>
                    ) : (
                      <span key={a} className="font-mono text-xs">
                        {a}
                      </span>
                    );
                  })}
                </span>,
              ],
              det.cvssVector ? ['CVSS', <span key="c" className="font-mono text-xs break-all text-zinc-300">{String(det.cvssVector)}</span>] : null,
              strs(det.ranges).length ? ['Affected', <span key="r" className="font-mono text-xs text-zinc-300">{strs(det.ranges).join(' · ')}</span>] : null,
              ['Dependency', det.direct ? 'Direct' : 'Transitive'],
              f.reachable && f.reachableEvidence
                ? [
                    'Runtime',
                    <span key="rt" className="text-rose-200">
                      {f.reachableEvidence.charAt(0).toUpperCase() + f.reachableEvidence.slice(1)}
                      {runtime?.lastSeen && <span className="text-zinc-500"> · last seen {formatDateTime(runtime.lastSeen)}</span>}
                    </span>,
                  ]
                : null,
            ]}
          />
        </section>
        {d.vuln && (
          <section>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Advisory</h3>
              <Link to={`/app-security/vulnerabilities/${encodeURIComponent(d.vuln.id)}`} className="text-xs text-accent-300 hover:text-accent-200">
                All affected services
              </Link>
            </div>
            {d.vuln.summary && <p className="text-[13px] font-medium text-zinc-200">{d.vuln.summary}</p>}
            {d.vuln.details && <Expandable text={d.vuln.details} />}
            {d.vuln.references.length > 0 && (
              <ul className="mt-3 flex flex-col gap-1">
                {d.vuln.references.slice(0, 8).map((r) => (
                  <li key={r.url} className="flex min-w-0 items-center gap-2 text-xs">
                    <span className="w-20 shrink-0 text-[10px] tracking-wide text-zinc-500 uppercase">{r.type.toLowerCase()}</span>
                    <ExternalA href={r.url} className="truncate text-accent-300 hover:text-accent-200">
                      {r.url}
                    </ExternalA>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-2 text-[11px] text-zinc-500">
              {d.vuln.published && <>Published {formatDate(d.vuln.published)} · </>}
              {d.vuln.source === 'osv' ? 'Source: OSV.dev' : 'Source: offline import'}
            </div>
          </section>
        )}
      </>
    );
  }
  if (f.kind === 'license') {
    const cat = (str(det.category) ?? 'unknown') as LicenseCategory;
    return (
      <section>
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">License</h3>
        <DescriptionList
          items={[
            ['Package', <span key="p" className="font-mono">{`${f.packageName}@${f.packageVersion}`}</span>],
            ['License', <span key="l" className="font-mono">{str(det.license)}</span>],
            ['Category', <Badge key="c" tone={LICENSE_CATEGORY_TONE[cat]}>{LICENSE_CATEGORY_LABEL[cat]}</Badge>],
            ['Denied by', <span key="d" className="font-mono text-xs text-rose-300">{strs(det.denied).join(', ') || f.ruleId}</span>],
            ['Dependency', `${det.direct ? 'Direct' : 'Transitive'}${det.dev ? ' (dev only)' : ''}`],
          ]}
        />
        <p className="mt-3 text-xs text-zinc-500">
          Edit the denied licenses in{' '}
          <Link to="/app-security/settings" className="text-accent-300 hover:text-accent-200">
            settings
          </Link>
          .
        </p>
      </section>
    );
  }
  const preview = str(det.preview);
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">{f.kind === 'secret' ? 'Leaked secret' : 'Misconfiguration'}</h3>
      <DescriptionList
        items={[
          ['File', <span key="f" className="font-mono">{str(det.filename)}</span>],
          ['Rule', <span key="r" className="font-mono text-xs">{f.ruleId}</span>],
          str(det.resource) ? ['Resource', <span key="res" className="font-mono text-xs">{str(det.resource)}</span>] : null,
          str(det.location) ? ['Location', <span key="loc" className="font-mono text-xs">{str(det.location)}</span>] : null,
          typeof det.line === 'number' ? ['Line', String(det.line)] : null,
          str(det.message) ? ['Issue', str(det.message)] : null,
        ]}
      />
      {preview && (
        <div className="mt-3">
          <CodeBlock code={preview} label="Redacted match" />
          <p className="mt-2 flex items-center gap-1.5 text-xs text-amber-300/90">
            <ShieldOff className="size-3.5" />
            Rotate this credential: removing it from the file does not revoke it.
          </p>
        </div>
      )}
    </section>
  );
}

function Expandable({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 600;
  return (
    <div className="mt-1.5">
      <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-400">{open || !long ? text : `${text.slice(0, 600).trimEnd()}…`}</p>
      {long && (
        <button type="button" className="mt-1 cursor-pointer text-xs text-accent-300 hover:text-accent-200" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

/** One-line package summary used in finding rows. */
export function FindingSubline({ f }: { f: AppsecFinding }) {
  if (f.kind === 'vulnerability' || f.kind === 'license') {
    return (
      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-zinc-500">
        <span className="truncate">
          {f.packageName}@{f.packageVersion}
        </span>
        {f.fixedVersion && (
          <span className="shrink-0 text-emerald-400/90">
            → {f.fixedVersion}
          </span>
        )}
        <span className="shrink-0 text-zinc-600">·</span>
        <span className="shrink-0">{f.ruleId}</span>
      </span>
    );
  }
  const det = f.details;
  return (
    <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-zinc-500">
      <span className="truncate">
        {str(det.filename)}
        {typeof det.line === 'number' ? `:${det.line}` : ''}
        {str(det.resource) ? ` · ${str(det.resource)}` : ''}
      </span>
      <span className="shrink-0 text-zinc-600">·</span>
      <span className="shrink-0">{f.ruleId}</span>
    </span>
  );
}

