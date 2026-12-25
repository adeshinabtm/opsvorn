import { useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Microscope, RotateCcw, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { AiInvestigation } from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SegmentedControl } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { formatDateTime, formatMs, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { aiApi, aiKeys, useAiStatus, useInvestigation, useInvestigations } from './api';
import { FollowUpButton, InvestigationView, PostButton } from './InvestigateButton';
import { AssistantDisabled, AssistantNav, ConfidenceBadge, InvestigationStatus } from './util';

type Filter = 'all' | 'incident' | 'alert';

export function InvestigationsPage() {
  useDocumentTitle('Investigations · Assistant');
  const status = useAiStatus();
  const [filter, setFilter] = useState<Filter>('all');
  const [starting, setStarting] = useState(false);
  const list = useInvestigations({ targetType: filter === 'all' ? undefined : filter, limit: 100 }, status.data?.enabled !== false);
  const navigate = useNavigate();
  const rows = list.data ?? [];
  return (
    <div>
      <PageHeader
        icon={<Sparkles />}
        title="Investigations"
        description="Root-cause analysis for alerts and incidents: recent changes, error patterns, failing endpoints, dependencies and similar past incidents, ranked into likely causes."
        actions={
          <Button variant="primary" size="sm" icon={<Microscope />} onClick={() => setStarting(true)} disabled={status.data?.enabled === false}>
            New investigation
          </Button>
        }
        className="mb-4"
      />
      <AssistantNav />
      {status.data && !status.data.enabled ? (
        <AssistantDisabled />
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <SegmentedControl<Filter>
              size="sm"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All' },
                { value: 'incident', label: 'Incidents' },
                { value: 'alert', label: 'Alerts' },
              ]}
            />
            <span className="text-[12px] text-zinc-500">
              {status.data?.autoInvestigate && status.data.autoInvestigate !== 'off'
                ? `New ${status.data.autoInvestigate === 'critical' ? 'critical' : 'critical and high'} alerts and incidents are investigated automatically.`
                : 'Start one from any alert or incident with "Investigate with AI".'}
            </span>
          </div>
          <Card>
            {list.isLoading ? (
              <LoadingState />
            ) : list.error ? (
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            ) : !rows.length ? (
              <EmptyState
                icon={<Microscope />}
                title="No investigations yet"
                description="Open an alert or incident and choose Investigate with AI, or start one here."
                action={
                  <Button size="sm" icon={<Microscope />} onClick={() => setStarting(true)}>
                    New investigation
                  </Button>
                }
              />
            ) : (
              <Table>
                <THead>
                  <TH>Status</TH>
                  <TH>Target</TH>
                  <TH className="hidden md:table-cell">Most likely cause</TH>
                  <TH className="hidden md:table-cell">Started</TH>
                  <TH priority={3} className="hidden text-right md:table-cell">Took</TH>
                </THead>
                <tbody>
                  {rows.map((inv) => (
                    <InvestigationRow key={inv.id} inv={inv} onOpen={() => navigate(`/assistant/investigations/${inv.id}`)} />
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
      {starting && <StartModal onClose={() => setStarting(false)} />}
    </div>
  );
}

function InvestigationRow({ inv, onOpen }: { inv: AiInvestigation; onOpen: () => void }) {
  const top = inv.hypotheses[0];
  const ref = inv.targetType === 'incident' ? inv.targetRef : `Alert #${inv.targetRef}`;
  const name = inv.targetTitle.startsWith(`${ref}: `) ? inv.targetTitle.slice(ref.length + 2) : inv.targetTitle;
  const pending = inv.status === 'running' ? 'Working…' : inv.status === 'failed' ? (inv.error ?? 'Failed') : 'Nothing stood out';
  return (
    <TR onClick={onOpen}>
      <TD className="whitespace-nowrap md:w-36">
        <InvestigationStatus inv={inv} />
        <div className="mt-1.5 text-[12px] text-zinc-500 md:hidden">{relativeTime(inv.createdAt)}</div>
      </TD>
      <TD className="w-full max-w-0 md:w-auto md:max-w-[22rem]">
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={inv.targetType === 'incident' ? 'rose' : 'amber'} className="shrink-0">
            {ref}
          </Badge>
          <span className="truncate text-zinc-200" title={inv.targetTitle}>
            {name}
          </span>
        </div>
        <div className="mt-1.5 truncate text-[12px] text-zinc-500 md:hidden">{top ? top.title : pending}</div>
      </TD>
      <TD className="hidden max-w-[26rem] md:table-cell">
        {top ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-zinc-300">{top.title}</span>
            <span className="shrink-0">
              <ConfidenceBadge confidence={top.confidence} score={top.score} />
            </span>
          </div>
        ) : (
          <span className="text-zinc-600">{pending}</span>
        )}
      </TD>
      <TD className="hidden whitespace-nowrap text-zinc-500 md:table-cell" title={formatDateTime(inv.createdAt)}>
        {relativeTime(inv.createdAt)}
        <span className="text-zinc-600"> · {inv.trigger === 'auto' ? 'auto' : (inv.createdBy?.name ?? 'manual')}</span>
      </TD>
      <TD priority={3} className="hidden text-right whitespace-nowrap text-zinc-500 tabular-nums md:table-cell">{inv.finishedAt ? formatMs(inv.finishedAt - inv.createdAt) : '—'}</TD>
    </TR>
  );
}

function StartModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [type, setType] = useState<'incident' | 'alert'>('incident');
  const [ref, setRef] = useState('');
  const value = ref.trim().replace(/^#/, '');
  const valid = type === 'incident' ? /^([a-z][a-z0-9]*-)?\d+$/i.test(value) : /^\d+$/.test(value);
  const start = useAction(
    () => aiApi.investigate({ targetType: type, ref: type === 'incident' ? (/^\d+$/.test(value) ? `INC-${value}` : value.toUpperCase()) : value }),
    {
      invalidate: [['assistant', 'investigations']],
      onSuccess: (inv) => {
        qc.setQueryData(aiKeys.investigation(inv.id), inv);
        onClose();
        navigate(`/assistant/investigations/${inv.id}`);
      },
    },
  );
  return (
    <Modal
      open
      onClose={onClose}
      title="New investigation"
      description="Investigations read only; nothing is changed until you post the result."
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Microscope />} loading={start.isPending} disabled={!valid} onClick={() => start.mutate()}>
            Investigate
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) start.mutate();
        }}
      >
        <SegmentedControl<'incident' | 'alert'>
          value={type}
          onChange={setType}
          options={[
            { value: 'incident', label: 'Incident' },
            { value: 'alert', label: 'Alert' },
          ]}
        />
        <Field label={type === 'incident' ? 'Incident' : 'Alert number'} hint={type === 'incident' ? 'For example INC-7' : 'The number in the alert URL, for example 12'}>
          <Input autoFocus value={ref} onChange={(e) => setRef(e.target.value)} placeholder={type === 'incident' ? 'INC-7' : '12'} mono />
        </Field>
      </form>
    </Modal>
  );
}

export function InvestigationPage() {
  const { id } = useParams();
  const q = useInvestigation(id);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const inv = q.data;
  useDocumentTitle(inv ? `${inv.targetTitle} · Investigation` : 'Investigation');
  const rerun = useAction(() => aiApi.investigate({ targetType: inv!.targetType, ref: inv!.targetRef }), {
    invalidate: [['assistant', 'investigations']],
    onSuccess: (n) => {
      qc.setQueryData(aiKeys.investigation(n.id), n);
      navigate(`/assistant/investigations/${n.id}`);
    },
  });
  if (q.isLoading) return <LoadingState label="Loading investigation" />;
  if (q.error || !inv)
    return (
      <div>
        <PageHeader title="Investigation" back={{ to: '/assistant/investigations', label: 'Investigations' }} />
        <ErrorState error={q.error ?? new Error('Investigation not found')} onRetry={() => void q.refetch()} />
      </div>
    );
  return (
    <div>
      <PageHeader
        back={{ to: '/assistant/investigations', label: 'Investigations' }}
        icon={<Microscope />}
        title={inv.targetTitle}
        description={
          <span>
            {inv.targetType === 'incident' ? 'Incident' : 'Alert'}{' '}
            <Link to={inv.targetUrl} className="text-accent-300 hover:text-accent-200">
              {inv.targetType === 'incident' ? inv.targetRef : `#${inv.targetRef}`}
            </Link>{' '}
            · investigated {formatDateTime(inv.createdAt)}
          </span>
        }
        actions={
          <>
            <FollowUpButton inv={inv} />
            <Button size="sm" variant="ghost" icon={<RotateCcw />} loading={rerun.isPending} disabled={inv.status === 'running'} onClick={() => rerun.mutate()}>
              Run again
            </Button>
            {inv.status === 'done' && <PostButton inv={inv} />}
            <ButtonLink size="sm" to={inv.targetUrl} icon={<ArrowUpRight />}>
              {inv.targetType === 'incident' ? 'Open incident' : 'Open alert'}
            </ButtonLink>
          </>
        }
      />
      <div className="max-w-5xl">
        <InvestigationView inv={inv} />
      </div>
    </div>
  );
}
