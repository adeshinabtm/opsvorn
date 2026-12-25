// Registered domains: registration expiry and status from RDAP, DNSSEC, CAA and the CT watch.
import { DAY_MS, domainStatusProblem, type CertDomain, type DomainStatus } from '@shared/certs';
import { clsx } from 'clsx';
import { CalendarClock, Ellipsis, Globe, Pencil, Plus, RefreshCw, ShieldAlert, Telescope, Trash2, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { DescriptionList, EmptyState, QueryState, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Drawer, Menu, type MenuItem } from '../../components/overlay';
import { Badge, Button, Card, ExternalA, IconButton, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCertDomains, useCheckDomain, useDeleteDomain, usePollCt } from './api';
import { DomainModal } from './dialogs';
import { Callout, CertsHeader, DOMAIN_STATUS_LABELS, DomainStatusBadge, ExpiryCell, Label, SortTH, UnownedLabel, useParam, type Sort } from './util';

const SORT_KEYS = ['domain', 'status', 'expires', 'endpoints', 'checked'] as const;
type SortKey = (typeof SORT_KEYS)[number];
const DEFAULT_DIR: Record<SortKey, 'asc' | 'desc'> = { domain: 'asc', status: 'desc', expires: 'asc', endpoints: 'desc', checked: 'desc' };
const STATUS_RANK: Record<DomainStatus, number> = { ok: 0, pending: 1, warning: 2, error: 3, critical: 4 };
const STATUS_ORDER: DomainStatus[] = ['critical', 'warning', 'error', 'pending', 'ok'];

export default function CertDomains() {
  useDocumentTitle('Domains');
  const canEdit = useCan('responder');
  const q = useCertDomains();
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <CertsHeader
        tab="domains"
        actions={
          canEdit && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
              Add domain
            </Button>
          )
        }
      />
      <QueryState query={q}>{(domains) => <DomainsView domains={domains} canEdit={canEdit} onAdd={() => setAdding(true)} />}</QueryState>
      {adding && <DomainModal open onClose={() => setAdding(false)} />}
    </div>
  );
}

