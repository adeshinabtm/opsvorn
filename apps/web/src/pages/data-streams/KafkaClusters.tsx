import { Pencil, Plus, RefreshCw, Server, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, TD, TH, THead, TR, Table } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { dsmApi, useDsmKafkaClusters, type KafkaCluster, type KafkaClusterInput } from './api';

const splitList = (s: string) => [...new Set(s.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean))];

interface FormState {
  name: string;
  brokers: string;
  env: string;
  groups: string;
  topics: string;
  intervalSeconds: number | null;
  enabled: boolean;
}

function ClusterModal({ cluster, onClose }: { cluster: KafkaCluster | null; onClose: () => void }) {
  const [form, setForm] = useState<FormState>(() => ({
    name: cluster?.name ?? '',
    brokers: cluster ? cluster.brokers.split(',').join(', ') : '',
    env: cluster?.env ?? '',
    groups: cluster?.groups.join('\n') ?? '',
    topics: cluster?.topics.join('\n') ?? '',
    intervalSeconds: cluster?.intervalSeconds ?? 30,
    enabled: cluster?.enabled ?? true,
  }));
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const groups = splitList(form.groups);
  const topics = splitList(form.topics);
  const ready = Boolean(form.name.trim() && form.brokers.trim() && (groups.length || topics.length));

  const save = useAction(
    async () => {
      const body: KafkaClusterInput = {
        name: form.name.trim(),
        brokers: form.brokers.trim(),
        env: form.env.trim(),
        groups,
        topics,
        intervalSeconds: Math.min(3600, Math.max(10, Math.round(form.intervalSeconds ?? 30))),
        enabled: form.enabled,
      };
      return cluster ? dsmApi.updateKafkaCluster(cluster.id, body) : dsmApi.createKafkaCluster(body);
    },
    { invalidate: [['dsm', 'kafka-clusters']], success: cluster ? 'Kafka cluster updated' : 'Kafka cluster added', onSuccess: onClose },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Server />}
      title={cluster ? 'Edit Kafka cluster' : 'Add a Kafka cluster'}
      description="Opsvorn connects to the brokers on a schedule and reads each partition's latest offset and the committed offsets of your consumer groups, so lag in messages and seconds needs no consumer instrumentation."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ready} loading={save.isPending} onClick={() => save.mutate()}>
            {cluster ? 'Save cluster' : 'Add cluster'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required>
            <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="orders-prod" />
          </Field>
          <Field label="Environment" hint="Applied to the offsets, like env on spans.">
            <Input value={form.env} onChange={(e) => set('env', e.target.value)} placeholder="production" />
          </Field>
        </FormGrid>
        <Field label="Bootstrap brokers" required hint="host:port, comma-separated. PLAINTEXT listeners; the advertised broker addresses must be reachable from Opsvorn.">
          <Input mono value={form.brokers} onChange={(e) => set('brokers', e.target.value)} placeholder="kafka-1:9092, kafka-2:9092" />
        </Field>
        <FormGrid>
          <Field label="Consumer groups" hint="One per line or comma-separated.">
            <Textarea mono rows={4} value={form.groups} onChange={(e) => set('groups', e.target.value)} placeholder={'payments-svc\nsearch-indexer'} />
          </Field>
          <Field label="Topics" hint="Leave empty to watch every topic the groups commit to.">
            <Textarea mono rows={4} value={form.topics} onChange={(e) => set('topics', e.target.value)} placeholder="orders" />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Poll every">
            <NumberInput value={form.intervalSeconds} onChange={(v) => set('intervalSeconds', v)} min={10} max={3600} suffix="s" />
          </Field>
          <div className="flex items-end pb-2">
            <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
          </div>
        </FormGrid>
      </div>
    </Modal>
  );
}

function ClusterStatus({ cluster: c }: { cluster: KafkaCluster }) {
  if (!c.enabled) return <Badge tone="neutral">Disabled</Badge>;
  if (!c.lastPollAt) return <Badge tone="neutral">Waiting</Badge>;
  if (c.lastError) return <Badge tone="rose">Error</Badge>;
  return <Badge tone="emerald">OK</Badge>;
}

