// Certificate transparency watch: certificates logged for watched domains that are not deployed
// on a scanned endpoint or come from an unexpected issuer.
import { CT_FLAG_LABELS, dnField, issuerLabel, type CtEntry, type CtFlag, type CtListResponse, type CtState } from '@shared/certs';
import { clsx } from 'clsx';
import { Check, ExternalLink, RefreshCw, ShieldCheck, Telescope, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { BulkBar, EmptyState, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDate, formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useAcknowledgeCt, useAllowIssuer, useCertSettings, useCtEntries, usePollCt } from './api';
import { Callout, CertsHeader, shortFingerprint, useParam } from './util';

type StateFilter = CtState | 'all';
const STATE_OPTIONS: Array<{ value: StateFilter; label: string }> = [
  { value: 'open', label: 'To review' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'ok', label: 'Expected' },
  { value: 'all', label: 'All' },
];

const FLAG_TONES: Record<CtFlag, 'amber' | 'rose'> = { unknown_cert: 'amber', unexpected_issuer: 'rose' };
const FLAG_SHORT: Record<CtFlag, string> = { unknown_cert: 'Not deployed', unexpected_issuer: 'Unexpected issuer' };

export default function CertTransparency() {
  useDocumentTitle('Certificate transparency');
  const [rawState, setState] = useParam('state', 'open');
  const [domainId, setDomainId] = useParam('domain');
  const state: StateFilter = STATE_OPTIONS.some((o) => o.value === rawState) ? (rawState as StateFilter) : 'open';
  const q = useCtEntries({ domainId: domainId || undefined, state: state === 'all' ? undefined : state });
  const settings = useCertSettings();
  return (
    <div>
      <CertsHeader tab="transparency" />
      {settings.data && !settings.data.ctEnabled && (
        <Callout
          tone="sky"
          icon={<Telescope />}
          title="Certificate transparency polling is off"
          actions={
            <ButtonLink to="/certificates/settings" size="xs">
              Settings
            </ButtonLink>
          }
          className="mb-4"
        >
          Entries below are from earlier polls. Turn polling back on to hear about new certificates issued for your domains.
        </Callout>
      )}
      <QueryState query={q}>
        {(data) => (
          <CtView
            data={data}
            state={state}
            onState={(v) => setState(v)}
            domainId={domainId}
            onDomain={setDomainId}
            ctBaseUrl={settings.data?.ctBaseUrl ?? 'https://crt.sh'}
          />
        )}
      </QueryState>
    </div>
  );
}

function CtView({
  data,
  state,
  onState,
  domainId,
  onDomain,
  ctBaseUrl,
}: {
  data: CtListResponse;
  state: StateFilter;
  onState: (v: StateFilter) => void;
  domainId: string;
  onDomain: (v: string | null) => void;
  ctBaseUrl: string;
}) {
  const canEdit = useCan('responder');
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const ack = useAcknowledgeCt(() => setSelected(new Set()));
  const watched = data.domains.filter((d) => d.watchCt);

  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    if (!q) return data.entries;
    return data.entries.filter((e) => [e.commonName, e.issuer, e.serial, e.seenHost, ...e.names].some((v) => v?.toLowerCase().includes(q)));
  }, [data.entries, text]);

  if (!watched.length && !data.entries.length) {
    return (
      <Card>
        <EmptyState
          icon={<Telescope />}
          title="No domains are watched"
          description="Turn on the certificate transparency watch for a domain and Opsvorn polls public CT logs for every certificate issued for it, flagging any you did not deploy or that come from an unexpected certificate authority."
          action={<ButtonLink to="/certificates/domains">Go to domains</ButtonLink>}
        />
      </Card>
    );
  }

  const selectable = rows.filter((e) => e.state === 'open').map((e) => e.id);
  const selectedVisible = selectable.filter((id) => selected.has(id));
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <>
      <WatchedDomains domains={watched} active={domainId} onDomain={onDomain} canEdit={canEdit} />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
          <SegmentedControl value={state} onChange={(v) => onState(v)} options={STATE_OPTIONS} size="sm" />
          <Select
            inputSize="sm"
            className="w-48"
            aria-label="Domain"
            value={domainId}
            onChange={(e) => onDomain(e.target.value)}
            placeholder="All domains"
            options={data.domains.map((d) => ({ value: d.id, label: d.domain }))}
          />
          <SearchInput value={text} onChange={setText} placeholder="Search names, issuer, serial…" className="sm:w-64" />
          <span className="tabular ml-auto text-xs text-zinc-500">{pluralize(rows.length, 'certificate')}</span>
        </div>
        {rows.length ? (
          <Table>
            <THead>
              {canEdit && (
                <TH className="w-8">
                  {selectable.length > 0 && (
                    <Checkbox
                      ariaLabel="Select all to review"
                      checked={selectedVisible.length > 0 && selectedVisible.length === selectable.length}
                      indeterminate={selectedVisible.length > 0 && selectedVisible.length < selectable.length}
                      onChange={(on) => setSelected(on ? new Set(selectable) : new Set())}
                    />
                  )}
                </TH>
              )}
              <TH>Certificate</TH>
              <TH>Issuer</TH>
              <TH>Findings</TH>
              <TH>Logged</TH>
              <TH>Deployed on</TH>
              {state !== 'open' && <TH>State</TH>}
              <TH className="text-right">Actions</TH>
            </THead>
            <tbody>
              {rows.map((e) => (
                <CtRow
                  key={e.id}
                  e={e}
                  canEdit={canEdit}
                  showDomain={!domainId}
                  showState={state !== 'open'}
                  selected={selected.has(e.id)}
                  onSelect={(on) => toggle(e.id, on)}
                  ctBaseUrl={ctBaseUrl}
                  onAck={() => ack.mutate([e.id])}
                />
              ))}
            </tbody>
          </Table>
        ) : state === 'open' && !text ? (
          <EmptyState
            compact
            icon={<ShieldCheck />}
            title="Nothing to review"
            description="Every certificate logged for your watched domains is deployed on a scanned endpoint and comes from an expected certificate authority."
          />
        ) : (
          <EmptyState compact title="No certificates match" description="Try another state, domain or search." />
        )}
      </Card>
      {canEdit && (
        <BulkBar count={selectedVisible.length} onClear={() => setSelected(new Set())}>
          <Button size="sm" variant="primary" icon={<Check />} loading={ack.isPending} onClick={() => ack.mutate(selectedVisible)}>
            Acknowledge
          </Button>
        </BulkBar>
      )}
    </>
  );
}

