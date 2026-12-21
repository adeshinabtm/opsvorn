import { clsx } from 'clsx';
import { ArrowUpRight, Database, Download, FileJson, MoreHorizontal, Plug, RefreshCw, Trash2, Upload } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CollectSummary, SourceStatus } from '@shared/cloudmap';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatMs } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { cloudMapApi, useInventories, useSources, type InventoryData, type InventoryItem } from './api';
import { downloadBlob } from './exports';
import { CloudMapNav, collectToast, countOf } from './parts';

/** Where each built-in source is set up. */
const SOURCE_LINKS: Record<string, { to: string; label: string }> = {
  aws: { to: '/data-sources/cloud/aws', label: 'AWS accounts' },
  hosts: { to: '/infrastructure', label: 'Hosts' },
  apm: { to: '/apm', label: 'APM' },
  dbm: { to: '/databases', label: 'Databases' },
  fixtures: { to: '#inventories', label: 'Inventories' },
};

const FORMAT_EXAMPLE = `{
  "resources": [
    { "id": "arn:aws:rds:us-east-1:123456789012:db:orders", "provider": "aws",
      "type": "aws.rds.instance", "name": "orders", "account": "123456789012",
      "region": "us-east-1", "vpc": "vpc-0a1b", "subnet": "subnet-01",
      "tags": { "team": "payments", "env": "prod" },
      "attrs": { "engine": "postgres", "instanceClass": "db.r6g.large" } },
    { "id": "host:api-1", "provider": "onprem", "type": "host", "name": "api-1" }
  ],
  "edges": [
    { "from": "host:api-1", "to": "arn:aws:rds:us-east-1:123456789012:db:orders", "kind": "uses" }
  ]
}`;

/** What feeds the map: every resource source with its last collection, and uploaded inventories. */
export default function Sources() {
  useDocumentTitle('Map sources');
  const sources = useSources();
  const canCollect = useCan('responder');
  const collect = useAction(cloudMapApi.collect, { invalidate: ['cloud-map'], onSuccess: (s) => collectToast(s) });

  let table: ReactNode;
  if (sources.isPending) table = <LoadingState label="Loading sources" />;
  else if (sources.isError) table = <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />;
  else if (!sources.data.length) table = <EmptyState compact icon={<Plug />} title="No sources registered" description="Sources register when the server starts." />;
  else
    table = (
      <Table>
        <THead>
          <TH>Source</TH>
          <TH>Status</TH>
          <TH className="text-right">Resources</TH>
          <TH className="text-right">Connections</TH>
          <TH>Last run</TH>
          <TH className="text-right">Took</TH>
          <TH>Reporting changes since</TH>
          <TH>
            <span className="sr-only">Set up</span>
          </TH>
        </THead>
        <tbody>
          {sources.data.map((s) => (
            <SourceRow key={s.id} s={s} />
          ))}
        </tbody>
      </Table>
    );

  return (
    <div>
      <PageHeader
        title="Map sources"
        icon={<Plug />}
        description="Everything on the map comes from these sources. They are collected every 5 minutes; each run is diffed against the last one into change events."
        actions={
          canCollect && (
            <Button size="sm" icon={<RefreshCw className={collect.isPending ? 'animate-spin' : undefined} />} disabled={collect.isPending} onClick={() => collect.mutate()}>
              Collect now
            </Button>
          )
        }
      />
      <CloudMapNav />
      <div className="space-y-4">
        <Card className="overflow-hidden">{table}</Card>
        <Inventories />
        <p className="text-xs text-zinc-500">
          Kubernetes objects, GCP and Azure inventories, network flows and posture findings plug in as more sources and overlays: see <span className="font-mono text-zinc-400">docs/cloud-map.md</span>.
        </p>
      </div>
    </div>
  );
}

function SourceRow({ s }: { s: SourceStatus }) {
  const link = SOURCE_LINKS[s.id];
  let status: ReactNode;
  if (!s.registered) status = <Badge tone="slate">Not registered</Badge>;
  else if (!s.lastRunAt) status = <Badge>Not run yet</Badge>;
  else if (s.error) status = <Badge tone="rose">Failed</Badge>;
  else if (!s.resources) status = <Badge tone="slate">Nothing found</Badge>;
  else status = <Badge tone="emerald">OK</Badge>;
  return (
    <TR>
      <TD className="max-w-[22rem]">
        <div className="font-medium text-zinc-100">{s.label}</div>
        <div className="font-mono text-[11px] text-zinc-500">{s.id}</div>
        {s.error && (
          <div className="mt-1 line-clamp-2 text-xs text-rose-300" title={s.error}>
            {s.error}
            {s.lastOkAt && (
              <span className="text-zinc-500">
                {' '}
                · last worked <RelativeTime value={s.lastOkAt} />
              </span>
            )}
          </div>
        )}
      </TD>
      <TD>{status}</TD>
      <TD className={clsx('tabular text-right', s.resources ? 'text-zinc-200' : 'text-zinc-500')}>{s.resources}</TD>
      <TD className={clsx('tabular text-right', s.edges ? 'text-zinc-200' : 'text-zinc-500')}>{s.edges}</TD>
      <TD className="whitespace-nowrap text-zinc-400">
        <RelativeTime value={s.lastRunAt} fallback="Never" />
      </TD>
      <TD className="tabular text-right whitespace-nowrap text-zinc-500">{s.lastRunAt ? formatMs(s.durationMs) : '—'}</TD>
      <TD className="whitespace-nowrap text-zinc-500">
        <RelativeTime value={s.baselineAt} fallback="First collection pending" />
      </TD>
      <TD className="text-right whitespace-nowrap">
        {link &&
          (link.to.startsWith('#') ? (
            <a href={link.to} className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
              {link.label}
            </a>
          ) : (
            <Link to={link.to} className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
              {link.label}
              <ArrowUpRight className="size-3" />
            </Link>
          ))}
      </TD>
    </TR>
  );
}

