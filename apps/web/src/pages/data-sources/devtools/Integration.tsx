import { describeProduced, type DeliveryOutcome, type DevtoolsDelivery, type DevtoolsIntegration, type DevtoolsIntegrationCreated, type DevtoolsProviderInfo } from '@shared/devtools';
import clsx from 'clsx';
import { KeyRound, ListChecks, RefreshCw, Settings2, ShieldCheck, Trash2, TriangleAlert, Wrench } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../../components/data';
import { Field, Input, SegmentedControl, Toggle } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Badge, Button } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { formatBytes, formatDateTime, formatMs, formatNumber, relativeTime } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { useDeleteIntegration, useDeliveries, useDevtoolsFacets, useIntegration, useRotateIntegration, useUpdateIntegration } from '../../delivery/api';
import { useParam } from '../../apm/util';
import NotFound from '../../NotFound';
import { BackLink, ProviderHeader, useProviderInfo } from './layout';
import { HealthBadge, OUTCOME_META, OutcomeBadge } from './meta';
import { ConfigEditor, SetupGuide, TestPanel } from './Setup';

type Tab = 'deliveries' | 'settings' | 'setup';

/** One connection: health, delivery log, test button, mapping settings and the provider-side setup. */
export default function IntegrationPage() {
  const { provider, id } = useParams();
  const { info, isLoading: infoLoading, error: infoError } = useProviderInfo(provider);
  const q = useIntegration(id);
  const i = q.data;
  useDocumentTitle(i ? `${i.name} · Dev tools` : 'Dev tools');
  if (infoLoading || q.isLoading) return <LoadingState />;
  if (infoError || q.error) {
    const err = infoError ?? q.error;
    if (err && 'status' in err && err.status === 404) return <NotFound />;
    return <ErrorState error={err} onRetry={() => void q.refetch()} />;
  }
  if (!info || !i || i.provider !== info.id) return <NotFound />;
  return <IntegrationView info={info} i={i} />;
}