function WatchedDomains({
  domains,
  active,
  onDomain,
  canEdit,
}: {
  domains: CtListResponse['domains'];
  active: string;
  onDomain: (v: string | null) => void;
  canEdit: boolean;
}) {
  const poll = usePollCt();
  if (!domains.length) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <span className="mr-1 text-xs text-zinc-500">Watching</span>
      {domains.map((d) => {
        const busy = poll.isPending && poll.variables?.id === d.id;
        return (
          <span
            key={d.id}
            className={clsx(
              'inline-flex h-7 items-center rounded-full border text-xs transition-colors',
              active === d.id ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 bg-zinc-900/60 text-zinc-300',
            )}
          >
            <button
              type="button"
              onClick={() => onDomain(active === d.id ? null : d.id)}
              className="flex h-full cursor-pointer items-center gap-1.5 rounded-l-full pr-1.5 pl-2.5 hover:text-zinc-50"
              title={d.ctLastError ? `Last poll failed: ${d.ctLastError}` : d.ctLastPolledAt ? `Polled ${formatDateTime(d.ctLastPolledAt, { year: 'numeric' })}` : 'Not polled yet'}
            >
              {d.ctLastError && <TriangleAlert className="size-3.5 text-orange-300" />}
              <span className="font-medium">{d.domain}</span>
              <span className="text-zinc-500">{d.ctLastPolledAt ? relativeTime(d.ctLastPolledAt) : 'not polled'}</span>
            </button>
            {canEdit && (
              <button
                type="button"
                aria-label={`Poll CT logs for ${d.domain}`}
                title="Poll now"
                disabled={busy}
                onClick={() => poll.mutate(d)}
                className="flex h-full cursor-pointer items-center rounded-r-full border-l border-zinc-800 px-2 text-zinc-500 hover:text-zinc-200 disabled:cursor-default"
              >
                <RefreshCw className={clsx('size-3', busy && 'animate-spin')} />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

function CtRow({
  e,
  canEdit,
  showDomain,
  showState,
  selected,
  onSelect,
  ctBaseUrl,
  onAck,
}: {
  e: CtEntry;
  canEdit: boolean;
  showDomain: boolean;
  showState: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  ctBaseUrl: string;
  onAck: () => void;
}) {
  const allow = useAllowIssuer();
  const name = e.commonName ?? e.names[0] ?? e.serial;
  const others = e.names.filter((n) => n !== name);
  const issuerOrg = dnField(e.issuer, 'O') ?? dnField(e.issuer, 'CN') ?? e.issuer;
  const expired = e.notAfter !== null && e.notAfter < Date.now();
  return (
    <TR selected={selected}>
      {canEdit && <TD className="w-8">{e.state === 'open' && <Checkbox ariaLabel={`Select ${name}`} checked={selected} onChange={onSelect} />}</TD>}
      <TD className="max-w-72">
        <div className="truncate font-medium text-zinc-100" title={e.names.join('\n')}>
          {name}
        </div>
        <div className="mt-0.5 truncate text-[11px] text-zinc-500">
          {others.length > 0 && <span title={others.join('\n')}>+{pluralize(others.length, 'name')} · </span>}
          {showDomain && <span>{e.domain} · </span>}
          <span className="font-mono" title={e.serial}>
            {shortFingerprint(e.serial.match(/.{1,2}/g)?.join(':') ?? e.serial)}
          </span>
        </div>
      </TD>
      <TD className="max-w-56 truncate text-xs text-zinc-300" title={e.issuer}>
        {issuerLabel(e.issuer)}
      </TD>
      <TD>
        {e.flags.length ? (
          <div className="flex flex-wrap gap-1">
            {e.flags.map((f) => (
              <Badge key={f} tone={e.state === 'open' ? FLAG_TONES[f] : 'neutral'} title={CT_FLAG_LABELS[f]}>
                {FLAG_SHORT[f]}
              </Badge>
            ))}
          </div>
        ) : (
          <span className="text-xs text-zinc-600">None</span>
        )}
      </TD>
      <TD className="whitespace-nowrap">
        <div className="text-xs text-zinc-300" title={e.loggedAt ? formatDateTime(e.loggedAt, { year: 'numeric' }) : undefined}>
          {e.loggedAt ? formatDate(e.loggedAt) : '—'}
        </div>
        <div className={clsx('tabular mt-0.5 text-[11px]', expired ? 'text-zinc-600' : 'text-zinc-500')}>
          {expired ? 'expired ' : 'valid until '}
          {formatDate(e.notAfter)}
        </div>
      </TD>
      <TD className="max-w-48 truncate text-xs">
        {e.seenEndpointId ? (
          <Link to={`/certificates/${e.seenEndpointId}`} className="font-mono text-accent-300 hover:text-accent-200">
            {e.seenHost}
          </Link>
        ) : (
          <span className="text-zinc-600" title="Not found on any scanned endpoint">
            Nowhere
          </span>
        )}
      </TD>
      {showState && (
        <TD className="whitespace-nowrap">
          <CtStateCell e={e} />
        </TD>
      )}
      <TD className="text-right whitespace-nowrap">
        <div className="flex items-center justify-end gap-1">
          {canEdit && e.state === 'open' && e.flags.includes('unexpected_issuer') && (
            <Button
              size="xs"
              variant="ghost"
              loading={allow.isPending}
              title={`Expect certificates from ${issuerOrg} for ${e.domain} from now on`}
              onClick={() => allow.mutate({ domainId: e.domainId, issuer: e.issuer })}
            >
              Allow issuer
            </Button>
          )}
          {canEdit && e.state === 'open' && (
            <Button size="xs" icon={<Check />} onClick={onAck}>
              Acknowledge
            </Button>
          )}
          <a
            href={`${ctBaseUrl.replace(/\/$/, '')}/?id=${encodeURIComponent(e.logId)}`}
            target="_blank"
            rel="noreferrer noopener"
            aria-label="Open in the CT log search"
            title="Open in the CT log search"
            className="inline-flex size-6 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <ExternalLink className="size-3.5" />
          </a>
        </div>
      </TD>
    </TR>
  );
}

function CtStateCell({ e }: { e: CtEntry }) {
  if (e.state === 'open') return <Badge tone="amber">To review</Badge>;
  if (e.state === 'acknowledged')
    return (
      <div className="leading-tight">
        <Badge tone="neutral" icon={<Check />}>
          Acknowledged
        </Badge>
        <div className="mt-0.5 text-[11px] text-zinc-500">
          {e.acknowledgedBy ?? 'Someone'}
          {e.acknowledgedAt && <> · {relativeTime(e.acknowledgedAt)}</>}
        </div>
      </div>
    );
  return (
    <div className="flex items-center gap-1">
      <Badge tone="emerald">Expected</Badge>
      {e.baseline && (
        <span className="text-[11px] text-zinc-500" title="Recorded by the first poll of this domain, before Opsvorn was watching">
          baseline
        </span>
      )}
    </div>
  );
}