/** Kafka clusters the server polls for high watermarks and committed offsets (the dsm.kafka loop). */
export function KafkaClusters() {
  const canEdit = useCan('admin');
  const q = useDsmKafkaClusters();
  const [editing, setEditing] = useState<{ cluster: KafkaCluster | null } | null>(null);
  const toggle = useAction((c: KafkaCluster) => dsmApi.updateKafkaCluster(c.id, { enabled: !c.enabled }), { invalidate: [['dsm', 'kafka-clusters']] });
  const remove = useAction((c: KafkaCluster) => dsmApi.deleteKafkaCluster(c.id), { invalidate: [['dsm', 'kafka-clusters']], success: 'Kafka cluster removed' });
  const poll = useAction((c: KafkaCluster) => dsmApi.pollKafkaCluster(c.id), {
    invalidate: [['dsm']],
    onSuccess: ({ result: r }, c) => {
      const top = r.lag[0];
      const summary = `${pluralize(r.partitions, 'partition')}, ${formatNumber(r.groups)} ${r.groups === 1 ? 'group' : 'groups'}${top ? ` · most behind: ${top.group} on ${top.topic} (${pluralize(top.lag, 'message')})` : ''}`;
      if (r.ok) toast.success(`Polled ${c.name}`, { description: summary });
      else toast.error(`Polled ${c.name} with errors`, { description: r.errors.slice(0, 3).join('; '), duration: 10_000 });
    },
  });
  const list = q.data?.clusters ?? [];
  const add = (
    <Button size="sm" icon={<Plus />} onClick={() => setEditing({ cluster: null })}>
      Add cluster
    </Button>
  );

  return (
    <SectionCard
      title="Kafka clusters"
      icon={<Server />}
      description="Consumer lag straight from the brokers: Opsvorn polls each partition's latest offset and your consumer groups' committed offsets."
      actions={canEdit && list.length > 0 ? add : undefined}
      bodyClassName="p-0"
    >
      {q.isLoading ? (
        <LoadingState label="Loading Kafka clusters…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<Server />}
          title="No Kafka clusters"
          description="Add a cluster to get lag for consumers that are not traced, from any client library or language."
          action={canEdit ? add : undefined}
        />
      ) : (
        <Table>
          <THead>
            <TH>Cluster</TH>
            <TH>Consumer groups</TH>
            <TH>Topics</TH>
            <TH className="text-right">Every</TH>
            <TH>Last poll</TH>
            <TH>Status</TH>
            <TH>Enabled</TH>
            {canEdit && <TH />}
          </THead>
          <tbody>
            {list.map((c) => (
              <TR key={c.id}>
                <TD className="max-w-[280px]">
                  <div className="truncate text-[13px] font-medium text-zinc-100">
                    {c.name}
                    {c.env && <span className="ml-1.5 text-[11px] font-normal text-zinc-500">env:{c.env}</span>}
                  </div>
                  <div className="truncate font-mono text-[11px] text-zinc-500" title={c.brokers}>
                    {c.brokers.split(',').join(', ')}
                  </div>
                </TD>
                <TD className="max-w-[220px]">
                  <div className="truncate text-xs text-zinc-300" title={c.groups.join(', ')}>
                    {c.groups.length ? c.groups.join(', ') : <span className="text-zinc-500">none</span>}
                  </div>
                </TD>
                <TD className="max-w-[220px]">
                  <div className="truncate text-xs text-zinc-300" title={c.topics.join(', ')}>
                    {c.topics.length ? c.topics.join(', ') : <span className="text-zinc-500">all committed</span>}
                  </div>
                </TD>
                <TD className="tabular text-right text-xs text-zinc-400">{c.intervalSeconds}s</TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={c.lastPollAt ? new Date(c.lastPollAt).toISOString() : null} fallback="never" />
                </TD>
                <TD className="max-w-[300px]">
                  <ClusterStatus cluster={c} />
                  {c.enabled && c.lastError && (
                    <div className="mt-0.5 truncate text-[11px] text-rose-300/80" title={c.lastError}>
                      {c.lastError}
                    </div>
                  )}
                </TD>
                <TD>
                  <Toggle checked={c.enabled} disabled={!canEdit || toggle.isPending} onChange={() => toggle.mutate(c)} size="sm" />
                </TD>
                {canEdit && (
                  <TD className="whitespace-nowrap text-right">
                    <IconButton label="Poll now" size="sm" disabled={poll.isPending} onClick={() => poll.mutate(c)}>
                      <RefreshCw className={poll.isPending && poll.variables?.id === c.id ? 'animate-spin' : undefined} />
                    </IconButton>
                    <IconButton label="Edit cluster" size="sm" onClick={() => setEditing({ cluster: c })}>
                      <Pencil />
                    </IconButton>
                    <IconButton
                      label="Remove cluster"
                      size="sm"
                      onClick={async () => {
                        if (await confirmDialog({ title: `Remove "${c.name}"?`, message: 'Opsvorn stops polling it. Offsets already collected are kept.', confirmLabel: 'Remove', danger: true })) remove.mutate(c);
                      }}
                    >
                      <Trash2 />
                    </IconButton>
                  </TD>
                )}
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {editing && <ClusterModal key={editing.cluster?.id ?? 'new'} cluster={editing.cluster} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}
