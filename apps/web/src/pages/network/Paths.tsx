import { clsx } from 'clsx';
import { Plus, Route, TriangleAlert } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { PathHop, PathTest } from '@shared/network';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, SearchInput, Select } from '../../components/form';
import { LocationField, LocationTag } from '../../components/location';
import { Modal } from '../../components/overlay';
import { SEVERITIES, SEVERITY_META } from '../../components/status';
import { Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatInterval, formatLatency } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { useCreatePath, usePathTests, useUpdatePath, type PathInput } from './api';
import { Banner, Dot, NetworkNav, PATH_STATUS_META, PathStatusBadge, pathTestPath } from './parts';

// ---------------------------------------------------------------- hop helpers (shared with PathPage)

export type HopTone = 'ok' | 'lossy' | 'lost' | 'silent';

export function hopTone(h: PathHop): HopTone {
  if (!h.ip) return 'silent';
  if (h.lossPct >= 100) return 'lost';
  return h.lossPct > 0 ? 'lossy' : 'ok';
}

export const HOP_TONE_META: Record<HopTone, { label: string; dot: string; ring: string; text: string }> = {
  ok: { label: 'Answering', dot: 'bg-emerald-400', ring: 'border-emerald-500/40', text: 'text-emerald-300' },
  lossy: { label: 'Some loss', dot: 'bg-amber-400', ring: 'border-amber-500/50', text: 'text-amber-300' },
  lost: { label: 'No replies', dot: 'bg-rose-500', ring: 'border-rose-500/50', text: 'text-rose-300' },
  silent: { label: 'Does not answer traceroute', dot: 'bg-zinc-600', ring: 'border-dashed border-zinc-700', text: 'text-zinc-500' },
};

export function formatLoss(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return `${v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)}%`;
}

/** A compact glyph of the route: one dot per hop, the last one marking whether the target answered. */
export function HopStrip({ hops, reached, className }: { hops: PathHop[]; reached: boolean | null; className?: string }) {
  if (hops.length === 0) return <span className="text-xs text-zinc-600">—</span>;
  const shown = hops.length > 24 ? [...hops.slice(0, 11), null, ...hops.slice(-12)] : hops;
  return (
    <div className={clsx('flex items-center', className)} aria-label={`${hops.length} hops`}>
      {shown.map((h, i) => {
        const last = i === shown.length - 1;
        if (!h) return <span key="gap" className="mx-0.5 text-[10px] leading-none text-zinc-600">…</span>;
        const tone = last && reached === false ? 'lost' : hopTone(h);
        return (
          <span key={h.ttl} className="flex items-center">
            {i > 0 && <span className="h-px w-1.5 bg-zinc-700" />}
            <span
              title={`${h.ttl}. ${h.name ?? h.ip ?? '*'}${h.rttMs !== null ? ` · ${formatLatency(h.rttMs)}` : ''}${h.lossPct ? ` · ${formatLoss(h.lossPct)} loss` : ''}`}
              className={clsx('block rounded-full', HOP_TONE_META[tone].dot, last ? 'size-2.5 ring-2 ring-zinc-950' : 'size-1.5', last && reached && 'ring-emerald-500/30')}
            />
          </span>
        );
      })}
    </div>
  );
}

const reachedOf = (t: PathTest): boolean | null => (t.status === 'reachable' ? true : t.status === 'unreachable' ? false : null);

// ---------------------------------------------------------------- list page

