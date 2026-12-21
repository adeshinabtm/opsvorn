import { clsx } from 'clsx';
import { ArrowLeft, Biohazard, FileUp, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { SiemIntelImportResult, SiemIntelList } from '@shared/siem';
import { BulkBar, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, Input, NumberInput, SearchInput, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useAddIndicators, useDeleteIndicators, useDeleteIntelList, useImportCsv, useIndicators, useIntelList, useUpdateIntelList } from './api';
import { SecurityHeader, SeverityBadge } from './common';
import { ListModal } from './Intel';

const PAGE = 100;
const KIND_LABEL = { ip: 'IP', cidr: 'CIDR', domain: 'Domain' } as const;

export default function IntelListPage() {
  const { id } = useParams();
  const list = useIntelList(id);
  useDocumentTitle(list.data ? `${list.data.name} · Threat intel` : 'Threat intel');
  return (
    <div>
      <SecurityHeader tab="intel" />
      {list.error && !list.data ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <LoadingState />
      ) : (
        <ListView list={list.data} />
      )}
    </div>
  );
}

function ListView({ list }: { list: SiemIntelList }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 300);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const update = useUpdateIntelList(list.id, () => setEditing(false));
  const del = useDeleteIntelList(() => navigate('/security/intel'));
  const removeMany = useDeleteIndicators(list.id, () => setSelected(new Set()));

  const resetPaging = () => {
    setCursors([null]);
    setSelected(new Set());
  };
  const toggle = (v: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(v);
      else next.delete(v);
      return next;
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <Link to="/security/intel" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ArrowLeft className="size-3.5" /> Threat intel
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-xl font-semibold tracking-tight text-zinc-50">{list.name}</h2>
              <SeverityBadge severity={list.severity} />
              <Badge tone={list.enabled ? 'emerald' : 'neutral'}>{list.enabled ? 'Enabled' : 'Disabled'}</Badge>
            </div>
            {list.description && <p className="mt-1 max-w-3xl text-[13px] text-zinc-400">{list.description}</p>}
            <div className="mt-1 text-xs text-zinc-500">
              {pluralize(list.indicators, 'indicator')} · updated <RelativeTime value={list.updatedAt} />
            </div>
          </div>
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <Toggle size="sm" checked={list.enabled} disabled={update.isPending} onChange={(v) => update.mutate({ enabled: v })} label="Matching" />
              <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<Trash2 />}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: `Delete “${list.name}”?`,
                    message: `Its ${pluralize(list.indicators, 'indicator')} are deleted and threat intel rules stop matching them.`,
                    confirmLabel: 'Delete list',
                    danger: true,
                  });
                  if (ok) del.mutate(list.id);
                }}
              >
                Delete
              </Button>
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                Add indicators
              </Button>
            </div>
          )}
        </div>
      </div>

      <Card className="overflow-hidden p-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-3 py-2.5">
          <SearchInput
            value={search}
            onChange={(v) => {
              setSearch(v);
              resetPaging();
            }}
            placeholder="Search indicators and threats…"
            className="w-full max-w-sm"
          />
        </div>
        {list.indicators === 0 && !q ? (
          <EmptyState
            icon={<Biohazard />}
            title="This list is empty"
            description="Paste indicators one per line, or import a CSV export from your feed."
            action={
              isAdmin && (
                <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                  Add indicators
                </Button>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              {isAdmin && <TH className="w-9" />}
              <TH>Indicator</TH>
              <TH className="w-24">Kind</TH>
              <TH className="w-44">Threat</TH>
              <TH className="w-24 text-right">Confidence</TH>
              <TH>Description</TH>
              <TH className="w-28">Added</TH>
            </THead>
            <tbody>
              {cursors.map((cursor, i) => (
                <IndicatorPage
                  key={`${q}:${cursor ?? ''}`}
                  listId={list.id}
                  q={q}
                  cursor={cursor}
                  last={i === cursors.length - 1}
                  selectable={isAdmin}
                  selected={selected}
                  onToggle={toggle}
                  onMore={(next) => setCursors((c) => [...c, next])}
                />
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
        <Button
          size="sm"
          variant="danger"
          icon={<Trash2 />}
          loading={removeMany.isPending}
          onClick={async () => {
            const ok = await confirmDialog({ title: `Remove ${pluralize(selected.size, 'indicator')}?`, confirmLabel: 'Remove', danger: true });
            if (ok) removeMany.mutate([...selected], { onSuccess: resetPaging });
          }}
        >
          Remove
        </Button>
      </BulkBar>

      <ListModal
        open={editing}
        onClose={() => setEditing(false)}
        pending={update.isPending}
        initial={{ name: list.name, description: list.description, severity: list.severity, enabled: list.enabled }}
        onSubmit={(input) => update.mutate(input)}
      />
      <AddIndicatorsModal
        open={adding}
        listId={list.id}
        onClose={() => setAdding(false)}
        onDone={() => {
          resetPaging();
        }}
      />
    </div>
  );
}

function IndicatorPage({
  listId,
  q,
  cursor,
  last,
  selectable,
  selected,
  onToggle,
  onMore,
}: {
  listId: string;
  q: string;
  cursor: string | null;
  last: boolean;
  selectable: boolean;
  selected: Set<string>;
  onToggle: (value: string, on: boolean) => void;
  onMore: (cursor: string) => void;
}) {
  const page = useIndicators(listId, { q: q || undefined, limit: PAGE, cursor });
  const cols = selectable ? 7 : 6;
  if (!page.data) {
    return (
      <tr>
        <td colSpan={cols} className="px-4 py-6 text-center text-xs text-zinc-500">
          {page.error ? 'Could not load indicators.' : <Spinner className="mx-auto size-4" />}
        </td>
      </tr>
    );
  }
  const rows = page.data.indicators;
  return (
    <>
      {rows.length === 0 && cursor === null && (
        <tr>
          <td colSpan={cols} className="px-4 py-8 text-center text-xs text-zinc-500">
            No indicator matches “{q}”.
          </td>
        </tr>
      )}
      {rows.map((ind) => (
        <TR key={ind.value} selected={selected.has(ind.value)}>
          {selectable && (
            <TD>
              <Checkbox checked={selected.has(ind.value)} onChange={(v) => onToggle(ind.value, v)} ariaLabel={`Select ${ind.value}`} />
            </TD>
          )}
          <TD className="font-mono text-[12.5px] text-zinc-100">{ind.value}</TD>
          <TD>
            <Badge tone={ind.kind === 'domain' ? 'violet' : ind.kind === 'cidr' ? 'sky' : 'neutral'}>{KIND_LABEL[ind.kind]}</Badge>
          </TD>
          <TD className="text-xs text-zinc-300">{ind.threat || <span className="text-zinc-600">—</span>}</TD>
          <TD className="text-right tabular text-xs text-zinc-300">{ind.confidence ?? <span className="text-zinc-600">—</span>}</TD>
          <TD className="max-w-[28rem] truncate text-xs text-zinc-400" title={ind.description}>
            {ind.description}
          </TD>
          <TD className="text-xs text-zinc-500" title={formatDateTime(ind.addedAt)}>
            <RelativeTime value={ind.addedAt} />
          </TD>
        </TR>
      ))}
      {last && page.data.nextCursor && (
        <tr>
          <td colSpan={cols} className="border-t border-zinc-800/70 px-4 py-2 text-center">
            <Button size="sm" variant="ghost" onClick={() => onMore(page.data!.nextCursor!)}>
              Load {PAGE} more
            </Button>
          </td>
        </tr>
      )}
    </>
  );
}

type AddMode = 'paste' | 'csv';

function AddIndicatorsModal({ open, listId, onClose, onDone }: { open: boolean; listId: string; onClose: () => void; onDone: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Add indicators" description="IPv4 and IPv6 addresses, CIDR ranges and domains." icon={<Upload />} size="lg">
      {open && <AddIndicatorsForm listId={listId} onClose={onClose} onDone={onDone} />}
    </Modal>
  );
}

function AddIndicatorsForm({ listId, onClose, onDone }: { listId: string; onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<AddMode>('paste');
  const [text, setText] = useState('');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [threat, setThreat] = useState('');
  const [confidence, setConfidence] = useState<number | null>(null);
  const [replace, setReplace] = useState(false);
  const [result, setResult] = useState<SiemIntelImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const finish = (r: SiemIntelImportResult) => {
    onDone();
    if (r.errors.length) setResult(r);
    else onClose();
  };
  const add = useAddIndicators(listId, finish);
  const importCsv = useImportCsv(listId, finish);
  const pending = add.isPending || importCsv.isPending;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const ready = mode === 'paste' ? lines.length > 0 && lines.length <= 10_000 : csv.trim().length > 0;

  const submit = async () => {
    if (!ready) return;
    if (replace) {
      const ok = await confirmDialog({
        title: 'Replace every indicator?',
        message: 'Indicators missing from this import are removed from the list.',
        confirmLabel: 'Replace',
        danger: true,
      });
      if (!ok) return;
    }
    setResult(null);
    if (mode === 'paste') {
      add.mutate({ indicators: lines.map((value) => ({ value, threat: threat.trim() || undefined, confidence })), replace });
    } else {
      importCsv.mutate({ csv, replace });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <SegmentedControl<AddMode>
        value={mode}
        onChange={(m) => {
          setMode(m);
          setResult(null);
        }}
        options={[
          { value: 'paste', label: 'Paste a list' },
          { value: 'csv', label: 'Import CSV' },
        ]}
      />
      {mode === 'paste' ? (
        <>
          <Field label="Indicators" hint={lines.length ? `${formatNumber(lines.length)} to add${lines.length > 10_000 ? ' · at most 10,000 at once' : ''}` : 'One per line. Lines starting with # are ignored.'}>
            <Textarea
              mono
              rows={9}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={'203.0.113.7\n198.51.100.0/24\nlogin-microsoft.example'}
              spellCheck={false}
              autoFocus
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
            <Field label="Threat" hint="Applied to every indicator above.">
              <Input value={threat} onChange={(e) => setThreat(e.target.value)} placeholder="Cobalt Strike C2" maxLength={200} />
            </Field>
            <Field label="Confidence">
              <NumberInput value={confidence} onChange={setConfidence} min={0} max={100} placeholder="0–100" />
            </Field>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/plain"
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setFileName(file.name);
                setCsv(await file.text());
                e.target.value = '';
              }}
            />
            <Button icon={<FileUp />} onClick={() => fileRef.current?.click()}>
              Choose file
            </Button>
            <span className="truncate text-xs text-zinc-500">{fileName || 'Or paste the CSV below'}</span>
          </div>
          <Field
            label="CSV"
            hint="Columns: value, threat, confidence, description. A header row is optional and may name the columns in any order (ioc, ip, domain, type, score, notes…)."
          >
            <Textarea
              mono
              rows={9}
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
              placeholder={'value,threat,confidence,description\n203.0.113.7,Cobalt Strike C2,90,seen in phishing campaign\nlogin-microsoft.example,phishing,80,'}
              spellCheck={false}
            />
          </Field>
        </>
      )}

      <Toggle checked={replace} onChange={setReplace} label="Replace the list" description="Remove indicators that are not in this import, to mirror a full feed export." />

      {result && result.errors.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3 text-xs">
          <div className="font-medium text-amber-100">
            {result.added} added · {result.updated} updated · {pluralize(result.errors.length, 'line')} could not be read
          </div>
          <ul className="mt-2 max-h-40 overflow-auto font-mono text-[11.5px] text-amber-200/80">
            {result.errors.slice(0, 100).map((e) => (
              <li key={`${e.line}:${e.message}`}>
                line {e.line}: {e.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={clsx('flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-4')}>
        <Button variant="ghost" onClick={onClose}>
          {result ? 'Close' : 'Cancel'}
        </Button>
        <Button variant="primary" loading={pending} disabled={!ready} onClick={() => void submit()} icon={mode === 'csv' ? <Upload /> : <Plus />}>
          {mode === 'csv' ? 'Import' : lines.length ? `Add ${formatNumber(lines.length)}` : 'Add'}
        </Button>
      </div>
    </div>
  );
}