// ---------------------------------------------------------------- uploaded inventories

function Inventories() {
  const list = useInventories();
  const isAdmin = useCan('admin');
  const [upload, setUpload] = useState<{ replace: InventoryItem | null } | null>(null);
  const toggle = useAction(({ id, enabled }: { id: string; enabled: boolean }) => cloudMapApi.updateInventory(id, { enabled }), {
    invalidate: ['cloud-map'],
    onSuccess: (r, v) => collectToast(r.collected, v.enabled ? 'Inventory enabled' : 'Inventory disabled'),
  });
  const remove = useAction((id: string) => cloudMapApi.deleteInventory(id), { invalidate: ['cloud-map'], onSuccess: (r) => collectToast(r.collected, 'Inventory deleted') });
  const download = async (f: InventoryItem) => {
    try {
      const full = await cloudMapApi.inventory(f.id);
      downloadBlob(`${f.name.replace(/[^\w.-]+/g, '-')}.json`, new Blob([JSON.stringify(full.data, null, 2)], { type: 'application/json' }));
    } catch (err) {
      toast.error('The download failed', { description: errorMessage(err) });
    }
  };
  const onDelete = async (f: InventoryItem) => {
    const ok = await confirmDialog({
      title: `Delete ${f.name}?`,
      message: `Its ${countOf(f.resources, 'resource')} leave the map at once and are recorded as deleted.`,
      confirmLabel: 'Delete inventory',
      danger: true,
    });
    if (ok) remove.mutate(f.id);
  };

  let body: ReactNode;
  if (list.isPending) body = <LoadingState label="Loading inventories" />;
  else if (list.isError) body = <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  else if (!list.data.length)
    body = (
      <EmptyState
        compact
        icon={<FileJson />}
        title="No uploaded inventories"
        description="Upload a JSON inventory to map resources Opsvorn cannot collect itself: on-premises gear, other clouds, or a design to review. The map's JSON export uses the same format."
        action={
          isAdmin && (
            <Button size="sm" icon={<Upload />} onClick={() => setUpload({ replace: null })}>
              Upload inventory
            </Button>
          )
        }
      />
    );
  else
    body = (
      <Table>
        <THead>
          <TH className="w-12">
            <span className="sr-only">Enabled</span>
          </TH>
          <TH>Inventory</TH>
          <TH className="text-right">Resources</TH>
          <TH>Uploaded</TH>
          <TH>Updated</TH>
          <TH className="w-10">
            <span className="sr-only">Actions</span>
          </TH>
        </THead>
        <tbody>
          {list.data.map((f) => (
            <TR key={f.id}>
              <TD>
                <Toggle
                  size="sm"
                  checked={f.enabled}
                  disabled={!isAdmin || toggle.isPending}
                  onChange={(enabled) => toggle.mutate({ id: f.id, enabled })}
                  label={<span className="sr-only">{f.enabled ? `Disable ${f.name}` : `Enable ${f.name}`}</span>}
                />
              </TD>
              <TD className={clsx('font-medium', f.enabled ? 'text-zinc-100' : 'text-zinc-400')}>
                <span className="inline-flex items-center gap-2">
                  <FileJson className="size-4 text-zinc-500" />
                  {f.name}
                </span>
              </TD>
              <TD className="tabular text-right text-zinc-300">{f.resources}</TD>
              <TD className="whitespace-nowrap text-zinc-500">
                <RelativeTime value={f.createdAt} />
              </TD>
              <TD className="whitespace-nowrap text-zinc-500">
                <RelativeTime value={f.updatedAt} />
              </TD>
              <TD>
                {isAdmin && (
                  <Menu
                    trigger={({ toggle: open }) => (
                      <IconButton label={`Actions for ${f.name}`} onClick={open}>
                        <MoreHorizontal />
                      </IconButton>
                    )}
                    items={[
                      { label: 'Download JSON', icon: <Download />, onClick: () => void download(f) },
                      { label: 'Replace…', icon: <Upload />, onClick: () => setUpload({ replace: f }) },
                      'divider',
                      { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void onDelete(f) },
                    ]}
                  />
                )}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    );

  return (
    <SectionCard
      title={<span id="inventories">Uploaded inventories</span>}
      description="Resources and connections from JSON files. Uploads need the admin role."
      icon={<Database />}
      bodyClassName="p-0"
      actions={
        isAdmin &&
        Boolean(list.data?.length) && (
          <Button size="sm" icon={<Upload />} onClick={() => setUpload({ replace: null })}>
            Upload inventory
          </Button>
        )
      }
    >
      {body}
      {upload && <UploadModal replace={upload.replace} onClose={() => setUpload(null)} />}
    </SectionCard>
  );
}

/** Parses and checks an inventory client-side, so obvious mistakes show before the upload. */
function parseInventory(text: string): { data: InventoryData; resources: number; edges: number } | { error: string } {
  if (!text.trim()) return { error: '' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const obj = Array.isArray(raw) ? { resources: raw } : raw;
  if (!obj || typeof obj !== 'object' || !Array.isArray((obj as InventoryData).resources)) return { error: 'Expected an object with a "resources" array (or an array of resources).' };
  const data = obj as InventoryData;
  if (data.edges !== undefined && !Array.isArray(data.edges)) return { error: '"edges" must be an array.' };
  if (!data.resources.length) return { error: 'The inventory has no resources.' };
  const bad = data.resources.findIndex((r) => !r || typeof r !== 'object' || !(r as Record<string, unknown>).id || !(r as Record<string, unknown>).provider || !(r as Record<string, unknown>).type);
  if (bad >= 0) return { error: `resources[${bad}] needs an id, a provider and a type.` };
  return { data: { resources: data.resources, ...(data.edges ? { edges: data.edges } : {}) }, resources: data.resources.length, edges: data.edges?.length ?? 0 };
}

function UploadModal({ replace, onClose }: { replace: InventoryItem | null; onClose(): void }) {
  const [name, setName] = useState(replace?.name ?? '');
  const [text, setText] = useState('');
  const [enabled, setEnabled] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const parsed = parseInventory(text);
  const ok = 'data' in parsed && (replace !== null || (name.trim().length > 0 && name.length <= 200));

  const save = useAction(
    async (): Promise<{ collected: CollectSummary }> => {
      if (!('data' in parsed)) throw new Error('Nothing to upload');
      return replace ? cloudMapApi.updateInventory(replace.id, { data: parsed.data }) : cloudMapApi.createInventory({ name: name.trim(), enabled, data: parsed.data });
    },
    {
      invalidate: ['cloud-map'],
      onSuccess: (r) => {
        collectToast(r.collected, replace ? 'Inventory replaced' : 'Inventory uploaded');
        onClose();
      },
    },
  );

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 30 * 1024 * 1024) return toast.error('The file is larger than 30 MB');
    const content = await file.text();
    setText(content);
    if (!replace && !name.trim()) setName(file.name.replace(/\.json$/i, ''));
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={replace ? `Replace ${replace.name}` : 'Upload an inventory'}
      description={replace ? 'The new file replaces every resource and connection of this inventory. Differences are recorded as changes.' : 'Resources and connections show on the map after the upload; later uploads are diffed into changes.'}
      icon={<Upload />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Upload />} disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>
            {replace ? 'Replace' : 'Upload'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {!replace && (
          <Field label="Name" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="On-prem datacenter" />
          </Field>
        )}
        <Field
          label="Inventory JSON"
          aside={
            <>
              <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
              <Button size="xs" variant="ghost" icon={<FileJson />} onClick={() => fileRef.current?.click()}>
                Choose a file…
              </Button>
            </>
          }
          error={'error' in parsed && parsed.error ? parsed.error : undefined}
          hint={'data' in parsed ? `${countOf(parsed.resources, 'resource')} and ${countOf(parsed.edges, 'connection')}` : 'Paste JSON or choose a file (up to 30 MB).'}
        >
          <Textarea mono rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder='{ "resources": [ … ], "edges": [ … ] }' spellCheck={false} />
        </Field>
        {!replace && <Toggle checked={enabled} onChange={setEnabled} label="Show on the map" description="Disabled inventories are kept but left out of collections." />}
        <details className="group rounded-lg border border-zinc-800 bg-zinc-950/40">
          <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-zinc-400 select-none hover:text-zinc-200">Format</summary>
          <div className="space-y-2 px-3 pb-3 text-xs text-zinc-500">
            <p>
              Each resource needs a stable <span className="font-mono text-zinc-400">id</span>, a <span className="font-mono text-zinc-400">provider</span> and a{' '}
              <span className="font-mono text-zinc-400">type</span>. Optional: name, account, region, zone, vpc, subnet, cluster, namespace, parentId, service, owner, tags and attrs. Edge kinds:
              contains, runs_on, calls, routes, uses, attached, replicates.
            </p>
            <CodeBlock code={FORMAT_EXAMPLE} />
          </div>
        </details>
      </div>
    </Modal>
  );
}