export default function PathsPage() {
  useDocumentTitle('Path tests');
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [find, setFind] = useState('');
  const tests = usePathTests();
  const creating = params.get('new') === '1';
  const closeNew = () =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.delete('new');
        return p;
      },
      { replace: true },
    );

  const all = tests.data ?? [];
  const needle = find.trim().toLowerCase();
  const rows = all.filter((t) => !needle || t.name.toLowerCase().includes(needle) || t.target.toLowerCase().includes(needle));
  const unsupported = all.some((t) => t.status === 'unsupported');
  const newButton = canWrite && (
    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setParams({ new: '1' })}>
      New path test
    </Button>
  );

  return (
    <>
      <PageHeader
        icon={<Route />}
        title="Path tests"
        description="Scheduled traceroutes to the hosts that matter: latency and loss at every hop, route changes, and a page when the host stops answering."
        actions={newButton}
      />
      <NetworkNav />
      {unsupported && (
        <Banner tone="amber" icon={<TriangleAlert />}>
          <span className="font-medium text-amber-100">The traceroute program is missing where some path tests run.</span> Install it on that runner (for example{' '}
          <code className="rounded bg-zinc-900 px-1 font-mono text-xs">apt install traceroute</code>) and the tests run on their next schedule.
        </Banner>
      )}
      {tests.isLoading ? (
        <LoadingState label="Loading path tests…" />
      ) : tests.error && !tests.data ? (
        <ErrorState error={tests.error} onRetry={() => void tests.refetch()} />
      ) : all.length === 0 ? (
        <EmptyState
          icon={<Route />}
          title="Trace the paths that matter"
          description="A path test runs traceroute to a host on a schedule, records latency and loss at every hop, flags route changes and pages a service when the host stops answering."
          action={newButton}
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-2.5">
            <span className="text-xs text-zinc-500">
              {all.length} test{all.length === 1 ? '' : 's'} · {all.filter((t) => t.status === 'reachable').length} reachable
            </span>
            <SearchInput value={find} onChange={setFind} placeholder="Filter by name or target…" className="sm:w-64" />
          </div>
          {rows.length === 0 ? (
            <EmptyState compact icon={<Route />} title="No path tests match" />
          ) : (
            <Table>
              <THead>
                <TH>Path test</TH>
                <TH>Status</TH>
                <TH>Route</TH>
                <TH className="text-right">Latency</TH>
                <TH className="text-right">Loss</TH>
                <TH>Route changed</TH>
                <TH>Last run</TH>
              </THead>
              <tbody>
                {rows.map((t) => (
                  <TR key={t.id} onClick={() => navigate(pathTestPath(t.id))}>
                    <TD>
                      <div className="flex items-center gap-2.5">
                        <Dot className={PATH_STATUS_META[t.status].dot} pulse={t.status === 'unreachable'} />
                        <div className="min-w-0">
                          <div className="truncate font-medium text-zinc-100">{t.name}</div>
                          <div className="font-mono text-[11px] text-zinc-500">
                            {t.target} · every {formatInterval(t.intervalSeconds)}
                            <LocationTag id={t.locationId} className="ml-1.5 align-bottom" />
                          </div>
                        </div>
                      </div>
                    </TD>
                    <TD>
                      <PathStatusBadge status={t.status} />
                    </TD>
                    <TD>
                      <div className="flex items-center gap-2">
                        <HopStrip hops={t.lastHops} reached={reachedOf(t)} />
                        {t.lastHopCount !== null && <span className="tabular text-[11px] text-zinc-500">{t.lastHopCount} hops</span>}
                      </div>
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-200">{formatLatency(t.lastLatencyMs)}</TD>
                    <TD className={clsx('tabular text-right text-xs', (t.lastLossPct ?? 0) > 0 ? 'text-amber-300' : 'text-zinc-400')}>{formatLoss(t.lastLossPct)}</TD>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={t.lastChangeAt} fallback="No change seen" />
                    </TD>
                    <TD className="max-w-64 text-xs text-zinc-400">
                      <RelativeTime value={t.lastRunAt} fallback={t.enabled ? 'Not yet' : 'Paused'} />
                      {t.lastError && t.status !== 'reachable' && <div className="truncate text-[11px] text-rose-300/80">{t.lastError}</div>}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      )}
      <PathFormModal open={creating} onClose={closeNew} onSaved={(t) => navigate(pathTestPath(t.id))} />
    </>
  );
}

// ---------------------------------------------------------------- create / edit

const INTERVALS = [60, 300, 600, 900, 1800, 3600, 21_600, 86_400];

interface PathForm {
  name: string;
  target: string;
  locationId: string | null;
  maxHops: number | null;
  intervalSeconds: number;
  serviceId: string;
  severity: Severity;
  tags: Record<string, string>;
}

export function PathFormModal({ open, ...rest }: { open: boolean; test?: PathTest | null; onClose: () => void; onSaved?: (t: PathTest) => void }) {
  if (!open) return null;
  return <PathFormDialog {...rest} />;
}

function PathFormDialog({ test = null, onClose, onSaved }: { test?: PathTest | null; onClose: () => void; onSaved?: (t: PathTest) => void }) {
  const [form, setForm] = useState<PathForm>(() => ({
    name: test?.name ?? '',
    target: test?.target ?? '',
    locationId: test?.locationId ?? null,
    maxHops: test?.maxHops ?? 20,
    intervalSeconds: test?.intervalSeconds ?? 300,
    serviceId: test?.serviceId ?? '',
    severity: (test?.severity as Severity | undefined) ?? 'high',
    tags: test?.tags ?? {},
  }));
  const [touched, setTouched] = useState(false);
  const services = useServices();
  const create = useCreatePath((t) => {
    onClose();
    onSaved?.(t);
  });
  const save = useUpdatePath(test?.id ?? '', onClose);
  const set = <K extends keyof PathForm>(k: K, v: PathForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const target = form.target.trim();
  const name = form.name.trim() || target;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!target) return;
    const body: PathInput = {
      name,
      target,
      locationId: form.locationId,
      maxHops: form.maxHops ?? 20,
      intervalSeconds: form.intervalSeconds,
      serviceId: form.serviceId || null,
      severity: form.severity,
      tags: form.tags,
    };
    if (test) save.mutate(body);
    else create.mutate(body);
  };

  const intervals = INTERVALS.includes(form.intervalSeconds) ? INTERVALS : [...INTERVALS, form.intervalSeconds].sort((a, b) => a - b);
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Route />}
      title={test ? `Edit ${test.name}` : 'New path test'}
      description="Runs traceroute to the target on a schedule and records every hop."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="network-path-form" loading={create.isPending || save.isPending}>
            {test ? 'Save path test' : 'Create path test'}
          </Button>
        </>
      }
    >
      <form id="network-path-form" onSubmit={submit} className="space-y-4">
        <Field label="Target" required hint="Hostname or IP address to trace to" error={touched && !target ? 'Enter a target' : undefined}>
          <Input value={form.target} onChange={(e) => set('target', e.target.value)} placeholder="api.stripe.com" mono autoComplete="off" spellCheck={false} autoFocus={!test} />
        </Field>
        <Field label="Name" hint="Defaults to the target">
          <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder={target || 'Stripe API'} />
        </Field>
        <LocationField value={form.locationId} onChange={(v) => set('locationId', v)} />
        <FormGrid>
          <Field label="Run every">
            <Select
              value={String(form.intervalSeconds)}
              onChange={(e) => set('intervalSeconds', Number(e.target.value))}
              options={intervals.map((s) => ({ value: String(s), label: s === 60 ? 'Every minute' : `Every ${formatInterval(s)}` }))}
            />
          </Field>
          <Field label="Max hops">
            <NumberInput value={form.maxHops} onChange={(v) => set('maxHops', v)} min={1} max={64} />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Page service" hint="Paged after 3 runs in a row cannot reach the target">
            <Select
              value={form.serviceId}
              onChange={(e) => set('serviceId', e.target.value)}
              options={[{ value: '', label: 'No paging' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <Field label="Severity">
            <Select value={form.severity} onChange={(e) => set('severity', e.target.value as Severity)} options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} />
          </Field>
        </FormGrid>
        <Field label="Tags" hint="Added to the path metrics">
          <KeyValueEditor value={form.tags} onChange={(v) => set('tags', v)} keyPlaceholder="team" valuePlaceholder="payments" />
        </Field>
      </form>
    </Modal>
  );
}
