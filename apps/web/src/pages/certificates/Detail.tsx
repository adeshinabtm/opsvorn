// One TLS endpoint: grade breakdown, chain, protocols, revocation, HSTS, changes and scan history.
import {
  CERT_ENDPOINT_KIND_LABELS,
  CERT_SOURCE_LABELS,
  CHAIN_ISSUE_LABELS,
  formatHostPort,
  TLS_VERSION_LABELS,
  TLS_VERSIONS,
  type CertEndpoint,
  type CertEndpointDetail,
  type CertificateInfo,
  type CertScanResult,
  type CertScanRun,
  type GradeItem,
  type TlsVersion,
} from '@shared/certs';
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Copy,
  Ellipsis,
  ExternalLink,
  History,
  Info,
  Link2,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, copyText, CopyButton, DescriptionList, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { LocationTag } from '../../components/location';
import { Menu } from '../../components/overlay';
import { Badge, Button, Card, CardHeader } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useCertEndpoint, useScanEndpoint, useUpdateEndpoint } from './api';
import { ChangeItem } from './Changes';
import { EditEndpointModal } from './dialogs';
import { Callout, CertStatusBadge, endpointName, expiryTone, ExpiryCell, formatSeconds, GRADE_BAR, GradeBadge, keyLabel, Label, LifetimeBar, shortFingerprint, UnownedLabel } from './util';

export default function CertDetail() {
  const { id } = useParams<{ id: string }>();
  const q = useCertEndpoint(id);
  if (q.data) return <DetailView d={q.data} />;
  return (
    <div>
      <BackLink />
      {q.error ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : <LoadingState />}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/certificates" className="mb-3 inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
      <ArrowLeft className="size-3.5" />
      Certificates
    </Link>
  );
}

