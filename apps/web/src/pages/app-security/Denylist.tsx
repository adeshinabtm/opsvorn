import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Ban, Bot, MoreHorizontal, Pencil, Plus, Settings2, ShieldCheck, ShieldOff, Trash2, User } from 'lucide-react';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, Select, SegmentedControl, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { appsecApi, useDenylist, useDenylistExport, type DenylistEntry, type DenylistFormat } from './api';
import { BLOCK_DURATIONS } from './attacks-ui';
import { AppsecNav, shortId, useParam } from './util';

type Source = 'all' | 'manual' | 'auto';

export default function Denylist() {
  useDocumentTitle('Denylist');
  const q = useDenylist();
  const canWrite = useCan('responder');
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <PageHeader
        title="Denylist"
        icon={<Ban />}
        description="Addresses and CIDR blocks your proxies deny. Entries come from responders and from auto-blocking on high-severity attacks."
        actions={
          canWrite && (
            <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
              Block addresses
            </Button>
          )
        }
      />
      <AppsecNav />
      <QueryState query={q}>
        {(data) => (
          <div className="space-y-4">
            <EnforcementBanner enabled={data.enabled} autoBlock={data.autoBlock} count={data.entries.length} />
            <EntriesCard entries={data.entries} onAdd={canWrite ? () => setAdding(true) : undefined} />
            <EdgeSetup />
          </div>
        )}
      </QueryState>
      <AddModal key={adding ? 'open' : 'closed'} open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

function EnforcementBanner({ enabled, autoBlock, count }: { enabled: boolean; autoBlock: boolean; count: number }) {
  const isAdmin = useCan('admin');
  return (
    <div
      className={
        enabled
          ? 'flex flex-wrap items-center gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3'
          : 'flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-4 py-3'
      }
    >
      {enabled ? <ShieldCheck className="size-5 text-emerald-400" /> : <ShieldOff className="size-5 text-amber-400" />}
      <div className="min-w-0 flex-1 text-[13px]">
        {enabled ? (
          <>
            <span className="font-medium text-emerald-200">Enforcement is on.</span>{' '}
            <span className="text-zinc-300">
              The feed serves {pluralize(count, 'active entry', 'active entries')}. Auto-block is {autoBlock ? 'on' : 'off'}.
            </span>
          </>
        ) : (
          <>
            <span className="font-medium text-amber-200">Enforcement is off.</span>{' '}
            <span className="text-zinc-300">You can still manage entries, but the feed serves an empty list until an admin turns enforcement on.</span>
          </>
        )}
      </div>
      {isAdmin && (
        <ButtonLink size="sm" variant="ghost" icon={<Settings2 />} to="/app-security/settings#denylist">
          Enforcement settings
        </ButtonLink>
      )}
    </div>
  );
}

function EntriesCard({ entries, onAdd }: { entries: DenylistEntry[]; onAdd?: () => void }) {
  const canWrite = useCan('responder');
  const [q, setQ] = useState('');
  const [source, setSource] = useParam('source', 'all');
  const [editing, setEditing] = useState<DenylistEntry | null>(null);
  const remove = useAction((e: DenylistEntry) => appsecApi.removeDenylist(e.id), { invalidate: ['appsec'], success: (_, e) => `${e.value} unblocked` });
  const counts = useMemo(() => ({ all: entries.length, manual: entries.filter((e) => e.source === 'manual').length, auto: entries.filter((e) => e.source === 'auto').length }), [entries]);
  const needle = q.trim().toLowerCase();
  const shown = entries.filter(
    (e) => (source === 'all' || e.source === source) && (!needle || e.value.toLowerCase().includes(needle) || e.reason.toLowerCase().includes(needle) || (e.createdBy ?? '').toLowerCase().includes(needle)),
  );

  const unblock = async (e: DenylistEntry) => {
    const ok = await confirmDialog({
      title: `Unblock ${e.value}?`,
      message: 'Proxies stop denying this address the next time they poll the feed.',
      confirmLabel: 'Unblock',
      danger: true,
    });
    if (ok) remove.mutate(e);
  };

  return (
    <SectionCard
      title="Blocked addresses"
      actions={
        <div className="flex items-center gap-2">
          <SegmentedControl
            size="sm"
            value={source as Source}
            onChange={(v) => setSource(v === 'all' ? null : v)}
            options={[
              { value: 'all', label: 'All', count: counts.all },
              { value: 'manual', label: 'Manual', count: counts.manual },
              { value: 'auto', label: 'Auto', count: counts.auto },
            ]}
          />
          <SearchInput value={q} onChange={setQ} placeholder="Search address or reason" className="sm:w-60" />
        </div>
      }
      bodyClassName="p-0"
    >
      {entries.length === 0 ? (
        <EmptyState
          icon={<Ban />}
          title="Nothing is blocked"
          description="Block an attacker from a signal, add addresses here, or turn on auto-blocking in settings."
          action={
            onAdd && (
              <Button variant="primary" icon={<Plus />} onClick={onAdd}>
                Block addresses
              </Button>
            )
          }
        />
      ) : shown.length === 0 ? (
        <EmptyState compact icon={<Ban />} title="No matching entries" />
      ) : (
        <Table>
          <THead>
            <TH>Address</TH>
            <TH>Reason</TH>
            <TH>Source</TH>
            <TH>Expires</TH>
            <TH className="text-right">Attempts 24h</TH>
            <TH>Added</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {shown.map((e) => (
              <TR key={e.id}>
                <TD className="font-mono text-[13px] text-zinc-100">{e.value}</TD>
                <TD className="max-w-[24rem]">
                  <span className="line-clamp-2 text-[13px] text-zinc-300" title={e.reason}>
                    {e.reason || <span className="text-zinc-500">—</span>}
                  </span>
                </TD>
                <TD>
                  {e.source === 'auto' ? (
                    <div className="flex items-center gap-1.5">
                      <Badge tone="violet" icon={<Bot />}>
                        Auto
                      </Badge>
                      {e.signalId && (
                        <Link to={`/app-security/attacks/${e.signalId}`} className="font-mono text-[11px] text-accent-300 hover:underline">
                          {shortId(e.signalId)}
                        </Link>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <Badge tone="neutral" icon={<User />}>
                        Manual
                      </Badge>
                      {e.signalId ? (
                        <Link to={`/app-security/attacks/${e.signalId}`} className="font-mono text-[11px] text-accent-300 hover:underline">
                          {shortId(e.signalId)}
                        </Link>
                      ) : (
                        e.createdBy && <span className="text-[11px] text-zinc-500">{e.createdBy}</span>
                      )}
                    </div>
                  )}
                </TD>
                <TD className="text-xs whitespace-nowrap">
                  {e.expiresAt ? (
                    <span title={formatDateTime(e.expiresAt)}>
                      <RelativeTime value={e.expiresAt} />
                    </span>
                  ) : (
                    <span className="text-zinc-400">Never</span>
                  )}
                </TD>
                <TD className="tabular text-right">
                  <span className={e.hits24h ? 'text-rose-300' : 'text-zinc-500'}>{formatNumber(e.hits24h)}</span>
                </TD>
                <TD className="text-xs whitespace-nowrap text-zinc-400">
                  <RelativeTime value={e.createdAt} />
                </TD>
                <TD className="text-right">
                  {canWrite && (
                    <Menu
                      align="right"
                      trigger={({ toggle }) => (
                        <IconButton label="Entry actions" size="sm" onClick={toggle}>
                          <MoreHorizontal />
                        </IconButton>
                      )}
                      items={[
                        { label: 'Edit reason or expiry', icon: <Pencil />, onClick: () => setEditing(e) },
                        { label: 'Unblock', icon: <Trash2 />, danger: true, onClick: () => void unblock(e) },
                      ]}
                    />
                  )}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      <EditModal key={editing?.id ?? 'none'} entry={editing} onClose={() => setEditing(null)} />
    </SectionCard>
  );
}

function splitValues(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,;]+/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
}

function AddModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [raw, setRaw] = useState('');
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState('1440');
  const values = splitValues(raw);
  const minutes = BLOCK_DURATIONS.find((d) => d.value === duration)?.minutes ?? null;
  const add = useAction(() => appsecApi.addDenylist({ values, reason: reason.trim() || undefined, minutes }), {
    invalidate: ['appsec'],
    success: (r) => (r.created ? `Blocked ${pluralize(r.created, 'address', 'addresses')}${r.updated ? `, updated ${r.updated}` : ''}` : `Updated ${pluralize(r.updated, 'entry', 'entries')}`),
    onSuccess: onClose,
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Block addresses"
      description="Single addresses or CIDR blocks, up to /8 for IPv4 and /32 for IPv6. Existing entries get the new reason and expiry."
      icon={<Ban />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<Ban />} loading={add.isPending} disabled={!values.length || values.length > 500} onClick={() => add.mutate()}>
            {values.length > 1 ? `Block ${values.length} addresses` : 'Block'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Addresses" hint="One per line, or separated by commas or spaces." required aside={values.length ? `${values.length} / 500` : undefined}>
          <Textarea mono rows={5} value={raw} onChange={(e) => setRaw(e.target.value)} placeholder={'203.0.113.7\n198.51.100.0/24\n2001:db8::/48'} autoFocus />
        </Field>
        <Field label="Reason">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Credential stuffing against /login" />
        </Field>
        <Field label="Duration">
          <Select value={duration} onChange={(e) => setDuration(e.target.value)} options={BLOCK_DURATIONS.map((d) => ({ value: d.value, label: d.label }))} />
        </Field>
      </div>
    </Modal>
  );
}

function EditModal({ entry, onClose }: { entry: DenylistEntry | null; onClose: () => void }) {
  const [reason, setReason] = useState(entry?.reason ?? '');
  const [duration, setDuration] = useState('keep');
  const save = useAction(
    () => {
      const minutes = duration === 'keep' ? undefined : (BLOCK_DURATIONS.find((d) => d.value === duration)?.minutes ?? null);
      return appsecApi.updateDenylist(entry!.id, { reason: reason.trim(), ...(minutes !== undefined ? { minutes } : {}) });
    },
    { invalidate: ['appsec'], success: 'Entry updated', onSuccess: onClose },
  );
  const current = entry?.expiresAt ? `Keep current (${formatDateTime(entry.expiresAt)})` : 'Keep current (never expires)';
  return (
    <Modal
      open={Boolean(entry)}
      onClose={onClose}
      title={entry ? `Edit ${entry.value}` : 'Edit entry'}
      icon={<Pencil />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!reason.trim()} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Reason" required>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
        <Field label="Expiry" hint="New durations count from now.">
          <Select
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
            options={[{ value: 'keep', label: current }, ...BLOCK_DURATIONS.map((d) => ({ value: d.value, label: d.minutes ? `${d.label} from now` : d.label }))]}
          />
        </Field>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------ edge setup

type Target = 'nginx' | 'haproxy' | 'envoy' | 'app' | 'text';

const TARGET_FORMAT: Record<Target, DenylistFormat> = { nginx: 'nginx', haproxy: 'haproxy', envoy: 'envoy', app: 'json', text: 'text' };

// The edge feed is a root route (not under /api/v1) so proxies can poll a short, stable path.
const FEED_PATH = '/appsec/v1/denylist';

function feedUrl(format: DenylistFormat) {
  return `${window.location.origin}${FEED_PATH}?format=${format}`;
}

function setupSnippets(target: Target): Array<{ label: string; code: string; note?: string }> {
  const url = feedUrl(TARGET_FORMAT[target]);
  switch (target) {
    case 'nginx':
      return [
        {
          label: 'opsvorn-denylist.sh: run every minute from cron or a systemd timer',
          code: `#!/bin/sh
set -eu
OUT=/etc/nginx/opsvorn-denylist.conf
curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" -o "$OUT.new" "${url}"
if cmp -s "$OUT.new" "$OUT"; then rm -f "$OUT.new"; exit 0; fi
mv "$OUT.new" "$OUT" && nginx -t && nginx -s reload`,
        },
        {
          label: 'nginx.conf',
          code: `server {
    # Behind a load balancer, trust its X-Forwarded-For first:
    # set_real_ip_from 10.0.0.0/8; real_ip_header X-Forwarded-For;
    include /etc/nginx/opsvorn-denylist.conf;   # deny 203.0.113.7; ...
    ...
}`,
        },
      ];
    case 'haproxy':
      return [
        {
          label: 'opsvorn-denylist.sh: run every minute',
          code: `#!/bin/sh
set -eu
OUT=/etc/haproxy/opsvorn-denylist.lst
curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" -o "$OUT.new" "${url}"
if cmp -s "$OUT.new" "$OUT"; then rm -f "$OUT.new"; exit 0; fi
mv "$OUT.new" "$OUT" && systemctl reload haproxy`,
        },
        {
          label: 'haproxy.cfg',
          code: `frontend www
    bind :443 ssl crt /etc/haproxy/site.pem
    http-request deny deny_status 403 if { src -f /etc/haproxy/opsvorn-denylist.lst }`,
        },
      ];
    case 'envoy':
      return [
        {
          label: 'Listener http_filters (before the router)',
          code: `- name: envoy.filters.http.rbac
  typed_config:
    "@type": type.googleapis.com/envoy.extensions.filters.http.rbac.v3.RBAC
    rules: # the "rules" object from ${url}`,
          note: 'Envoy does not poll HTTP feeds itself. Render the rules into your listener with your config pipeline, or write a file-based LDS config that Envoy watches. remote_ip honours use_remote_address and xff_num_trusted_hops.',
        },
      ];
    case 'app':
      return [
        {
          label: 'Node.js middleware (Express shown; any framework works)',
          code: `import { BlockList, isIPv6 } from 'node:net';

let blocked = new BlockList(), etag = '';
async function refresh() {
  const res = await fetch('${url}', {
    headers: { authorization: \`Bearer \${process.env.OPSVORN_API_KEY}\`, ...(etag && { 'if-none-match': etag }) },
  });
  if (res.status !== 200) return; // 304: unchanged
  etag = res.headers.get('etag') ?? '';
  const next = new BlockList();
  for (const { value } of (await res.json()).entries) {
    const [addr, prefix] = value.split('/');
    const type = isIPv6(addr) ? 'ipv6' : 'ipv4';
    next.addSubnet(addr, Number(prefix ?? (type === 'ipv6' ? 128 : 32)), type);
  }
  blocked = next;
}
setInterval(() => refresh().catch(() => {}), 30_000);
refresh();

app.use((req, res, next) => {
  const ip = req.ip.replace(/^::ffff:/, '');
  return blocked.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4') ? res.status(403).end() : next();
});`,
          note: 'BlockList matches both single addresses and the CIDR ranges in the feed.',
        },
      ];
    default:
      return [
        {
          label: 'Plain list for firewalls, WAFs and ipset',
          code: `curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" "${url}" \\
  | xargs -r -n1 ipset add -exist opsvorn-deny`,
        },
      ];
  }
}

function EdgeSetup() {
  const [target, setTarget] = useState<Target>('nginx');
  const format = TARGET_FORMAT[target];
  const preview = useDenylistExport(format);
  return (
    <SectionCard
      title="Enforce at the edge"
      description={
        <>
          Proxies poll the feed with a viewer API key (
          <Link to="/profile?tab=api-keys" className="text-accent-300 hover:underline">
            create one
          </Link>
          ). Responses carry an ETag, so unchanged polls return 304.
        </>
      }
    >
      <Tabs<Target>
        value={target}
        onChange={setTarget}
        className="mb-4"
        tabs={[
          { value: 'nginx', label: 'nginx' },
          { value: 'haproxy', label: 'HAProxy' },
          { value: 'envoy', label: 'Envoy' },
          { value: 'app', label: 'App middleware' },
          { value: 'text', label: 'Plain list' },
        ]}
      />
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0 space-y-3">
          {setupSnippets(target).map((s) => (
            <div key={s.label}>
              <CodeBlock label={s.label} code={s.code} />
              {s.note && <p className="mt-1.5 text-xs text-zinc-500">{s.note}</p>}
            </div>
          ))}
        </div>
        <div className="min-w-0">
          <CodeBlock label={`Current feed: GET ${FEED_PATH}?format=${format}`} code={preview.data ?? (preview.isError ? 'Could not load the feed.' : 'Loading…')} className="max-h-[26rem] overflow-y-auto" />
        </div>
      </div>
    </SectionCard>
  );
}
