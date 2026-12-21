import { Biohazard, CircleCheck, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { SiemSeverity } from '@shared/siem';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useCreateIntelList, useIntelLists, useIntelLookup, useUpdateIntelList, type IntelListInput } from './api';
import { SecurityHeader, SeverityBadge, SEVERITIES_DESC, SEVERITY_STYLE } from './common';

export default function IntelPage() {
  useDocumentTitle('Threat intel');
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const lists = useIntelLists();
  const [creating, setCreating] = useState(false);
  const create = useCreateIntelList((l) => navigate(`/security/intel/${l.id}`));

  return (
    <div>
      <SecurityHeader
        tab="intel"
        actions={
          isAdmin && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
              New list
            </Button>
          )
        }
      />
      <p className="-mt-1 mb-4 max-w-3xl text-[13px] text-zinc-400">
        Indicator lists of known-bad IP addresses, CIDR ranges and domains. Threat intel rules check every matching log against the enabled lists; a domain also matches its
        subdomains. Paste or upload feeds from your provider, an ISAC, or abuse.ch.
      </p>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          {lists.error && !lists.data ? (
            <ErrorState error={lists.error} onRetry={() => void lists.refetch()} />
          ) : !lists.data ? (
            <LoadingState />
          ) : lists.data.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Biohazard />}
                title="No indicator lists"
                description="Create a list and paste indicators, one per line. The out-of-the-box threat intel rules start matching right away."
                action={
                  isAdmin && (
                    <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                      New list
                    </Button>
                  )
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden p-0">
              <Table>
                <THead>
                  <TH>List</TH>
                  <TH className="w-28 text-right">Indicators</TH>
                  <TH className="w-28">Severity</TH>
                  <TH className="w-28">Enabled</TH>
                  <TH className="w-32">Updated</TH>
                </THead>
                <tbody>
                  {lists.data.map((l) => (
                    <TR key={l.id} onClick={() => navigate(`/security/intel/${l.id}`)} className="cursor-pointer">
                      <TD>
                        <Link to={`/security/intel/${l.id}`} className="text-[13px] font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                          {l.name}
                        </Link>
                        {l.description && <div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{l.description}</div>}
                      </TD>
                      <TD className="text-right tabular text-zinc-200">{formatNumber(l.indicators)}</TD>
                      <TD>
                        <SeverityBadge severity={l.severity} />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>
                        <ListToggle id={l.id} enabled={l.enabled} disabled={!isAdmin} />
                      </TD>
                      <TD className="text-xs text-zinc-400" title={formatDateTime(l.updatedAt)}>
                        <RelativeTime value={l.updatedAt} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
        </div>
        <LookupCard />
      </div>

      <ListModal open={creating} onClose={() => setCreating(false)} pending={create.isPending} onSubmit={(input) => create.mutate(input)} />
    </div>
  );
}

function ListToggle({ id, enabled, disabled }: { id: string; enabled: boolean; disabled: boolean }) {
  const update = useUpdateIntelList(id);
  return <Toggle size="sm" checked={enabled} disabled={disabled || update.isPending} onChange={(v) => update.mutate({ enabled: v })} label={enabled ? 'On' : 'Off'} />;
}

function LookupCard() {
  const [value, setValue] = useState('');
  const debounced = useDebounced(value.trim(), 350);
  const lookup = useIntelLookup(debounced);
  return (
    <Card className="h-fit p-4">
      <div className="mb-1 flex items-center gap-2 text-[13px] font-semibold text-zinc-100">
        <Search className="size-4 text-zinc-500" /> Look up an indicator
      </div>
      <p className="mb-3 text-xs text-zinc-500">Check an IP address or domain against every list.</p>
      <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder="203.0.113.7 or login.evil.example" mono spellCheck={false} />
      <div className="mt-3 min-h-10">
        {!debounced ? null : lookup.isFetching && !lookup.data ? (
          <div className="flex items-center gap-2 text-xs text-zinc-500">
            <Spinner className="size-3.5" /> Checking…
          </div>
        ) : lookup.error ? (
          <div className="text-xs text-rose-300">{errorMessage(lookup.error)}</div>
        ) : lookup.data && lookup.data.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-emerald-300">
            <CircleCheck className="size-4" /> Not in any list
          </div>
        ) : (
          <ul className="flex flex-col gap-2">
            {(lookup.data ?? []).map((m) => (
              <li key={`${m.listId}:${m.indicator}`} className="rounded-md border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-rose-100">
                  <Biohazard className="size-3.5" />
                  <span className="font-mono">{m.indicator}</span>
                  {m.threat && <Badge tone="rose">{m.threat}</Badge>}
                </div>
                <div className="mt-1 text-rose-200/70">
                  {m.indicator !== m.value ? `${m.value} matches via ${m.kind === 'cidr' ? 'the range' : 'the parent domain'} · ` : ''}
                  <Link to={`/security/intel/${m.listId}`} className="underline decoration-rose-400/40 underline-offset-2 hover:text-rose-100">
                    {m.listName}
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** Create or edit the settings of an indicator list. */
export function ListModal({
  open,
  onClose,
  onSubmit,
  pending,
  initial,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (input: IntelListInput) => void;
  pending: boolean;
  initial?: IntelListInput;
}) {
  return (
    <Modal open={open} onClose={onClose} title={initial ? 'Edit list' : 'New indicator list'} icon={<Biohazard />}>
      {open && <ListForm initial={initial} onSubmit={onSubmit} onCancel={onClose} pending={pending} />}
    </Modal>
  );
}

function ListForm({ initial, onSubmit, onCancel, pending }: { initial?: IntelListInput; onSubmit: (input: IntelListInput) => void; onCancel: () => void; pending: boolean }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [severity, setSeverity] = useState<SiemSeverity>(initial?.severity ?? 'high');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onSubmit({ name: name.trim(), description, severity, enabled });
      }}
    >
      <Field label="Name" required>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Known C2 servers" autoFocus maxLength={200} />
      </Field>
      <Field label="Description">
        <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Where the feed comes from and how often it is refreshed." />
      </Field>
      <Field label="Signal severity" hint="Severity of signals raised when a log matches this list.">
        <Select
          value={severity}
          onChange={(e) => setSeverity(e.target.value as SiemSeverity)}
          options={SEVERITIES_DESC.map((s) => ({ value: s, label: SEVERITY_STYLE[s].label }))}
        />
      </Field>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled lists are kept but never matched." />
      <div className="flex justify-end gap-2 border-t border-zinc-800/70 pt-4">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={pending} disabled={!name.trim()}>
          {initial ? 'Save' : 'Create list'}
        </Button>
      </div>
    </form>
  );
}