function IntegrationView({ info, i }: { info: DevtoolsProviderInfo; i: DevtoolsIntegration }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const isResponder = useCan('responder');
  const [tab, setTab] = useParam('tab', 'deliveries');
  const [rotated, setRotated] = useState<DevtoolsIntegrationCreated | null>(null);
  const update = useUpdateIntegration();
  const toggle = useUpdateIntegration(i.enabled ? 'Integration paused' : 'Integration enabled');
  const rotate = useRotateIntegration(setRotated);
  const remove = useDeleteIntegration(() => void navigate(`/data-sources/devtools/${info.id}`, { replace: true }));
  const deliveries = useDeliveries(i.id, 100);
  const providerPath = `/data-sources/devtools/${info.id}`;

  const onRotate = async () => {
    const ok = await confirmDialog({
      title: 'Issue a new webhook URL?',
      message:
        i.secretSource === 'opsvorn'
          ? `The current URL and secret stop working immediately. Paste the new ones into ${info.label} right away.`
          : `The current URL stops working immediately. Paste the new one into ${info.label} right away.`,
      confirmLabel: 'Rotate',
      danger: true,
    });
    if (ok) rotate.mutate(i.id);
  };
  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${i.name}?`,
      message: `${info.label} deliveries to this webhook URL will be rejected. Deployments, pipelines and changes it already recorded stay.`,
      confirmLabel: 'Delete',
      danger: true,
      typeToConfirm: i.name,
    });
    if (ok) remove.mutate(i.id);
  };

  return (
    <div className="flex flex-col gap-5" data-testid="devtools-integration">
      <BackLink to={providerPath}>{info.label}</BackLink>
      <ProviderHeader
        info={info}
        title={i.name}
        badges={
          <>
            <HealthBadge integration={i} />
            {i.hasSecret ? (
              <Badge tone="emerald" icon={<ShieldCheck />}>
                Signed
              </Badge>
            ) : (
              <Badge tone="slate">URL token</Badge>
            )}
          </>
        }
        actions={
          isAdmin && (
            <>
              <Toggle size="sm" checked={i.enabled} disabled={toggle.isPending} onChange={(on) => toggle.mutate({ id: i.id, enabled: on })} label={i.enabled ? 'Enabled' : 'Paused'} />
              <Button size="sm" variant="secondary" icon={<RefreshCw />} loading={rotate.isPending} onClick={() => void onRotate()}>
                Rotate URL
              </Button>
              <Button size="sm" variant="danger" icon={<Trash2 />} loading={remove.isPending} onClick={() => void onDelete()}>
                Delete
              </Button>
            </>
          )
        }
      />
      {!i.enabled && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-xs text-zinc-400">
          Paused: deliveries are acknowledged with 202 and ignored, so {info.label} keeps the webhook healthy. Enable it to record them again.
        </div>
      )}
      {i.lastError && i.lastErrorAt && (
        <div
          className={clsx(
            'flex items-start gap-3 rounded-xl border px-4 py-3 text-[13px]',
            i.lastReceivedAt && i.lastErrorAt >= i.lastReceivedAt ? 'border-rose-500/30 bg-rose-500/[0.06] text-rose-100' : 'border-zinc-800 bg-zinc-900/40 text-zinc-300',
          )}
          data-testid="devtools-last-error"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{i.lastReceivedAt && i.lastErrorAt >= i.lastReceivedAt ? 'The latest delivery failed' : 'An earlier delivery failed'}</div>
            <div className="mt-0.5 text-xs break-words text-zinc-400">
              {i.lastError} · <span title={formatDateTime(i.lastErrorAt)}>{relativeTime(i.lastErrorAt)}</span>
            </div>
          </div>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="Accepted" value={formatNumber(i.counts.accepted)} tone={i.counts.accepted ? 'emerald' : 'neutral'} />
        <Stat label="Ignored" value={formatNumber(i.counts.ignored)} sub="Filtered or not relevant" />
        <Stat label="Rejected" value={formatNumber(i.counts.rejected)} tone={i.counts.rejected ? 'rose' : 'neutral'} sub="Bad signature or payload" />
        <Stat label="Duplicates" value={formatNumber(i.counts.duplicate)} tone={i.counts.duplicate ? 'sky' : 'neutral'} sub="Redelivered, kept once" />
        <Stat
          label="Last delivery"
          value={i.lastReceivedAt ? relativeTime(i.lastReceivedAt) : 'Never'}
          sub={i.lastReceivedAt ? formatDateTime(i.lastReceivedAt) : `Created ${relativeTime(i.createdAt)}`}
        />
      </div>
      {isResponder && (
        <SectionCard title="Send a test event" description={`Runs a signed ${info.label} sample through the same verification and parsing as a real delivery. Nothing is stored.`}>
          <TestPanel integration={i} info={info} />
        </SectionCard>
      )}
      <div>
        <Tabs<Tab>
          value={(['deliveries', 'settings', 'setup'] as const).includes(tab as Tab) ? (tab as Tab) : 'deliveries'}
          onChange={setTab}
          tabs={[
            { value: 'deliveries', label: 'Deliveries', icon: <ListChecks />, count: deliveries.data?.length ?? null },
            { value: 'settings', label: 'Mapping', icon: <Settings2 /> },
            { value: 'setup', label: `Setup in ${info.label}`, icon: <Wrench /> },
          ]}
        />
        <div className="pt-4">
          {tab === 'settings' ? (
            <SettingsTab info={info} i={i} isAdmin={isAdmin} saving={update.isPending} onSave={(d) => update.mutate({ id: i.id, name: d.name || i.name, config: d.config })} />
          ) : tab === 'setup' ? (
            <SectionCard title={`Webhook in ${info.label}`} description="The full URL and generated secrets are only shown when you connect or rotate.">
              <SetupGuide info={info} values={{ url: i.webhookUrlMasked, urlMasked: true, secret: null, secretSource: i.secretSource }} />
            </SectionCard>
          ) : (
            <DeliveriesTab q={deliveries} />
          )}
        </div>
      </div>
      <Modal
        open={rotated !== null}
        onClose={() => setRotated(null)}
        size="lg"
        icon={<KeyRound />}
        title="New webhook URL"
        description={`Paste it into ${info.label} now; the previous one already stopped working.`}
        footer={
          <Button variant="primary" onClick={() => setRotated(null)}>
            I have updated {info.label}
          </Button>
        }
      >
        {rotated && (
          <SetupGuide info={info} compact values={{ url: rotated.webhookUrl, urlMasked: false, secret: rotated.secret, secretSource: rotated.integration.secretSource }} />
        )}
      </Modal>
    </div>
  );
}

function DeliveriesTab({ q }: { q: ReturnType<typeof useDeliveries> }) {
  const [outcome, setOutcome] = useState<'all' | DeliveryOutcome>('all');
  const list = useMemo(() => q.data ?? [], [q.data]);
  const counts = useMemo(() => {
    const c: Partial<Record<DeliveryOutcome, number>> = {};
    for (const d of list) c[d.outcome] = (c[d.outcome] ?? 0) + 1;
    return c;
  }, [list]);
  const shown = outcome === 'all' ? list : list.filter((d) => d.outcome === outcome);
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (!list.length) return <EmptyState icon={<ListChecks />} title="No deliveries yet" description="Every request to the webhook URL shows up here with its outcome, including rejected ones." />;
  const outcomes = (Object.keys(OUTCOME_META) as DeliveryOutcome[]).filter((o) => counts[o]);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<'all' | DeliveryOutcome>
          size="sm"
          value={outcome}
          onChange={setOutcome}
          options={[{ value: 'all', label: 'All', count: list.length }, ...outcomes.map((o) => ({ value: o, label: OUTCOME_META[o].label, count: counts[o] }))]}
        />
        <span className="ml-auto text-[11px] text-zinc-500">Latest {list.length} deliveries · refreshes every 10 s</span>
      </div>
      <SectionCard title="Delivery log" bodyClassName="p-0">
        <Table>
          <THead>
            <TH>Received</TH>
            <TH>Event</TH>
            <TH>Outcome</TH>
            <TH>Result</TH>
            <TH className="text-right">HTTP</TH>
            <TH className="text-right">Time</TH>
            <TH className="text-right">Size</TH>
            <TH>Delivery ID</TH>
          </THead>
          <tbody>
            {shown.map((d) => (
              <DeliveryRow key={d.id} d={d} />
            ))}
          </tbody>
        </Table>
      </SectionCard>
    </div>
  );
}

function DeliveryRow({ d }: { d: DevtoolsDelivery }) {
  const result = d.outcome === 'accepted' ? describeProduced(d.produced) : (d.reason ?? '—');
  return (
    <TR>
      <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(d.receivedAt)}>
        {relativeTime(d.receivedAt)}
      </TD>
      <TD className="font-mono text-xs text-zinc-200">{d.event || '—'}</TD>
      <TD>
        <OutcomeBadge outcome={d.outcome} />
      </TD>
      <TD className={clsx('max-w-[26rem] text-xs', d.outcome === 'rejected' || d.outcome === 'error' ? 'text-rose-200' : 'text-zinc-400')}>
        <span className="line-clamp-2 break-words" title={d.reason ?? undefined}>
          {result}
        </span>
      </TD>
      <TD className={clsx('tabular text-right font-mono text-xs', d.status >= 400 ? 'text-rose-300' : 'text-zinc-400')}>{d.status}</TD>
      <TD className="tabular text-right text-xs text-zinc-500">{formatMs(d.durationMs)}</TD>
      <TD className="tabular text-right text-xs text-zinc-500">{formatBytes(d.bytes)}</TD>
      <TD className="max-w-[12rem] truncate font-mono text-[11px] text-zinc-500" title={d.deliveryId ?? undefined}>
        {d.deliveryId ?? '—'}
      </TD>
    </TR>
  );
}

function SettingsTab({
  info,
  i,
  isAdmin,
  saving,
  onSave,
}: {
  info: DevtoolsProviderInfo;
  i: DevtoolsIntegration;
  isAdmin: boolean;
  saving: boolean;
  onSave: (d: { name: string; config: DevtoolsIntegration['config'] }) => void;
}) {
  const facets = useDevtoolsFacets().data;
  return (
    <div className="flex flex-col gap-5">
      <SectionCard title="Mapping" description={isAdmin ? 'Applies to deliveries received from now on.' : 'Only admins can change the mapping.'}>
        <ConfigEditor
          key={i.updatedAt}
          info={info}
          initial={i.config}
          initialName={i.name}
          services={facets?.services ?? []}
          envs={facets?.envs ?? []}
          readOnly={!isAdmin}
          saving={saving}
          onSave={onSave}
        />
      </SectionCard>
      {isAdmin && <SecretCard info={info} i={i} />}
    </div>
  );
}

function SecretCard({ info, i }: { info: DevtoolsProviderInfo; i: DevtoolsIntegration }) {
  const [secret, setSecret] = useState('');
  const save = useUpdateIntegration('Secret saved');
  const clear = useUpdateIntegration('Secret removed');
  const short = secret.trim().length > 0 && secret.trim().length < 8;
  if (info.secretMode === 'none') {
    return (
      <SectionCard title="Authentication" icon={<KeyRound />}>
        <p className="text-xs leading-relaxed text-zinc-400">
          {info.label} cannot sign deliveries, so the secret token in the webhook URL authenticates them. Rotate the URL if it leaks.
        </p>
      </SectionCard>
    );
  }
  const state =
    i.secretSource === 'opsvorn'
      ? `Signed with a ${info.secretLabel.toLowerCase()} generated by Opsvorn. Rotating the URL issues a new one.`
      : i.secretSource === 'provider'
        ? `Signed with the ${info.secretLabel.toLowerCase()} you pasted from ${info.label}.`
        : `No ${info.secretLabel.toLowerCase()}: the token in the URL alone authenticates deliveries. Add one so Opsvorn verifies every delivery.`;
  const onRemove = async () => {
    const ok = await confirmDialog({
      title: `Remove the ${info.secretLabel.toLowerCase()}?`,
      message: `Opsvorn stops verifying signatures and the URL token alone authenticates ${info.label} deliveries.`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) clear.mutate({ id: i.id, secret: null });
  };
  return (
    <SectionCard title="Authentication" icon={<KeyRound />} description={info.signature}>
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-zinc-400">{state}</p>
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            if (!secret.trim() || short) return;
            save.mutate({ id: i.id, secret: secret.trim() }, { onSuccess: () => setSecret('') });
          }}
        >
          <Field
            label={i.hasSecret ? `Replace ${info.secretLabel.toLowerCase()}` : `Add ${info.secretLabel.toLowerCase()}`}
            error={short ? 'Secrets are at least 8 characters' : undefined}
            hint={info.secretMode === 'generate' ? `Only if you set your own secret in ${info.label}.` : `Copy it from the webhook settings in ${info.label}.`}
          >
            <Input type="password" mono autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="Paste the secret" />
          </Field>
          <div className="flex gap-2 sm:pb-[22px]">
            <Button type="submit" variant="secondary" loading={save.isPending} disabled={!secret.trim() || short}>
              Save secret
            </Button>
            {i.hasSecret && info.secretMode === 'paste' && (
              <Button type="button" variant="ghost" loading={clear.isPending} onClick={() => void onRemove()}>
                Remove
              </Button>
            )}
          </div>
        </form>
      </div>
    </SectionCard>
  );
}