/** Row and drawer actions for one domain. */
function useDomainActions(canEdit: boolean, onEdit: (d: CertDomain) => void, onRemoved?: () => void) {
  const check = useCheckDomain();
  const poll = usePollCt();
  const remove = useDeleteDomain(onRemoved);
  const items = (d: CertDomain): MenuItem[] =>
    canEdit
      ? [
          { label: 'Check registration', icon: <RefreshCw />, onClick: () => check.mutate(d.id) },
          ...(d.watchCt ? [{ label: 'Poll CT logs', icon: <Telescope />, onClick: () => poll.mutate(d) }] : []),
          { label: 'Edit', icon: <Pencil />, onClick: () => onEdit(d) },
          'divider',
          { label: 'Remove', icon: <Trash2 />, danger: true, onClick: () => void confirmRemove(d) },
        ]
      : [];
  const confirmRemove = async (d: CertDomain) => {
    const ok = await confirmDialog({
      title: `Stop tracking ${d.domain}?`,
      message:
        d.source === 'auto'
          ? 'Its registration alerts are resolved and CT entries deleted. Discovery will not add it again.'
          : 'Its registration alerts are resolved and its certificate transparency entries deleted.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) remove.mutate(d);
  };
  return { items, check, poll, confirmRemove };
}

function DomainsView({ domains, canEdit, onAdd }: { domains: CertDomain[]; canEdit: boolean; onAdd: () => void }) {
  const [text, setText] = useState('');
  const [status, setStatus] = useParam('status');
  const [rawSort, setSortKey] = useParam('sort', 'expires');
  const [rawDir, setDir] = useParam('dir');
  const [openId, setOpenId] = useParam('domain');
  const [editing, setEditing] = useState<CertDomain | null>(null);
  const { items } = useDomainActions(canEdit, setEditing);

  const sortKey: SortKey = (SORT_KEYS as readonly string[]).includes(rawSort) ? (rawSort as SortKey) : 'expires';
  const sort: Sort<SortKey> = { key: sortKey, dir: rawDir === 'asc' || rawDir === 'desc' ? rawDir : DEFAULT_DIR[sortKey] };
  const onSort = (k: SortKey) => {
    if (k === sort.key) setDir(sort.dir === 'asc' ? 'desc' : 'asc');
    else {
      setSortKey(k);
      setDir(null);
    }
  };

  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    const filtered = domains.filter(
      (d) => (!status || d.status === status) && (!q || [d.domain, d.registrar, d.serviceName, ...d.nameservers].some((v) => v?.toLowerCase().includes(q))),
    );
    const val = (d: CertDomain): string | number | null => {
      switch (sort.key) {
        case 'domain':
          return d.domain;
        case 'status':
          return STATUS_RANK[d.status];
        case 'expires':
          return d.expiresAt;
        case 'endpoints':
          return d.endpoints;
        case 'checked':
          return d.lastCheckedAt;
      }
    };
    const mul = sort.dir === 'asc' ? 1 : -1;
    return filtered.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va === null || vb === null) return va === vb ? a.domain.localeCompare(b.domain) : va === null ? 1 : -1;
      const c = va < vb ? -1 : va > vb ? 1 : 0;
      return c * mul || a.domain.localeCompare(b.domain);
    });
  }, [domains, text, status, sort.key, sort.dir]);

  const open = openId ? domains.find((d) => d.id === openId || d.domain === openId) : undefined;

  if (!domains.length) {
    return (
      <Card>
        <EmptyState
          icon={<Globe />}
          title="No domains tracked yet"
          description="Opsvorn adds the registrable domain of every endpoint it discovers. Add one by hand to watch its registration expiry, nameservers, DNSSEC and certificate transparency logs."
          action={
            canEdit && (
              <Button variant="primary" icon={<Plus />} onClick={onAdd}>
                Add domain
              </Button>
            )
          }
        />
      </Card>
    );
  }

  return (
    <>
      <DomainStats domains={domains} />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
          <SearchInput value={text} onChange={setText} placeholder="Search domain, registrar, nameserver…" className="sm:w-72" />
          <Select
            inputSize="sm"
            className="w-40"
            aria-label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            placeholder="Any status"
            options={STATUS_ORDER.map((s) => ({ value: s, label: `${DOMAIN_STATUS_LABELS[s]} (${domains.filter((d) => d.status === s).length})` }))}
          />
          {(text || status) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setText('');
                setStatus(null);
              }}
            >
              Clear
            </Button>
          )}
          <span className="tabular ml-auto text-xs text-zinc-500">{text || status ? `${rows.length} of ${domains.length}` : pluralize(domains.length, 'domain')}</span>
        </div>
        {rows.length ? (
          <Table>
            <THead>
              <SortTH k="domain" label="Domain" sort={sort} onSort={onSort} />
              <SortTH k="status" label="Status" sort={sort} onSort={onSort} />
              <TH priority={2}>Registrar</TH>
              <SortTH k="expires" label="Registration" sort={sort} onSort={onSort} />
              <SortTH k="endpoints" label="Endpoints" sort={sort} onSort={onSort} />
              <TH>Transparency</TH>
              <TH priority={3}>DNSSEC</TH>
              <SortTH k="checked" label="Checked" sort={sort} onSort={onSort} className="text-right" />
              {canEdit && <TH className="w-10" />}
            </THead>
            <tbody>
              {rows.map((d) => (
                <DomainRow key={d.id} d={d} onOpen={() => setOpenId(d.id)} menu={canEdit ? items(d) : null} />
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact title="No domains match" description="Try a different search or status." />
        )}
      </Card>
      {open && <DomainDrawer d={open} canEdit={canEdit} onClose={() => setOpenId(null)} onEdit={() => setEditing(open)} />}
      {editing && <DomainModal domain={editing} open onClose={() => setEditing(null)} />}
    </>
  );
}

function DomainStats({ domains }: { domains: CertDomain[] }) {
  const now = Date.now();
  const expiring = domains.filter((d) => d.expiresAt !== null && d.expiresAt - now <= 30 * DAY_MS);
  const expired = expiring.filter((d) => d.expiresAt! <= now).length;
  const problems = domains.filter((d) => domainStatusProblem(d.statuses)).length;
  const failed = domains.filter((d) => d.status === 'error').length;
  const ctOpen = domains.reduce((n, d) => n + d.ctOpen, 0);
  const watched = domains.filter((d) => d.watchCt).length;
  const next = domains.filter((d) => d.expiresAt !== null && d.expiresAt > now).sort((a, b) => a.expiresAt! - b.expiresAt!)[0];
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat
        label="Registrations ≤ 30 days"
        value={expiring.length}
        tone={expired || expiring.some((d) => d.expiresAt! - now <= 7 * DAY_MS) ? 'rose' : expiring.length ? 'amber' : 'neutral'}
        icon={<CalendarClock />}
        sub={expired ? `${expired} already expired` : next ? `Next: ${next.domain}, ${formatDate(next.expiresAt)}` : 'No expiry dates yet'}
      />
      <Stat
        label="Status problems"
        value={problems}
        tone={problems ? 'rose' : 'neutral'}
        icon={<ShieldAlert />}
        sub={problems ? 'Hold, redemption or pending delete' : 'No holds or pending deletes'}
        to={problems ? '?status=critical' : undefined}
      />
      <Stat
        label="Lookups failing"
        value={failed}
        tone={failed ? 'amber' : 'neutral'}
        icon={<TriangleAlert />}
        sub={failed ? 'RDAP did not answer' : 'Every lookup succeeded'}
        to={failed ? '?status=error' : undefined}
      />
      <Stat
        label="CT certificates to review"
        value={ctOpen}
        tone={ctOpen ? 'amber' : 'neutral'}
        icon={<Telescope />}
        sub={`${watched} of ${pluralize(domains.length, 'domain')} watched`}
        to="/certificates/transparency"
      />
    </div>
  );
}