function DetailView({ d }: { d: CertEndpointDetail }) {
  const e = d.endpoint;
  const r = d.result;
  const leaf = r?.chain[0] ?? null;
  const hostPort = formatHostPort(e.host, e.port);
  useDocumentTitle(endpointName(e));
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const scan = useScanEndpoint(e.id);
  const toggle = useUpdateEndpoint(e.id, e.enabled ? 'Scanning paused' : 'Scanning resumed');
  const [editing, setEditing] = useState(false);
  const remove = useAction(() => http.del(`/certificates/${e.id}`), {
    success: `Removed ${hostPort}`,
    onSuccess: () => {
      navigate('/certificates');
      qc.removeQueries({ queryKey: ['certs', 'endpoint', e.id] });
      void qc.invalidateQueries({ queryKey: ['certs'], predicate: (query) => query.queryKey[1] !== 'endpoint' });
    },
  });
  const discovered = e.source === 'monitor' && !e.orphaned;

  const onRemove = async () => {
    const ok = await confirmDialog({
      title: `Remove ${hostPort}?`,
      message: discovered
        ? 'This endpoint was discovered from your monitors. Removing it resolves its alerts, deletes its history and tells discovery to ignore it from now on.'
        : 'Its alerts are resolved and its scan history deleted.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) remove.mutate();
  };

  return (
    <div>
      <BackLink />
      <div className="mb-5 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 items-center gap-4">
          <GradeBadge grade={e.grade} size="xl" title={e.score !== null ? `Grade ${e.grade}, score ${e.score}/100` : undefined} />
          <div className="min-w-0">
            <h1 className="line-clamp-3 text-xl font-semibold tracking-tight wrap-anywhere text-zinc-50">{endpointName(e)}</h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-zinc-500">
              <CertStatusBadge status={e.status} />
              {e.label && <span className="font-mono text-zinc-400">{hostPort}</span>}
              <Badge tone="neutral">{CERT_ENDPOINT_KIND_LABELS[e.kind]}</Badge>
              {!e.enabled && (
                <Badge tone="slate" icon={<Pause />}>
                  Paused
                </Badge>
              )}
              {e.score !== null && <span className="tabular">Score {e.score}/100</span>}
              <span>
                {e.lastScanAt ? (
                  <>
                    Scanned <span title={formatDateTime(e.lastScanAt, { year: 'numeric' })}>{relativeTime(e.lastScanAt)}</span>
                  </>
                ) : (
                  'Not scanned yet'
                )}
                {e.enabled && e.nextScanAt && e.lastScanAt && <> · next {relativeTime(e.nextScanAt)}</>}
              </span>
              {e.source !== 'manual' && <span>{CERT_SOURCE_LABELS[e.source]}</span>}
            </div>
          </div>
        </div>
        {canEdit && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" icon={<RefreshCw />} loading={scan.isPending} onClick={() => scan.mutate()}>
              {scan.isPending ? 'Scanning…' : 'Rescan'}
            </Button>
            <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
              Edit
            </Button>
            <Menu
              trigger={({ toggle: t }) => (
                <Button size="sm" icon={<Ellipsis />} onClick={t} aria-label="More actions" className="px-2" />
              )}
              items={[
                {
                  label: e.enabled ? 'Pause scanning' : 'Resume scanning',
                  icon: e.enabled ? <Pause /> : <Play />,
                  onClick: () => toggle.mutate({ enabled: !e.enabled }),
                },
                ...(e.kind === 'https' ? [{ label: 'Open in browser', icon: <ExternalLink />, onClick: () => window.open(`https://${hostPort}/`, '_blank', 'noopener') }] : []),
                ...(leaf
                  ? [
                      {
                        label: 'Copy certificate (PEM)',
                        icon: <Copy />,
                        onClick: async () => {
                          if (await copyText(leaf.pem)) toast.success('Certificate copied');
                          else toast.error('Could not copy to clipboard');
                        },
                      },
                    ]
                  : []),
                { label: 'All changes', icon: <History />, href: `/certificates/changes?show=all&endpoint=${e.id}` },
                'divider',
                { label: 'Remove endpoint', icon: <Trash2 />, danger: true, onClick: () => void onRemove() },
              ]}
            />
          </div>
        )}
      </div>

      <Callouts d={d} canEdit={canEdit} onScan={() => scan.mutate()} scanning={scan.isPending} />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-4">
          {r ? (
            <>
              <GradeCard r={r} />
              <ChainCard r={r} />
              <ProtocolCard r={r} />
            </>
          ) : (
            <Card>
              <EmptyState
                compact
                icon={e.status === 'error' ? <Unplug /> : <CircleDashed />}
                title={e.status === 'error' ? 'No successful scan yet' : 'Waiting for the first scan'}
                description={
                  e.status === 'error'
                    ? 'Opsvorn could not complete a TLS handshake with this endpoint. Check the host, port and firewall, then rescan.'
                    : 'Grades, the certificate chain and protocol support show up here after the first scan.'
                }
              />
            </Card>
          )}
          <ChangesCard d={d} />
          <HistoryCard history={d.history} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          {leaf && r && <CertificateCard leaf={leaf} r={r} />}
          {r && <RevocationCard r={r} leaf={leaf} />}
          {r?.hsts && <HstsCard h={r.hsts} />}
          <ConnectionCard e={e} r={r} />
          <RelatedCard d={d} />
        </div>
      </div>
      {editing && <EditEndpointModal endpoint={e} open onClose={() => setEditing(false)} />}
    </div>
  );
}

// ----------------------------------------------------------------------------------- callouts

function Callouts({ d, canEdit, onScan, scanning }: { d: CertEndpointDetail; canEdit: boolean; onScan: () => void; scanning: boolean }) {
  const e = d.endpoint;
  const items: ReactNode[] = [];
  if (d.alerts.length) {
    const critical = d.alerts.some((a) => a.severity === 'critical');
    items.push(
      <Callout key="alerts" tone={critical ? 'rose' : 'amber'} icon={<Bell />} title={`${pluralize(d.alerts.length, 'open alert')} for this endpoint`}>
        <ul className="flex flex-col gap-0.5">
          {d.alerts.map((a) => (
            <li key={a.id} className="flex items-baseline gap-2">
              <Link to={`/alerts/${a.id}`} className="text-zinc-200 hover:text-zinc-50 hover:underline">
                {a.summary}
              </Link>
              <span className="text-[11px] text-zinc-500">
                {a.status === 'acknowledged' ? 'acknowledged' : a.severity} · {relativeTime(a.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      </Callout>,
    );
  }
  if (e.trustProblem) {
    items.push(
      <Callout key="trust" tone="rose" icon={<ShieldAlert />} title="Clients reject this certificate">
        {e.trustProblem}
      </Callout>,
    );
  }
  if (e.status === 'error' && e.lastError) {
    items.push(
      <Callout
        key="error"
        tone="orange"
        icon={<Unplug />}
        title={e.consecutiveFailures > 1 ? `The last ${e.consecutiveFailures} scans failed` : 'The last scan failed'}
        actions={
          canEdit && (
            <Button size="xs" icon={<RefreshCw />} loading={scanning} onClick={onScan}>
              Retry
            </Button>
          )
        }
      >
        <span className="font-mono">{e.lastError}</span>
        {d.result && <span className="mt-1 block">Showing the last successful scan, from {relativeTime(d.result.at)}.</span>}
      </Callout>,
    );
  }
  if (e.status !== 'error' && e.lastError) {
    items.push(
      <Callout
        key="unavailable"
        tone="orange"
        icon={<Unplug />}
        title="Opsvorn couldn't start the last scan"
        actions={
          canEdit && (
            <Button size="xs" icon={<RefreshCw />} loading={scanning} onClick={onScan}>
              Retry
            </Button>
          )
        }
      >
        {e.lastError}
        {d.result && <span className="mt-1 block">Showing the last scan, from {relativeTime(d.result.at)}.</span>}
      </Callout>,
    );
  }
  if (!e.enabled) {
    items.push(
      <Callout key="paused" tone="sky" icon={<Pause />} title="Scanning is paused">
        The endpoint keeps its history, but it is not scanned or alerted on until you resume it.
      </Callout>,
    );
  }
  if (!items.length) return null;
  return <div className="mb-4 flex flex-col gap-2">{items}</div>;
}

// -------------------------------------------------------------------------------------- grade

const ITEM_ICONS: Record<GradeItem['status'], { icon: typeof CircleCheck; cls: string }> = {
  pass: { icon: CircleCheck, cls: 'text-emerald-400' },
  warn: { icon: TriangleAlert, cls: 'text-amber-400' },
  fail: { icon: CircleX, cls: 'text-rose-400' },
  info: { icon: Info, cls: 'text-sky-400' },
};

const GROUP_LABELS: Record<GradeItem['group'], string> = { certificate: 'Certificate', protocol: 'Protocol', http: 'HTTP' };

function GradeCard({ r }: { r: CertScanResult }) {
  const findings = r.gradeItems.filter((i) => i.status === 'fail' || i.status === 'warn').sort((a, b) => rankItem(b) - rankItem(a));
  const passed = r.gradeItems.filter((i) => i.status === 'pass' || i.status === 'info');
  const capped = findings.filter((i) => i.cap && i.cap === r.grade);
  const summary =
    r.grade === 'A+'
      ? 'Top marks: a trusted chain, modern protocols only and strict HSTS.'
      : capped.length
        ? `Capped at ${r.grade} by ${joinList(capped.map((i) => lowerFirst(i.issue ?? i.label)))}.`
        : findings.length
          ? `${pluralize(findings.length, 'finding')} cost ${100 - (r.score ?? 100)} points.`
          : 'No findings.';
  return (
    <Card>
      <CardHeader title="Grade" description={summary} />
      <div className="flex items-center gap-4 border-b border-zinc-800/70 px-4 py-3">
        <GradeBadge grade={r.grade} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-baseline justify-between text-xs">
            <span className="text-zinc-400">Score</span>
            <span className="tabular text-zinc-200">
              <span className="text-base font-semibold">{r.score ?? '—'}</span>
              <span className="text-zinc-500">/100</span>
            </span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
            <div className={clsx('h-full rounded-full', r.grade ? GRADE_BAR[r.grade] : 'bg-zinc-600')} style={{ width: `${r.score ?? 0}%` }} />
          </div>
        </div>
      </div>
      {findings.length > 0 ? (
        <ul className="divide-y divide-zinc-800/60">
          {findings.map((i) => (
            <GradeRow key={i.id} item={i} />
          ))}
        </ul>
      ) : (
        <div className="flex items-center gap-2 px-4 py-3 text-[13px] text-emerald-300">
          <CircleCheck className="size-4" />
          Every check passes.
        </div>
      )}
      {passed.length > 0 && (
        <div className="border-t border-zinc-800/70 px-4 py-3">
          <Label className="mb-2">Passed and informational</Label>
          <div className="flex flex-wrap gap-1.5">
            {passed.map((i) => {
              const { icon: Icon, cls } = ITEM_ICONS[i.status];
              return (
                <span
                  key={i.id}
                  title={i.detail}
                  className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950/40 px-2 text-xs text-zinc-300"
                >
                  <Icon className={clsx('size-3.5 shrink-0', cls)} />
                  <span className="shrink-0">{i.label}</span>
                  {i.status === 'info' || i.id === 'protocols' || i.id === 'key' || i.id === 'signature' ? (
                    <span className="truncate text-zinc-500">{i.detail.replace(/\.$/, '')}</span>
                  ) : null}
                </span>
              );
            })}
          </div>
        </div>
      )}
    </Card>
  );
}

function rankItem(i: GradeItem): number {
  return (i.status === 'fail' ? 1000 : 0) + (i.cap ? 100 - ['A+', 'A', 'B', 'C', 'D', 'F'].indexOf(i.cap) * 10 : 0) + i.impact;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "Weak key" → "weak key", but acronyms such as "SHA-1 signature" or "TLS 1.0 enabled" stay as they are. */
function lowerFirst(s: string): string {
  return /^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s;
}

function GradeRow({ item: i }: { item: GradeItem }) {
  const { icon: Icon, cls } = ITEM_ICONS[i.status];
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <Icon className={clsx('mt-0.5 size-4 shrink-0', cls)} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-[13px] font-medium text-zinc-100">{i.issue ?? i.label}</span>
          <span className="text-[11px] text-zinc-500">
            {GROUP_LABELS[i.group]} · {i.label}
          </span>
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{i.detail}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {i.cap && (
          <Badge tone={i.cap === 'F' ? 'rose' : 'amber'} title={`The grade cannot be better than ${i.cap} while this fails`}>
            Caps at {i.cap}
          </Badge>
        )}
        {i.impact > 0 && <span className="tabular w-8 text-right text-xs text-zinc-400">−{i.impact}</span>}
      </div>
    </li>
  );
}

// -------------------------------------------------------------------------------------- chain

function ChainCard({ r }: { r: CertScanResult }) {
  const sent = r.sentChain ? new Set(r.sentChain) : null;
  const inPath = new Set(r.chain.map((c) => c.fingerprint256));
  const extra = r.sentChain ? r.sentChain.filter((fp) => !inPath.has(fp)).length : 0;
  const missing = r.chainIssues.includes('incomplete');
  const aia = r.aia;
  const fetched = aia?.fetched ?? [];
  const gap = missing || (aia && !aia.completes);
  return (
    <Card>
      <CardHeader
        title="Certificate chain"
        description={
          r.trusted ? (
            <span className="text-emerald-300/90">
              Trusted · chains to {r.trustSource === 'internal' ? 'a configured internal CA' : 'a public root'}
            </span>
          ) : (
            <span className="text-rose-300/90">
              Not trusted{r.trustError ? ` (${r.trustError})` : ''}
              {aia?.completes && <span className="text-amber-300/90"> · browsers repair it via AIA</span>}
            </span>
          )
        }
        actions={
          r.chainIssues.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1">
              {r.chainIssues.map((c) => (
                <Badge key={c} tone={c === 'incomplete' || c === 'self_signed' ? 'rose' : 'amber'}>
                  {CHAIN_ISSUE_LABELS[c]}
                </Badge>
              ))}
            </div>
          )
        }
      />
      <ol className="flex flex-col p-4">
        {r.chain.map((c, i) => (
          <ChainNode
            key={c.fingerprint256}
            c={c}
            role={i === 0 ? (c.selfSigned ? 'Self-signed leaf' : 'Leaf') : c.selfSigned ? 'Root' : 'Intermediate'}
            sent={sent ? sent.has(c.fingerprint256) : null}
            last={i === r.chain.length - 1 && !gap && !fetched.length}
            defaultOpen={false}
          />
        ))}
        {fetched.map((c, i) => (
          <ChainNode key={`aia-${c.fingerprint256}`} c={c} role={c.selfSigned ? 'Root' : 'Intermediate'} sent="aia" last={i === fetched.length - 1 && !gap} defaultOpen={false} />
        ))}
        {gap && (
          <li className="flex gap-3">
            <div className="flex w-7 shrink-0 justify-center">
              <div className="flex size-7 items-center justify-center rounded-full border border-dashed border-rose-500/50 text-rose-300">
                <CircleAlert className="size-3.5" />
              </div>
            </div>
            <div className="min-w-0 flex-1 rounded-lg border border-dashed border-rose-500/40 bg-rose-500/[0.04] px-3 py-2.5">
              <div className="text-[13px] font-medium text-rose-200">{aia?.completes ? 'Intermediate not served' : 'Missing intermediate'}</div>
              {aia?.completes ? (
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">
                  The server does not send {fetched.length === 1 ? 'the intermediate above' : 'the intermediates above'}. Opsvorn downloaded{' '}
                  {fetched.length === 1 ? 'it' : 'them'} from the AIA URL <span className="font-mono break-all text-zinc-300">{aia.url}</span> and the chain then
                  reaches <span className="text-zinc-200">“{aia.root}”</span>. Browsers recover the same way, but API clients, mobile apps and curl fail.
                  Install the full chain on the server.
                </p>
              ) : (
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">
                  The server does not send the certificate that links{' '}
                  <span className="text-zinc-200">“{(fetched[fetched.length - 1] ?? r.chain[r.chain.length - 1])?.issuerCommonName ?? 'its issuer'}”</span> to a
                  trusted root
                  {aia ? (
                    <>
                      , and the AIA URL does not repair the chain: <span className="text-zinc-300">{aia.error ?? 'no trusted root was reached'}</span>.
                    </>
                  ) : (
                    '. Browsers often recover by fetching it, but API clients, mobile apps and curl fail.'
                  )}{' '}
                  Install the full chain on the server.
                </p>
              )}
            </div>
          </li>
        )}
      </ol>
      {extra > 0 && (
        <div className="border-t border-zinc-800/70 px-4 py-2.5 text-xs text-amber-300/90">
          The server also sends {pluralize(extra, 'certificate')} that {extra === 1 ? 'is' : 'are'} not part of the trust path.
        </div>
      )}
    </Card>
  );
}

function ChainNode({ c, role, sent, last, defaultOpen }: { c: CertificateInfo; role: string; sent: boolean | 'aia' | null; last: boolean; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const tone = expiryTone(c.notAfter);
  const isLeaf = role.includes('Leaf') || role.includes('leaf');
  return (
    <li className="flex gap-3">
      <div className="flex w-7 shrink-0 flex-col items-center">
        <div
          className={clsx(
            'flex size-7 shrink-0 items-center justify-center rounded-full border',
            isLeaf ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-zinc-700 bg-zinc-900 text-zinc-400',
          )}
        >
          {isLeaf ? <ShieldCheck className="size-3.5" /> : <Link2 className="size-3.5" />}
        </div>
        {!last && <div className="w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={clsx('min-w-0 flex-1', !last && 'pb-3')}>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/30">
          <button type="button" onClick={() => setOpen(!open)} className="flex w-full cursor-pointer items-start gap-3 px-3 py-2.5 text-left">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{role}</span>
                {sent === true && <Badge tone="neutral">Sent by server</Badge>}
                {sent === false && <Badge tone="sky">From trust store</Badge>}
                {sent === 'aia' && <Badge tone="amber">Downloaded via AIA</Badge>}
              </div>
              <div className="mt-0.5 truncate text-[13px] font-medium text-zinc-100">{c.commonName ?? c.subject}</div>
              <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-zinc-500">
                <span>{c.selfSigned ? 'Self-signed' : <>Issued by {c.issuerCommonName ?? c.issuerOrganization ?? c.issuer}</>}</span>
                <span>{keyLabel(c)}</span>
                <span>{c.signatureAlgorithm}</span>
                <span className={clsx('tabular', tone === 'rose' ? 'text-rose-300' : tone === 'amber' ? 'text-amber-300' : undefined)}>
                  {formatDate(c.notBefore)} – {formatDate(c.notAfter)}
                </span>
              </div>
            </div>
            {open ? <ChevronDown className="mt-1 size-4 shrink-0 text-zinc-500" /> : <ChevronRight className="mt-1 size-4 shrink-0 text-zinc-500" />}
          </button>
          {open && (
            <div className="flex flex-col gap-3 border-t border-zinc-800 px-3 py-3">
              <DescriptionList
                items={[
                  ['Subject', <span className="font-mono text-xs break-all">{c.subject}</span>],
                  ['Issuer', <span className="font-mono text-xs break-all">{c.issuer}</span>],
                  ['Serial', <span className="font-mono text-xs break-all">{c.serial}</span>],
                  [
                    'SHA-256',
                    <span className="flex items-start gap-1">
                      <span className="font-mono text-xs break-all">{c.fingerprint256}</span>
                      <CopyButton text={c.fingerprint256} size="xs" />
                    </span>,
                  ],
                  c.sans.length > 0 && ['Names', <NameList names={c.sans} />],
                  c.ocspUrls.length > 0 && ['OCSP', <span className="font-mono text-xs break-all">{c.ocspUrls.join(', ')}</span>],
                  c.caIssuerUrls.length > 0 && ['CA issuers', <span className="font-mono text-xs break-all">{c.caIssuerUrls.join(', ')}</span>],
                  !!c.crlUrls?.length && ['CRL', <span className="font-mono text-xs break-all">{c.crlUrls.join(', ')}</span>],
                ]}
              />
              <CodeBlock code={c.pem.trim()} label="PEM" className="max-h-56" />
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function NameList({ names, max = 8 }: { names: string[]; max?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? names : names.slice(0, max);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((n) => (
        <span key={n} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[11px] text-zinc-300">
          {n}
        </span>
      ))}
      {names.length > max && (
        <button type="button" onClick={() => setAll(!all)} className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200">
          {all ? 'Show fewer' : `+${names.length - max} more`}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------- protocols

function protocolState(v: TlsVersion, on: boolean | null): { text: string; cls: string } {
  if (on === null) return { text: 'Unknown', cls: 'text-zinc-500' };
  const legacy = v === 'TLSv1' || v === 'TLSv1.1';
  if (legacy) return on ? { text: 'Enabled', cls: 'text-rose-300' } : { text: 'Disabled', cls: 'text-emerald-300' };
  if (on) return { text: 'Enabled', cls: 'text-emerald-300' };
  return v === 'TLSv1.3' ? { text: 'Not supported', cls: 'text-amber-300' } : { text: 'Disabled', cls: 'text-zinc-400' };
}

function ProtocolCard({ r }: { r: CertScanResult }) {
  const ciphers: Array<{ label: string; v: boolean | null; good: boolean; hint: string }> = [
    { label: 'Forward secrecy', v: r.ciphers.forwardSecrecy, good: true, hint: 'ECDHE/DHE key exchange' },
    { label: 'Static RSA key exchange', v: r.ciphers.rsaKeyExchange, good: false, hint: 'No forward secrecy' },
    { label: 'CBC-mode suites', v: r.ciphers.cbc, good: false, hint: 'Prefer AEAD suites' },
    { label: 'Anonymous or NULL suites', v: r.ciphers.anonymous, good: false, hint: 'No authentication or encryption' },
  ];
  return (
    <Card>
      <CardHeader title="Protocols and ciphers" description="Versions and cipher families the server accepts, probed one handshake at a time." />
      <div className="grid grid-cols-2 gap-px border-b border-zinc-800/70 bg-zinc-800/70 sm:grid-cols-4">
        {TLS_VERSIONS.map((v) => {
          const s = protocolState(v, r.protocols[v]);
          return (
            <div key={v} className="bg-zinc-900 px-4 py-3">
              <div className="text-xs text-zinc-500">{TLS_VERSION_LABELS[v]}</div>
              <div className={clsx('mt-0.5 text-[13px] font-medium', s.cls)}>{s.text}</div>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-1 gap-x-6 gap-y-4 p-4 md:grid-cols-2">
        <div>
          <Label className="mb-2">Cipher support</Label>
          <ul className="flex flex-col gap-1.5">
            {ciphers.map((c) => {
              const ok = c.v === null ? null : c.v === c.good;
              return (
                <li key={c.label} className="flex items-center justify-between gap-3 text-[13px]">
                  <span className="text-zinc-300" title={c.hint}>
                    {c.label}
                  </span>
                  <span className={clsx('flex items-center gap-1 text-xs', ok === null ? 'text-zinc-500' : ok ? 'text-emerald-300' : c.label.startsWith('Anonymous') ? 'text-rose-300' : 'text-amber-300')}>
                    {ok === null ? 'Unknown' : c.v ? 'Accepted' : 'Not accepted'}
                    {ok !== null && (ok ? <CircleCheck className="size-3.5" /> : <TriangleAlert className="size-3.5" />)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <div>
          <Label className="mb-2">Negotiated</Label>
          <DescriptionList
            className="grid-cols-[minmax(90px,auto)_1fr]"
            items={[
              ['Protocol', r.protocol ? (TLS_VERSION_LABELS[r.protocol as TlsVersion] ?? r.protocol) : '—'],
              ['Cipher', <span className="font-mono text-xs break-all">{r.cipher ?? '—'}</span>],
              ['Key exchange', r.keyExchange ?? '—'],
              ['ALPN', r.alpn ?? <span className="text-zinc-500">none</span>],
            ]}
          />
        </div>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------ changes, runs

function ChangesCard({ d }: { d: CertEndpointDetail }) {
  return (
    <Card>
      <CardHeader
        title="Changes"
        description="Renewals, replacements, issuer and key changes, trust and grade shifts."
        actions={
          d.changes.length > 0 && (
            <Link to={`/certificates/changes?show=all&endpoint=${d.endpoint.id}`} className="text-xs text-accent-300 hover:text-accent-200">
              View all
            </Link>
          )
        }
      />
      {d.changes.length ? (
        <div className="divide-y divide-zinc-800/60">
          {d.changes.slice(0, 8).map((c) => (
            <ChangeItem key={c.id} change={c} showEndpoint={false} />
          ))}
        </div>
      ) : (
        <p className="px-4 py-4 text-xs text-zinc-500">No changes recorded yet.</p>
      )}
    </Card>
  );
}

function HistoryCard({ history }: { history: CertScanRun[] }) {
  return (
    <Card>
      <CardHeader title="Scan history" description="Consecutive scans with the same outcome are folded into one row." />
      {history.length ? (
        <Table>
          <THead>
            <TH>When</TH>
            <TH>Result</TH>
            <TH>Grade</TH>
            <TH>Certificate</TH>
            <TH>Protocol</TH>
            <TH className="text-right">Time</TH>
          </THead>
          <tbody>
            {history.slice(0, 30).map((h) => (
              <TR key={h.id}>
                <TD className="whitespace-nowrap">
                  <span className="text-zinc-300" title={formatDateTime(h.lastAt, { year: 'numeric' })}>
                    {relativeTime(h.lastAt)}
                  </span>
                  {h.count > 1 && (
                    <span className="tabular ml-1.5 text-[11px] text-zinc-500" title={`${h.count} scans since ${formatDateTime(h.at)}`}>
                      ×{h.count}
                    </span>
                  )}
                </TD>
                <TD className="max-w-64">
                  {h.ok ? (
                    <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
                      <CircleCheck className="size-3.5" />
                      OK
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-orange-300" title={h.error ?? undefined}>
                      <Unplug className="size-3.5 shrink-0" />
                      <span className="truncate">{h.error ?? 'Failed'}</span>
                    </span>
                  )}
                </TD>
                <TD>{h.ok ? <GradeBadge grade={h.grade} size="sm" /> : <span className="text-zinc-600">—</span>}</TD>
                <TD className="max-w-64">
                  {h.serial ? (
                    <div className="leading-tight">
                      <div className="truncate text-xs text-zinc-300" title={h.issuer ?? undefined}>
                        {h.issuer ?? '—'}
                      </div>
                      <div className="tabular truncate text-[11px] text-zinc-500" title={h.fingerprint ?? undefined}>
                        until {formatDate(h.notAfter)} · {shortFingerprint(h.fingerprint)}
                      </div>
                    </div>
                  ) : (
                    <span className="text-zinc-600">—</span>
                  )}
                </TD>
                <TD className="whitespace-nowrap text-xs text-zinc-400">{h.protocol ? (TLS_VERSION_LABELS[h.protocol as TlsVersion] ?? h.protocol) : '—'}</TD>
                <TD className="tabular text-right text-xs whitespace-nowrap text-zinc-500">{h.durationMs} ms</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <p className="px-4 py-4 text-xs text-zinc-500">No scans yet.</p>
      )}
    </Card>
  );
}

// -------------------------------------------------------------------------------- right column

function Yes({ ok, yes, no, warn, title }: { ok: boolean; yes: ReactNode; no: ReactNode; warn?: boolean; title?: string }) {
  return (
    <span title={title} className={clsx('inline-flex items-center gap-1', ok ? 'text-emerald-300' : warn ? 'text-amber-300' : 'text-rose-300')}>
      {ok ? <CircleCheck className="size-3.5" /> : warn ? <TriangleAlert className="size-3.5" /> : <CircleX className="size-3.5" />}
      {ok ? yes : no}
    </span>
  );
}

function CertificateCard({ leaf, r }: { leaf: CertificateInfo; r: CertScanResult }) {
  const trustIssue = r.gradeItems.find((i) => i.id === 'trust' && i.status === 'fail')?.issue;
  return (
    <Card>
      <CardHeader title="Certificate" description={leaf.commonName ?? leaf.subject} />
      <div className="flex flex-col gap-4 p-4">
        <div className="flex items-end justify-between gap-3">
          <ExpiryCell notAfter={leaf.notAfter} showDate={false} />
          <span className="text-[11px] text-zinc-500">{formatDateTime(leaf.notAfter, { year: 'numeric' })}</span>
        </div>
        <LifetimeBar notBefore={leaf.notBefore} notAfter={leaf.notAfter} />
        <DescriptionList
          className="grid-cols-[minmax(84px,auto)_1fr]"
          items={[
            [
              'Trust',
              r.trusted ? (
                <Yes ok yes={r.trustSource === 'internal' ? 'Trusted (internal CA)' : 'Trusted'} no="" />
              ) : (
                <Yes ok={false} yes="" no={trustIssue ?? (r.trustError === 'CERT_HAS_EXPIRED' ? 'Certificate expired' : 'Untrusted')} title={r.trustError ?? undefined} />
              ),
            ],
            ['Hostname', <Yes ok={r.hostnameMatch} yes="Matches" no={r.servername ? `Does not cover ${r.servername}` : 'Mismatch'} title={r.hostnameError ?? undefined} />],
            ['Issuer', leaf.issuerOrganization && leaf.issuerCommonName ? `${leaf.issuerOrganization} · ${leaf.issuerCommonName}` : (leaf.issuerCommonName ?? leaf.issuer)],
            leaf.organization && ['Organization', leaf.organization],
            ['Names', leaf.sans.length ? <NameList names={leaf.sans} max={6} /> : <span className="text-zinc-500">No subjectAltName</span>],
            ['Key', keyLabel(leaf)],
            ['Signature', leaf.signatureAlgorithm],
            ['Serial', <span className="font-mono text-xs break-all">{leaf.serial}</span>],
            [
              'SHA-256',
              <span className="flex items-center gap-1">
                <span className="font-mono text-xs" title={leaf.fingerprint256}>
                  {shortFingerprint(leaf.fingerprint256)}
                </span>
                <CopyButton text={leaf.fingerprint256} size="xs" />
              </span>,
            ],
          ]}
        />
      </div>
    </Card>
  );
}

function RevocationCard({ r, leaf }: { r: CertScanResult; leaf: CertificateInfo | null }) {
  const o = r.ocsp;
  const status =
    o.status === 'good' ? (
      <Yes ok yes="Not revoked" no="" />
    ) : o.status === 'revoked' ? (
      <Yes ok={false} yes="" no={`Revoked ${o.revokedAt ? formatDate(o.revokedAt) : ''}${o.revocationReason ? ` (${o.revocationReason})` : ''}`} />
    ) : o.status === 'unknown' ? (
      <Yes ok={false} warn yes="" no="Unknown" />
    ) : (
      <span className="text-zinc-500">{leaf?.ocspUrls.length ? 'Not checked' : 'No OCSP responder'}</span>
    );
  const c = r.crl;
  const crlStatus = !c ? null : c.status === 'good' ? (
    <Yes ok yes="Not revoked" no="" title={c.verified ? 'CRL signature verified with the issuer certificate' : undefined} />
  ) : c.status === 'revoked' ? (
    <Yes ok={false} yes="" no={`Revoked ${c.revokedAt ? formatDate(c.revokedAt) : ''}${c.revocationReason ? ` (${c.revocationReason})` : ''}`} />
  ) : (
    <Yes ok={false} warn yes="" no="Unknown" />
  );
  const crlUrl = c?.url ?? leaf?.crlUrls?.[0];
  return (
    <Card>
      <CardHeader title="Revocation" />
      <div className="p-4">
        <DescriptionList
          className="grid-cols-[minmax(84px,auto)_1fr]"
          items={[
            ['OCSP status', status],
            ['Stapling', <Yes ok={o.stapled} warn yes="Stapled" no="Not stapled" />],
            o.producedAt !== null && ['Produced', formatDateTime(o.producedAt, { year: 'numeric' })],
            o.nextUpdate !== null && ['Next update', formatDateTime(o.nextUpdate, { year: 'numeric' })],
            o.error && ['Note', <span className="text-xs text-zinc-400">{o.error}</span>],
            leaf?.ocspUrls[0] && ['Responder', <span className="font-mono text-xs break-all">{leaf.ocspUrls[0]}</span>],
            c && ['CRL status', crlStatus],
            c?.thisUpdate != null && ['CRL issued', formatDateTime(c.thisUpdate, { year: 'numeric' })],
            c?.nextUpdate != null && ['CRL next', formatDateTime(c.nextUpdate, { year: 'numeric' })],
            c?.error && ['CRL note', <span className="text-xs text-zinc-400">{c.error}</span>],
            crlUrl && [
              'CRL',
              <span className="font-mono text-xs break-all">
                {crlUrl}
                {!c && (
                  <span className="ml-1 font-sans text-zinc-500">{o.status === 'good' || o.status === 'revoked' ? '(not needed: OCSP answered)' : '(not checked)'}</span>
                )}
              </span>,
            ],
          ]}
        />
      </div>
    </Card>
  );
}

function HstsCard({ h }: { h: NonNullable<CertScanResult['hsts']> }) {
  return (
    <Card>
      <CardHeader title="HTTP Strict Transport Security" actions={h.preloadReady && <Badge tone="emerald">Preload ready</Badge>} />
      <div className="flex flex-col gap-3 p-4">
        {h.error ? (
          <p className="text-xs text-zinc-400">The HTTP request failed ({h.error}), so HSTS was not checked.</p>
        ) : h.header ? (
          <>
            <code className="block rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-1.5 font-mono text-[11px] break-all text-zinc-300">{h.header}</code>
            <DescriptionList
              className="grid-cols-[minmax(84px,auto)_1fr]"
              items={[
                ['max-age', <Yes ok={(h.maxAge ?? 0) >= 180 * 86_400} warn yes={formatSeconds(h.maxAge)} no={`${formatSeconds(h.maxAge)} (short)`} />],
                ['Subdomains', <Yes ok={h.includeSubDomains} warn yes="Included" no="Not included" />],
                ['Preload', h.preload ? 'Requested' : <span className="text-zinc-500">Not requested</span>],
                h.httpStatus !== null && ['HTTP status', <span className="tabular">{h.httpStatus}</span>],
              ]}
            />
          </>
        ) : (
          <div className="flex items-start gap-2 text-xs text-amber-300">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            <span>
              No Strict-Transport-Security header{h.httpStatus !== null ? ` (HTTP ${h.httpStatus})` : ''}. First visits can be downgraded to plain HTTP.
            </span>
          </div>
        )}
      </div>
    </Card>
  );
}

function ConnectionCard({ e, r }: { e: CertEndpoint; r: CertScanResult | null }) {
  return (
    <Card>
      <CardHeader title="Connection" />
      <div className="p-4">
        <DescriptionList
          className="grid-cols-[minmax(84px,auto)_1fr]"
          items={[
            ['Endpoint', <span className="font-mono text-xs">{formatHostPort(e.host, e.port)}</span>],
            ['SNI', <span className="font-mono text-xs">{e.servername || r?.servername || e.host}</span>],
            ['Connect to', e.address ? <span className="font-mono text-xs">{e.address}</span> : <span className="text-zinc-500">Resolved from DNS</span>],
            r?.address && ['Connected', <span className="font-mono text-xs">{r.address}</span>],
            e.scannedFrom && ['From', <LocationTag id={e.scannedFrom} />],
            ['Protocol', e.kind === 'https' ? 'HTTPS (handshake and HSTS)' : e.kind === 'tls' ? 'TLS handshake only' : `${CERT_ENDPOINT_KIND_LABELS[e.kind]} (plain text upgraded to TLS)`],
            r && ['Scan time', <span className="tabular">{r.durationMs} ms</span>],
            e.consecutiveFailures > 0 && ['Failures', <span className="tabular text-orange-300">{e.consecutiveFailures} in a row</span>],
          ]}
        />
      </div>
    </Card>
  );
}

function RelatedCard({ d }: { d: CertEndpointDetail }) {
  const e = d.endpoint;
  return (
    <Card>
      <CardHeader title="Ownership" />
      <div className="p-4">
        <DescriptionList
          className="grid-cols-[minmax(84px,auto)_1fr]"
          items={[
            [
              'Service',
              e.serviceId ? (
                <Link to={`/services/${e.serviceId}`} className="text-accent-300 hover:text-accent-200">
                  {e.serviceName ?? 'Service'}
                </Link>
              ) : (
                <UnownedLabel />
              ),
            ],
            d.domain && [
              'Domain',
              <span className="flex flex-wrap items-baseline gap-x-2">
                <Link to={`/certificates/domains?domain=${d.domain.id}`} className="text-accent-300 hover:text-accent-200">
                  {d.domain.domain}
                </Link>
                {d.domain.expiresAt !== null && <span className="text-[11px] text-zinc-500">registration until {formatDate(d.domain.expiresAt)}</span>}
              </span>,
            ],
            d.monitors.length > 0 && [
              'Monitors',
              <ul className="flex flex-col gap-0.5">
                {d.monitors.map((m) => (
                  <li key={m.id}>
                    <Link to={`/monitors/${m.id}`} className="text-accent-300 hover:text-accent-200">
                      {m.name}
                    </Link>
                    <span className="ml-1.5 text-[11px] text-zinc-500">{m.type}</span>
                  </li>
                ))}
              </ul>,
            ],
            e.tags.length > 0 && [
              'Tags',
              <div className="flex flex-wrap gap-1">
                {e.tags.map((t) => (
                  <Badge key={t}>{t}</Badge>
                ))}
              </div>,
            ],
            ['Source', CERT_SOURCE_LABELS[e.source] + (e.orphaned ? ' (monitor deleted)' : '')],
            ['Added', formatDate(e.createdAt)],
          ]}
        />
      </div>
    </Card>
  );
}
