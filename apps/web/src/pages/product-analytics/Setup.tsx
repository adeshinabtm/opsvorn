import { useQuery } from '@tanstack/react-query';
import { Cable, Ellipsis, KeyRound, Plus, RadioTower, RotateCcw, Send, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CodeBlock, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { analyticsApi, useAnalyticsSettings, useSources, type AnalyticsSettings, type AnalyticsSource } from './api';
import { PaHeader } from './common';
import { ImportCard } from './Import';

const KINDS: Array<{ value: AnalyticsSource['kind']; label: string }> = [
  { value: 'browser', label: 'Browser' },
  { value: 'server', label: 'Server' },
  { value: 'mobile', label: 'Mobile' },
  { value: 'import', label: 'Import' },
];

type Lang = 'browser' | 'node' | 'python' | 'mobile' | 'http' | 'native';

export default function Setup() {
  useDocumentTitle('Setup · Product analytics');
  const sources = useSources();
  const settings = useAnalyticsSettings();
  const isAdmin = useCan('admin');
  const [creating, setCreating] = useState(false);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const list = sources.data?.sources ?? [];
  const selected = list.find((s) => s.id === sourceId) ?? list[0] ?? null;

  return (
    <div>
      <PaHeader tab="setup" />
      <div className="flex flex-col gap-4">
        <SectionCard
          title="Sources"
          icon={<KeyRound />}
          description="Each source has its own write key, so you can tell apps apart and rotate keys independently."
          bodyClassName="p-0"
          actions={
            isAdmin && (
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                New source
              </Button>
            )
          }
        >
          {sources.error ? (
            <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
          ) : !sources.data ? (
            <LoadingState />
          ) : !list.length ? (
            <EmptyState
              compact
              icon={<KeyRound className="size-6" />}
              title="No sources yet"
              description="Create a source to get a Segment-compatible write key. RUM apps are bridged automatically and need no source."
              action={
                isAdmin && (
                  <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                    New source
                  </Button>
                )
              }
            />
          ) : (
            <SourcesTable sources={list} />
          )}
        </SectionCard>

        {settings.data && <Snippets settings={settings.data} sources={list} selected={selected} onSelect={setSourceId} />}

        <div className="grid gap-4 lg:grid-cols-2">
          {settings.error ? <ErrorState error={settings.error} /> : settings.data ? <BridgeCard settings={settings.data} /> : <LoadingState />}
          {settings.data && (
            <SectionCard title="Endpoints" icon={<Cable />} description="Where data goes, derived from this server's public URL.">
              <DescriptionList
                items={[
                  ['Segment API host', <CopyField key="h" value={settings.data.endpoints.apiHost} />],
                  ['Settings CDN', <CopyField key="c" value={settings.data.endpoints.cdnUrl} />],
                  ['Batch endpoint', <CopyField key="b" value={settings.data.endpoints.batchUrl} />],
                  ['Native intake', <CopyField key="n" value={settings.data.endpoints.nativeUrl} />],
                  ['History import', <CopyField key="i" value={settings.data.endpoints.importUrl} />],
                  ['Raw events kept', `${formatNumber(settings.data.retentionDays)} days (profiles, identities and definitions are kept)`],
                ]}
              />
            </SectionCard>
          )}
        </div>

        {settings.data && <ImportCard settings={settings.data} sources={list} />}
      </div>
      <CreateSourceModal open={creating} onClose={() => setCreating(false)} onCreated={(s) => setSourceId(s.id)} />
    </div>
  );
}

function SourcesTable({ sources }: { sources: AnalyticsSource[] }) {
  const isAdmin = useCan('admin');
  const canTest = useCan('responder');
  const invalidate = [['analytics', 'sources']];
  const toggle = useAction((s: AnalyticsSource) => analyticsApi.updateSource(s.id, { enabled: !s.enabled }), {
    invalidate,
    success: (s) => (s.enabled ? `${s.name} enabled` : `${s.name} disabled — its events are rejected`),
  });
  const test = useAction((s: AnalyticsSource) => analyticsApi.testSource(s.id), {
    invalidate,
    success: (r) => (r.stored ? 'Test event stored — look for “Test Event” in the live view' : r.duplicates ? 'Test event was a duplicate' : 'Test event accepted'),
  });
  const rotate = useAction((s: AnalyticsSource) => analyticsApi.rotateSource(s.id), { invalidate, success: 'Write key rotated — update your apps' });
  const remove = useAction((s: AnalyticsSource) => analyticsApi.deleteSource(s.id), { invalidate, success: 'Source deleted' });
  return (
    <Table>
      <THead>
        <TH>Source</TH>
        <TH>Write key</TH>
        <TH>Allowed origins</TH>
        <TH className="text-right">Events</TH>
        <TH>Last event</TH>
        <TH>Enabled</TH>
        <TH />
      </THead>
      <tbody>
        {sources.map((s) => (
          <TR key={s.id}>
            <TD>
              <div className="font-medium text-zinc-100">{s.name}</div>
              <Badge tone="slate">{KINDS.find((k) => k.value === s.kind)?.label ?? s.kind}</Badge>
            </TD>
            <TD className="w-72">
              <CopyField value={s.writeKey} />
            </TD>
            <TD className="max-w-xs text-xs text-zinc-400">{s.allowedOrigins.length ? s.allowedOrigins.join(', ') : <span className="text-zinc-600">any</span>}</TD>
            <TD className="tabular text-right text-zinc-200">{formatNumber(s.eventCount)}</TD>
            <TD className="whitespace-nowrap text-zinc-400">{s.lastEventAt ? relativeTime(s.lastEventAt) : <span className="text-zinc-600">never</span>}</TD>
            <TD>
              <Toggle checked={s.enabled} onChange={() => toggle.mutate(s)} disabled={!isAdmin} label={s.enabled ? 'On' : 'Off'} />
            </TD>
            <TD className="text-right">
              <div className="flex items-center justify-end gap-1">
                {canTest && (
                  <Button size="xs" variant="ghost" icon={<Send />} loading={test.isPending && test.variables?.id === s.id} onClick={() => test.mutate(s)}>
                    Test
                  </Button>
                )}
                {isAdmin && (
                  <Menu
                    align="right"
                    trigger={({ toggle: t }) => (
                      <IconButton label={`Actions for ${s.name}`} size="sm" onClick={t}>
                        <Ellipsis />
                      </IconButton>
                    )}
                    items={[
                      {
                        label: 'Rotate write key',
                        icon: <RotateCcw />,
                        onClick: async () => {
                          if (await confirmDialog({ title: `Rotate the key for ${s.name}?`, message: 'The old key stops working immediately.', confirmLabel: 'Rotate', danger: true })) rotate.mutate(s);
                        },
                      },
                      'divider',
                      {
                        label: 'Delete source',
                        icon: <Trash2 />,
                        danger: true,
                        onClick: async () => {
                          if (await confirmDialog({ title: `Delete ${s.name}?`, message: 'Its key stops working. Events already received are kept.', confirmLabel: 'Delete', danger: true }))
                            remove.mutate(s);
                        },
                      },
                    ]}
                  />
                )}
              </div>
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function CreateSourceModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (s: AnalyticsSource) => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AnalyticsSource['kind']>('browser');
  const [origins, setOrigins] = useState<string[]>([]);
  const close = () => {
    setName('');
    setKind('browser');
    setOrigins([]);
    onClose();
  };
  const create = useAction(() => analyticsApi.createSource({ name: name.trim(), kind, allowedOrigins: origins }), {
    invalidate: [['analytics', 'sources']],
    success: 'Source created',
    onSuccess: (s) => {
      onCreated(s);
      close();
    },
  });
  return (
    <Modal
      open={open}
      onClose={close}
      title="New source"
      icon={<KeyRound />}
      description="Sources are Segment-compatible: point any Segment library at Opsvorn with this write key."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} loading={create.isPending} onClick={() => create.mutate(undefined)}>
            Create source
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Storefront web" autoFocus />
        </Field>
        <Field label="Kind">
          <SegmentedControl<AnalyticsSource['kind']> value={kind} onChange={setKind} options={KINDS} />
        </Field>
        {kind === 'browser' && (
          <Field label="Allowed origins" hint="Browsers on other origins are rejected. Leave empty to accept any origin, e.g. https://shop.example.com">
            <TagInput value={origins} onChange={setOrigins} placeholder="https://…" />
          </Field>
        )}
      </div>
    </Modal>
  );
}

function snippet(lang: Lang, e: AnalyticsSettings['endpoints'], key: string): string {
  const host = e.baseUrl.replace(/^https?:\/\//, '');
  switch (lang) {
    case 'browser':
      return `// npm install @segment/analytics-next
import { AnalyticsBrowser } from '@segment/analytics-next';

export const analytics = AnalyticsBrowser.load(
  { writeKey: '${key}', cdnURL: '${e.cdnUrl}' },
  { integrations: { 'Segment.io': { apiHost: '${e.apiHost}', protocol: '${e.protocol}' } } },
);

analytics.identify('user_123', { email: 'ada@example.com', plan: 'pro' });
analytics.group('acme', { name: 'Acme Inc', plan: 'enterprise' });
analytics.track('Order Completed', { revenue: 42.5, currency: 'USD' });
analytics.page();`;
    case 'node':
      return `// npm install @segment/analytics-node
import { Analytics } from '@segment/analytics-node';

const analytics = new Analytics({ writeKey: '${key}', host: '${e.baseUrl}', path: '/segment/v1/batch' });

analytics.identify({ userId: 'user_123', traits: { email: 'ada@example.com', plan: 'pro' } });
analytics.track({ userId: 'user_123', event: 'Order Completed', properties: { revenue: 42.5 } });

// Flush before the process exits.
await analytics.closeAndFlush();`;
    case 'python':
      return `# pip install segment-analytics-python
import segment.analytics as analytics

analytics.write_key = '${key}'
analytics.host = '${e.baseUrl}/segment'

analytics.identify('user_123', {'email': 'ada@example.com', 'plan': 'pro'})
analytics.track('user_123', 'Order Completed', {'revenue': 42.5})
analytics.flush()`;
    case 'mobile':
      return `// iOS — analytics-swift
let config = Configuration(writeKey: "${key}")
    .apiHost("${host}/segment/v1")
    .cdnHost("${host}/segment/v1")
let analytics = Analytics(configuration: config)
analytics.track(name: "Order Completed", properties: ["revenue": 42.5])

// Android — analytics-kotlin
val analytics = Analytics("${key}", applicationContext) {
    apiHost = "${host}/segment/v1"
    cdnHost = "${host}/segment/v1"
}
analytics.track("Order Completed", buildJsonObject { put("revenue", 42.5) })`;
    case 'http':
      return `curl -X POST '${e.batchUrl}' \\
  -u '${key}:' \\
  -H 'Content-Type: application/json' \\
  -d '{
    "batch": [
      { "type": "identify", "userId": "user_123", "traits": { "email": "ada@example.com" } },
      { "type": "track", "userId": "user_123", "event": "Order Completed", "properties": { "revenue": 42.5 } }
    ]
  }'`;
    case 'native':
      return `# Native intake with an Opsvorn ingest key (Settings → Ingest keys); same message format.
curl -X POST '${e.nativeUrl}' \\
  -H 'X-Vigil-Key: <ingest key>' \\
  -H 'Content-Type: application/json' \\
  -d '[{ "type": "track", "userId": "user_123", "event": "Order Completed", "properties": { "revenue": 42.5 } }]'`;
  }
}

function Snippets({
  settings,
  sources,
  selected,
  onSelect,
}: {
  settings: AnalyticsSettings;
  sources: AnalyticsSource[];
  selected: AnalyticsSource | null;
  onSelect: (id: string) => void;
}) {
  const [lang, setLang] = useState<Lang>('browser');
  const key = selected?.writeKey ?? '<write key>';
  const code = useMemo(() => snippet(lang, settings.endpoints, key), [lang, settings.endpoints, key]);
  return (
    <SectionCard
      title="Send data"
      icon={<Send />}
      description="Opsvorn speaks the Segment tracking API: identify, track, page, screen, group and alias, with batching, dedup by messageId and late or offline events."
      actions={
        sources.length > 1 && (
          <Select
            aria-label="Source"
            inputSize="sm"
            className="w-48"
            value={selected?.id ?? ''}
            onChange={(e) => onSelect(e.target.value)}
            options={sources.map((s) => ({ value: s.id, label: s.name }))}
          />
        )
      }
    >
      <div className="flex flex-col gap-3">
        <SegmentedControl<Lang>
          size="sm"
          value={lang}
          onChange={setLang}
          options={[
            { value: 'browser', label: 'Browser' },
            { value: 'node', label: 'Node.js' },
            { value: 'python', label: 'Python' },
            { value: 'mobile', label: 'iOS / Android' },
            { value: 'http', label: 'HTTP API' },
            { value: 'native', label: 'Ingest key' },
          ]}
        />
        <CodeBlock code={code} />
        <p className="text-xs text-zinc-500">
          Already using Segment? Keep your instrumentation and change only the host and write key. Identify calls merge earlier anonymous activity into the user, across
          devices.
        </p>
      </div>
    </SectionCard>
  );
}

function BridgeCard({ settings }: { settings: AnalyticsSettings }) {
  const isAdmin = useCan('admin');
  const apps = useQuery({ queryKey: ['analytics', 'rum-apps'], queryFn: analyticsApi.rumApps, staleTime: 60_000 });
  const save = useAction((bridge: Partial<AnalyticsSettings['bridge']>) => analyticsApi.saveSettings({ bridge }), {
    invalidate: [['analytics', 'settings']],
    success: 'Bridge settings saved',
  });
  const reset = useAction(() => analyticsApi.resetBridge(), {
    onSuccess: () => toast.success('The bridge will re-read the last hour of RUM data on its next run'),
  });
  const options = (apps.data?.apps ?? []).map((a) => ({ value: a.id, label: a.name, hint: `${a.service} · ${a.env}` }));
  for (const id of settings.bridge.excludeApps) if (!options.some((o) => o.value === id)) options.push({ value: id, label: id, hint: 'deleted app' });
  return (
    <SectionCard title="Real user monitoring bridge" icon={<RadioTower />} description="Page views and custom actions from RUM apps flow in automatically — no second SDK needed.">
      <div className="flex flex-col gap-3">
        <Toggle
          checked={settings.bridge.enabled}
          disabled={!isAdmin || save.isPending}
          onChange={(enabled) => save.mutate({ enabled })}
          label="Copy RUM views and actions into product analytics"
          description="Users identified in RUM (setUser) become people here; sessions link back to their replays."
        />
        <Field label="Except these apps">
          <MultiSelect
            value={settings.bridge.excludeApps}
            onChange={(excludeApps) => save.mutate({ excludeApps })}
            options={options}
            placeholder="No apps excluded"
            emptyText="No RUM apps"
            disabled={!isAdmin || !settings.bridge.enabled}
          />
        </Field>
        {isAdmin && (
          <div>
            <Button
              size="sm"
              variant="ghost"
              icon={<RotateCcw />}
              loading={reset.isPending}
              onClick={async () => {
                if (await confirmDialog({ title: 'Replay the last hour?', message: 'Events already copied are skipped, so nothing is counted twice.', confirmLabel: 'Replay' })) reset.mutate(undefined);
              }}
            >
              Replay the last hour
            </Button>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