function DomainRow({ d, onOpen, menu }: { d: CertDomain; onOpen: () => void; menu: MenuItem[] | null }) {
  const problem = domainStatusProblem(d.statuses);
  const short = problem?.summary.replace(/^is /, '');
  const note = short ? short[0]!.toUpperCase() + short.slice(1) : d.lastError;
  return (
    <TR onClick={onOpen} className="cursor-pointer">
      <TD>
        <div className="flex items-center gap-2">
          <span className="font-medium whitespace-nowrap text-zinc-100">{d.domain}</span>
          {d.source === 'auto' && (
            <Badge tone="slate" title="Added by discovery from a monitored endpoint">
              Auto
            </Badge>
          )}
        </div>
        <div className="mt-0.5 text-[11px] text-zinc-500">{d.serviceName ?? <UnownedLabel />}</div>
      </TD>
      <TD className="max-w-60">
        <DomainStatusBadge status={d.status} />
        {note && (
          <div className={clsx('mt-1 truncate text-[11px]', problem ? 'text-rose-300' : 'text-zinc-500')} title={note}>
            {note}
          </div>
        )}
      </TD>
      <TD priority={2} className="max-w-48 truncate text-xs text-zinc-300" title={d.registrar ?? undefined}>
        {d.registrar ?? <span className="text-zinc-600">—</span>}
      </TD>
      <TD>
        {d.expiresAt !== null ? <ExpiryCell notAfter={d.expiresAt} warn={30} crit={7} /> : <span className="text-xs text-zinc-600">{d.lastCheckedAt ? 'Not published' : '—'}</span>}
      </TD>
      <TD>
        {d.endpoints ? (
          <Link to={`/certificates?q=${encodeURIComponent(d.domain)}`} onClick={(e) => e.stopPropagation()} className="tabular text-xs text-accent-300 hover:text-accent-200">
            {pluralize(d.endpoints, 'endpoint')}
          </Link>
        ) : (
          <span className="text-xs text-zinc-600">None</span>
        )}
      </TD>
      <TD>
        <CtCell d={d} />
      </TD>
      <TD priority={3}>
        <DnssecBadge on={d.dnssec} />
      </TD>
      <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
        <span title={d.lastCheckedAt ? formatDateTime(d.lastCheckedAt, { year: 'numeric' }) : undefined}>{d.lastCheckedAt ? relativeTime(d.lastCheckedAt) : 'Never'}</span>
      </TD>
      {menu && (
        <TD className="w-10 text-right" onClick={(e) => e.stopPropagation()}>
          <Menu
            trigger={({ toggle }) => (
              <IconButton label={`Actions for ${d.domain}`} size="sm" onClick={toggle}>
                <Ellipsis className="size-4" />
              </IconButton>
            )}
            items={menu}
          />
        </TD>
      )}
    </TR>
  );
}

