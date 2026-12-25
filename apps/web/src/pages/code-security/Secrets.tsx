import type { CodeSecretSummary } from '@shared/codesec';
import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, History, KeyRound, ShieldCheck, ShieldOff } from 'lucide-react';
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useBulkUpdateFindings, useCodeRepos, useCodeSecrets } from './api';
import { VALIDATION_LABELS } from './FindingDetail';
import { CodeSecHeader, CodeSeverityBadge, FindingStateBadge, isActive, PathLine, useParam } from './util';

const STRONG_VALIDATION = new Set(['checksum', 'format', 'pair']);

export default function Secrets() {
  useDocumentTitle('Secrets · Code security');
  const [show, setShow] = useParam('show', 'active');
  const [repo, setRepo] = useParam('repo');
  const repos = useCodeRepos();
  const q = useCodeSecrets({ repo: repo || undefined, active: show === 'active' ? true : undefined });
  const items = q.data ?? [];
  const activeCount = items.filter((s) => s.active).length;
  const verified = items.filter((s) => s.active && STRONG_VALIDATION.has(s.validation)).length;
  const inHistory = items.filter((s) => s.locations.some((l) => l.history)).length;
  const providers = new Set(items.map((s) => s.detectorName)).size;
  return (
    <>
      <CodeSecHeader tab="secrets" />
      <p className="-mt-2 mb-4 max-w-3xl text-[13px] text-zinc-500">
        Each credential appears once however many files, branches or commits contain it. Opsvorn keeps a masked preview and a keyed hash, never the value. Rotate a leaked
        credential at its provider, then mark it revoked here to close every location at once.
      </p>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Active secrets" value={formatNumber(activeCount)} tone={activeCount ? 'rose' : 'emerald'} icon={<KeyRound />} />
        <Stat label="Structurally verified" value={formatNumber(verified)} tone={verified ? 'amber' : 'neutral'} sub="Checksum, decoded format or key pair" icon={<ShieldCheck />} />
        <Stat label="Found in git history" value={formatNumber(inHistory)} sub="Removed from code but still in commits" icon={<History />} />
        <Stat label="Credential types" value={formatNumber(providers)} />
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl
          size="sm"
          options={[
            { value: 'active', label: 'Active' },
            { value: 'all', label: 'All' },
          ]}
          value={show === 'all' ? 'all' : 'active'}
          onChange={(v) => setShow(v === 'active' ? null : v)}
        />
        <Select
          inputSize="sm"
          className="w-52"
          aria-label="Repository"
          placeholder="All repositories"
          value={repo}
          onChange={(e) => setRepo(e.target.value || null)}
          options={(repos.data ?? []).map((r) => ({ value: r.id, label: r.name }))}
        />
      </div>
      <Card className="overflow-hidden">
        {q.isLoading ? (
          <LoadingState />
        ) : q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : !items.length ? (
          <EmptyState
            icon={<ShieldCheck />}
            title={show === 'active' ? 'No active secrets' : 'No secrets found'}
            description="Secret detection runs on every opsvorn-scan upload, including git history with --history."
          />
        ) : (
          <SecretsTable items={items} />
        )}
      </Card>
    </>
  );
}

function SecretsTable({ items }: { items: CodeSecretSummary[] }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (hash: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  return (
    <Table>
      <THead>
        <TH className="w-8">
          <span className="sr-only">Expand</span>
        </TH>
        <TH>Secret</TH>
        <TH className="w-24">Severity</TH>
        <TH>Where</TH>
        <TH>First seen</TH>
        <TH className="text-right">
          <span className="sr-only">Actions</span>
        </TH>
      </THead>
      <tbody>
        {items.map((s) => {
          const expanded = open.has(s.hash);
          return (
            <Fragment key={s.hash}>
              <TR className={clsx(!s.active && 'opacity-70')}>
                <TD>
                  <button
                    type="button"
                    onClick={() => toggle(s.hash)}
                    aria-expanded={expanded}
                    aria-label={`${expanded ? 'Hide' : 'Show'} locations of ${s.detectorName} ${s.preview}`}
                    className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                  >
                    {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                  </button>
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-zinc-100">{s.detectorName}</span>
                    {!s.active && <Badge tone="emerald">Closed</Badge>}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
                    <code className="rounded bg-zinc-800/80 px-1 py-px font-mono text-zinc-300">{s.preview}</code>
                    <span>{s.length} chars</span>
                    <span className={clsx(STRONG_VALIDATION.has(s.validation) && 'text-amber-300/90')}>{VALIDATION_LABELS[s.validation]}</span>
                  </div>
                </TD>
                <TD>
                  <CodeSeverityBadge severity={s.severity} />
                </TD>
                <TD className="text-xs text-zinc-400">
                  {pluralize(s.locations.length, 'location')} in {s.repos.join(', ')}
                  {s.commits > 0 && <div className="text-[11px] text-zinc-500">{pluralize(s.commits, 'commit')} in history</div>}
                </TD>
                <TD className="text-xs text-zinc-500">
                  <RelativeTime value={s.firstSeenAt} />
                </TD>
                <TD className="text-right">
                  <SecretActions s={s} />
                </TD>
              </TR>
              {expanded && (
                <tr className="border-b border-zinc-800/60 bg-zinc-950/40">
                  <td />
                  <td colSpan={5} className="px-3 pt-1 pb-3">
                    <ul className="divide-y divide-zinc-800/50 rounded-lg border border-zinc-800/80">
                      {s.locations.map((l) => (
                        <li key={l.findingId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                          <Link to={`/code-security/findings/${l.findingId}`} className="min-w-0 flex-1 hover:underline">
                            <span className="text-zinc-400">{l.repo}</span> <span className="font-mono text-zinc-500">{l.branch}</span>{' '}
                            <PathLine path={l.path} line={l.line} />
                          </Link>
                          {l.history && (
                            <Badge tone="slate" icon={<History />}>
                              History only
                            </Badge>
                          )}
                          <FindingStateBadge state={l.state} />
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

function SecretActions({ s }: { s: CodeSecretSummary }) {
  const canTriage = useCan('responder');
  const bulk = useBulkUpdateFindings();
  const openIds = s.locations.filter((l) => isActive(l.state)).map((l) => l.findingId);
  const revoke = async () => {
    const ok = await confirmDialog({
      title: `Mark ${s.detectorName} ${s.preview} as revoked?`,
      message: `This closes ${pluralize(openIds.length, 'open location')} with the reason "revoked". Rotate the credential at the provider first: anyone with access to the repository or its history may have copied it.`,
      confirmLabel: 'Mark revoked',
    });
    if (ok) bulk.mutate({ ids: openIds.slice(0, 200), ignore: { reason: 'revoked', comment: `Credential ${s.preview} revoked at the provider` } });
  };
  return (
    <div className="flex items-center justify-end gap-1.5">
      <Link to={`/code-security/findings?secret=${s.hash}&state=all`} className="text-xs text-zinc-400 hover:text-zinc-100">
        Findings
      </Link>
      {canTriage && openIds.length > 0 && (
        <Button size="xs" variant="ghost" icon={<ShieldOff />} loading={bulk.isPending} onClick={() => void revoke()}>
          Mark revoked
        </Button>
      )}
    </div>
  );
}