function CtCell({ d }: { d: CertDomain }) {
  if (!d.watchCt) return <span className="text-xs text-zinc-600">Off</span>;
  if (d.ctLastError)
    return (
      <span className="inline-flex items-center gap-1 text-xs text-orange-300" title={d.ctLastError}>
        <TriangleAlert className="size-3.5" />
        Poll failed
      </span>
    );
  if (d.ctOpen)
    return (
      <Link to={`/certificates/transparency?domain=${d.id}`} onClick={(e) => e.stopPropagation()}>
        <Badge tone="amber" icon={<Telescope />}>
          {d.ctOpen} to review
        </Badge>
      </Link>
    );
  if (!d.ctLastPolledAt) return <span className="text-xs whitespace-nowrap text-zinc-500">Not polled yet</span>;
  return (
    <span className="tabular text-xs whitespace-nowrap text-zinc-400" title={`${pluralize(d.ctTotal, 'certificate')} logged, none waiting for review`}>
      {d.ctTotal} logged
    </span>
  );
}

function DnssecBadge({ on }: { on: boolean | null }) {
  if (on === null) return <span className="text-xs text-zinc-600">—</span>;
  return on ? <Badge tone="emerald">Signed</Badge> : <span className="text-xs text-zinc-400">Unsigned</span>;
}

/** EPP status codes; locks are good, holds and deletions are not. */
function eppTone(status: string): BadgeTone {
  const s = status.toLowerCase().replace(/[^a-z]/g, '');
  if (domainStatusProblem([status])) return 'rose';
  if (s.endsWith('prohibited')) return 'emerald';
  if (s.includes('pending')) return 'amber';
  return 'neutral';
}

function DomainDrawer({ d, canEdit, onClose, onEdit }: { d: CertDomain; canEdit: boolean; onClose: () => void; onEdit: () => void }) {
  const navigate = useNavigate();
  const { check, poll, confirmRemove } = useDomainActions(canEdit, onEdit, onClose);
  const problem = domainStatusProblem(d.statuses);
  const expected = [...d.allowedIssuers, ...(d.caa ?? [])];
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          {d.domain}
          <DomainStatusBadge status={d.status} />
        </span>
      }
      description={d.registrar ? `Registered with ${d.registrar}` : d.lastCheckedAt ? 'The registry does not publish a registrar' : 'Registration not looked up yet'}
      footer={
        canEdit && (
          <>
            <Button size="sm" variant="ghost" icon={<Trash2 />} className="mr-auto text-rose-300 hover:text-rose-200" onClick={() => void confirmRemove(d)}>
              Remove
            </Button>
            <Button size="sm" icon={<RefreshCw />} loading={check.isPending} onClick={() => check.mutate(d.id)}>
              Check registration
            </Button>
            {d.watchCt && (
              <Button size="sm" icon={<Telescope />} loading={poll.isPending} onClick={() => poll.mutate(d)}>
                Poll CT logs
              </Button>
            )}
            <Button size="sm" icon={<Pencil />} onClick={onEdit}>
              Edit
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-5">
        {problem && (
          <Callout tone="rose" icon={<ShieldAlert />} title={`${d.domain} ${problem.summary}`}>
            The registry reports <span className="font-mono">{problem.code}</span>. Contact the registrar now; every certificate and service under this domain stops working
            once it is released.
          </Callout>
        )}
        {d.lastError && (
          <Callout tone="orange" icon={<TriangleAlert />} title="The last registration lookup failed">
            <span className="font-mono">{d.lastError}</span>
          </Callout>
        )}

        <section>
          <Label className="mb-2">Registration</Label>
          <DescriptionList
            items={[
              ['Expires', d.expiresAt !== null ? <ExpiryCell notAfter={d.expiresAt} warn={30} crit={7} /> : <span className="text-zinc-500">Not published</span>],
              d.registeredAt !== null && ['Registered', formatDate(d.registeredAt)],
              d.lastChangedAt !== null && ['Last changed', formatDate(d.lastChangedAt)],
              ['Registrar', d.registrar ?? <span className="text-zinc-500">—</span>],
              d.rdapUrl && [
                'RDAP record',
                <ExternalA href={d.rdapUrl} className="font-mono text-xs break-all">
                  {d.rdapUrl}
                </ExternalA>,
              ],
              [
                'Checked',
                d.lastCheckedAt ? (
                  <span>
                    {relativeTime(d.lastCheckedAt)}
                    {d.nextCheckAt && <span className="text-zinc-500"> · next {relativeTime(d.nextCheckAt)}</span>}
                  </span>
                ) : (
                  <span className="text-zinc-500">Not yet</span>
                ),
              ],
            ]}
          />
        </section>

        {d.statuses.length > 0 && (
          <section>
            <Label className="mb-2">Registry status</Label>
            <div className="flex flex-wrap gap-1.5">
              {d.statuses.map((s) => (
                <Badge key={s} tone={eppTone(s)}>
                  {s}
                </Badge>
              ))}
            </div>
          </section>
        )}

        <section>
          <Label className="mb-2">DNS</Label>
          <DescriptionList
            items={[
              [
                'Nameservers',
                d.nameservers.length ? (
                  <ul className="flex flex-col gap-0.5 font-mono text-xs">
                    {d.nameservers.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-zinc-500">None published</span>
                ),
              ],
              ['DNSSEC', d.dnssec === null ? <span className="text-zinc-500">Unknown</span> : d.dnssec ? 'Signed (delegation signer published)' : 'Not signed'],
              [
                'CAA',
                d.caa === null ? (
                  <span className="text-zinc-500">Not looked up</span>
                ) : d.caa.length ? (
                  <div className="flex flex-wrap gap-1">
                    {d.caa.map((c) => (
                      <Badge key={c}>{c}</Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-zinc-400">No CAA record: any certificate authority may issue</span>
                ),
              ],
            ]}
          />
        </section>

        <section>
          <Label className="mb-2">Certificate authorities</Label>
          <DescriptionList
            items={[
              [
                'Expected',
                expected.length ? (
                  <div className="flex flex-wrap gap-1">
                    {d.allowedIssuers.map((i) => (
                      <Badge key={`a-${i}`} tone="accent">
                        {i}
                      </Badge>
                    ))}
                    {(d.caa ?? []).map((c) => (
                      <Badge key={`c-${c}`} title="Authorised by a CAA record">
                        {c} (CAA)
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-zinc-400">Learned from the certificates its endpoints serve</span>
                ),
              ],
              [
                'Serving now',
                d.observedIssuers.length ? (
                  <ul className="flex flex-col gap-0.5 text-xs">
                    {d.observedIssuers.map((i) => (
                      <li key={i} className="break-words text-zinc-300">
                        {i}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-zinc-500">No scanned endpoints under this domain</span>
                ),
              ],
              [
                'Endpoints',
                d.endpoints ? (
                  <Link to={`/certificates?q=${encodeURIComponent(d.domain)}`} className="text-accent-300 hover:text-accent-200">
                    {pluralize(d.endpoints, 'endpoint')}
                  </Link>
                ) : (
                  <span className="text-zinc-500">None</span>
                ),
              ],
            ]}
          />
        </section>

        <section>
          <Label className="mb-2">Certificate transparency</Label>
          {d.watchCt ? (
            <DescriptionList
              items={[
                [
                  'Logged',
                  d.ctLastPolledAt ? (
                    <span>
                      {pluralize(d.ctTotal, 'certificate')}
                      {d.ctOpen > 0 && <span className="text-amber-300"> · {d.ctOpen} to review</span>}
                    </span>
                  ) : (
                    <span className="text-zinc-500">Waiting for the first poll</span>
                  ),
                ],
                d.ctLastPolledAt !== null && ['Last poll', relativeTime(d.ctLastPolledAt)],
                d.ctLastError && ['Error', <span className="font-mono text-xs text-orange-300">{d.ctLastError}</span>],
                [
                  '',
                  <Button size="xs" variant="subtle" icon={<Telescope />} onClick={() => navigate(`/certificates/transparency?domain=${d.id}&state=all`)}>
                    Open log entries
                  </Button>,
                ],
              ]}
            />
          ) : (
            <p className="text-xs text-zinc-400">
              Not watched. Turn on the CT watch to hear about certificates issued for {d.domain} that you did not deploy, such as a forgotten renewal or a mis-issuance.
            </p>
          )}
        </section>

        <section>
          <Label className="mb-2">Ownership</Label>
          <DescriptionList
            items={[
              [
                'Service',
                d.serviceId ? (
                  <Link to={`/services/${d.serviceId}`} className="text-accent-300 hover:text-accent-200">
                    {d.serviceName ?? 'Service'}
                  </Link>
                ) : (
                  <UnownedLabel />
                ),
              ],
              ['Added', `${formatDate(d.createdAt)}${d.source === 'auto' ? ' by discovery' : ''}`],
            ]}
          />
        </section>
      </div>
    </Drawer>
  );
}
