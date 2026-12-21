import type { ScrapePreview, ScrapeTarget, ScrapeTargetInput } from '@shared/intake';
import { SCRAPE_LIMITS, SECRET_MASK } from '@shared/intake';
import { clsx } from 'clsx';
import { CircleCheck, CircleX, FlaskConical, Info, Pencil, Plus, Radar, RefreshCw, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, SearchInput, SegmentedControl, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, Card, IconButton, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, formatInterval, formatMs, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { intakeApi, useScrapeTargets } from './api';

type Health = 'up' | 'warning' | 'down' | 'pending' | 'paused';

const HEALTH: Record<Health, { label: string; tone: BadgeTone; dot: string }> = {
  up: { label: 'Up', tone: 'emerald', dot: 'bg-emerald-400' },
  warning: { label: 'Warning', tone: 'amber', dot: 'bg-amber-400' },
  down: { label: 'Down', tone: 'rose', dot: 'bg-rose-400' },
  pending: { label: 'Pending', tone: 'sky', dot: 'bg-sky-400' },
  paused: { label: 'Paused', tone: 'neutral', dot: 'bg-zinc-500' },
};

function healthOf(t: ScrapeTarget): Health {
  if (!t.enabled) return 'paused';
  if (!t.lastStatus) return 'pending';
  if (t.lastStatus === 'error') return 'down';
  return t.lastError ? 'warning' : 'up';
}

function HealthBadge({ target }: { target: ScrapeTarget }) {
  const h = HEALTH[healthOf(target)];
  return (
    <Badge tone={h.tone}>
      <span className={clsx('size-1.5 rounded-full', h.dot)} />
      {h.label}
    </Badge>
  );
}

type Filter = 'all' | 'up' | 'failing' | 'paused';

const FILTERS: Record<Filter, (h: Health) => boolean> = {
  all: () => true,
  up: (h) => h === 'up',
  failing: (h) => h === 'down' || h === 'warning',
  paused: (h) => h === 'paused',
};

/** Mirrors the server's `instance` label: host:port with the scheme's default port filled in. */
function instanceOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return '';
  }
}

export default function ScrapeTargets() {
  useDocumentTitle('Scrape targets · Data sources');
  const targets = useScrapeTargets();
  const isAdmin = useCan('admin');
  const [open, setOpen] = useState<{ id: string | null; target?: ScrapeTarget } | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const list = useMemo(() => targets.data ?? [], [targets.data]);
  const counts = useMemo(() => {
    const c: Record<Health, number> = { up: 0, warning: 0, down: 0, pending: 0, paused: 0 };
    for (const t of list) c[healthOf(t)]++;
    return c;
  }, [list]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return list.filter(
      (t) =>
        FILTERS[filter](healthOf(t)) &&
        (!q || t.name.toLowerCase().includes(q) || t.url.toLowerCase().includes(q) || Object.entries(t.tags).some(([k, v]) => `${k}:${v}`.toLowerCase().includes(q))),
    );
  }, [list, query, filter]);
  const openTarget = open?.id ? (list.find((t) => t.id === open.id) ?? open.target ?? null) : null;
  const addButton = isAdmin ? (
    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setOpen({ id: null })}>
      Add target
    </Button>
  ) : undefined;

  const drawer = open && (open.id === null || openTarget) && (
    <TargetDrawer key={open.id ?? 'new'} target={openTarget} onClose={() => setOpen(null)} onCreated={(t) => setOpen({ id: t.id, target: t })} />
  );

  if (targets.isLoading)
    return (
      <Card>
        <LoadingState label="Loading scrape targets…" />
      </Card>
    );
  if (targets.error)
    return (
      <Card>
        <ErrorState error={targets.error} onRetry={() => void targets.refetch()} />
      </Card>
    );
  if (!list.length)
    return (
      <Card>
        {drawer}
        <EmptyState
          icon={<Radar />}
          title="No scrape targets yet"
          description="Opsvorn pulls Prometheus and OpenMetrics endpoints — node_exporter, kube-state-metrics or your service's /metrics route — on a schedule. No agent required."
          action={
            isAdmin ? (
              <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setOpen({ id: null })}>
                Add scrape target
              </Button>
            ) : undefined
          }
        />
      </Card>
    );

  const enabled = list.filter((t) => t.enabled);
  const perMinute = enabled.reduce((n, t) => n + ((t.lastSampleCount ?? 0) * 60) / t.intervalSeconds, 0);
  const failing = counts.down + counts.warning;

  return (
    <div className="flex flex-col gap-4">
      {drawer}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Targets" value={enabled.length} sub={`${list.length} configured${counts.paused ? ` · ${counts.paused} paused` : ''}`} icon={<Radar />} />
        <Stat label="Up" value={counts.up} tone={counts.up ? 'emerald' : 'neutral'} sub={counts.pending ? `${counts.pending} waiting for a first scrape` : 'Last scrape succeeded'} />
        <Stat
          label="Failing"
          value={failing}
          tone={counts.down ? 'rose' : counts.warning ? 'amber' : 'neutral'}
          sub={failing ? `${counts.down} down · ${pluralize(counts.warning, 'warning')}` : 'No scrape errors'}
        />
        <Stat label="Samples / minute" value={formatCompact(perMinute)} sub="Across enabled targets" />
      </div>
      <SectionCard
        title="Scrape targets"
        icon={<Radar />}
        description="Prometheus text and OpenMetrics endpoints Opsvorn scrapes on a schedule. Click a target for details."
        actions={addButton}
        bodyClassName=""
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/70 px-4 py-2.5">
          <SegmentedControl
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All', count: list.length },
              { value: 'up', label: 'Up', count: counts.up },
              { value: 'failing', label: 'Failing', count: failing },
              { value: 'paused', label: 'Paused', count: counts.paused },
            ]}
          />
          <SearchInput value={query} onChange={setQuery} placeholder="Filter by name, URL or tag…" />
        </div>
        {!shown.length ? (
          <EmptyState compact title="No matching targets" description="Try another filter or search." />
        ) : (
          <Table>
            <THead>
              <TH className="w-24">Status</TH>
              <TH>Target</TH>
              <TH className="hidden xl:table-cell">Tags</TH>
              <TH>Interval</TH>
              <TH>Last scrape</TH>
              <TH className="text-right">Duration</TH>
              <TH className="text-right">Samples</TH>
              <TH className="w-20" />
            </THead>
            <tbody>
              {shown.map((t) => (
                <TargetRow key={t.id} target={t} onOpen={() => setOpen({ id: t.id, target: t })} />
              ))}
            </tbody>
          </Table>
        )}
        <div className="flex items-start gap-2 border-t border-zinc-800/70 px-4 py-2.5 text-[11px] leading-relaxed text-zinc-500">
          <Info className="mt-px size-3.5 shrink-0" />
          <span>
            Every series gets <code className="font-mono text-zinc-400">job</code> and <code className="font-mono text-zinc-400">instance</code> tags. Counters and
            histograms are stored as per-scrape deltas, and each scrape records <code className="font-mono text-zinc-400">up</code>,{' '}
            <code className="font-mono text-zinc-400">scrape_duration_seconds</code> and <code className="font-mono text-zinc-400">scrape_samples_scraped</code>.
          </span>
        </div>
      </SectionCard>
    </div>
  );
}

function useScrapeNow() {
  return useAction((t: ScrapeTarget) => intakeApi.scrapeNow(t.id), {
    invalidate: ['scrape-targets', 'telemetry-sources'],
    onSuccess: (r) => {
      if (r.lastStatus === 'error') toast.error(`${r.name}: scrape failed`, { description: r.lastError ?? undefined });
      else toast.success(`${r.name}: scraped ${formatNumber(r.lastSampleCount ?? 0)} samples`, { description: r.lastError ?? undefined });
    },
  });
}

function TargetRow({ target: t, onOpen }: { target: ScrapeTarget; onOpen: () => void }) {
  const isAdmin = useCan('admin');
  const canScrape = useCan('responder');
  const scrape = useScrapeNow();
  const remove = useDeleteTarget();
  const tags = Object.entries(t.tags);
  return (
    <TR onClick={onOpen}>
      <TD>
        <HealthBadge target={t} />
      </TD>
      <TD className="w-full max-w-0">
        <div className="truncate font-medium text-zinc-100">{t.name}</div>
        <div className="truncate font-mono text-[11px] text-zinc-500">{t.url}</div>
        {t.lastError && (
          <div className={clsx('mt-0.5 truncate text-[11px]', t.lastStatus === 'error' ? 'text-rose-300' : 'text-amber-300')} title={t.lastError}>
            {t.lastError}
          </div>
        )}
      </TD>
      <TD className="hidden xl:table-cell">
        <div className="flex max-w-64 flex-wrap gap-1">
          {tags.slice(0, 3).map(([k, v]) => (
            <Badge key={k} className="font-mono">
              {k}:{v}
            </Badge>
          ))}
          {tags.length > 3 && <Badge tone="slate">+{tags.length - 3}</Badge>}
          {!tags.length && <span className="text-xs text-zinc-600">—</span>}
        </div>
      </TD>
      <TD className="tabular text-xs text-zinc-400">{formatInterval(t.intervalSeconds)}</TD>
      <TD className="text-xs text-zinc-400">
        <RelativeTime value={t.lastScrapeAt} fallback="Never" />
      </TD>
      <TD className="tabular text-right text-xs text-zinc-400">{formatMs(t.lastDurationMs)}</TD>
      <TD className="tabular text-right text-xs text-zinc-300">{t.lastSampleCount === null ? '—' : formatNumber(t.lastSampleCount)}</TD>
      <TD onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-end gap-0.5">
          {canScrape && (
            <IconButton label="Scrape now" size="sm" disabled={scrape.isPending} onClick={() => scrape.mutate(t)}>
              <RefreshCw className={clsx(scrape.isPending && 'animate-spin')} />
            </IconButton>
          )}
          {isAdmin && (
            <>
              <IconButton label="Edit" size="sm" onClick={onOpen}>
                <Pencil />
              </IconButton>
              <IconButton label="Delete" size="sm" onClick={() => remove(t)}>
                <Trash2 />
              </IconButton>
            </>
          )}
        </div>
      </TD>
    </TR>
  );
}

function useDeleteTarget(onDeleted?: () => void) {
  const del = useAction((t: ScrapeTarget) => intakeApi.deleteScrapeTarget(t.id), {
    invalidate: ['scrape-targets'],
    success: (_d, t) => `${t.name} deleted`,
    onSuccess: () => onDeleted?.(),
  });
  return async (t: ScrapeTarget) => {
    if (
      await confirmDialog({
        title: `Delete ${t.name}?`,
        message: 'Opsvorn stops scraping this endpoint. Metrics already collected are kept until they age out of retention.',
        confirmLabel: 'Delete target',
        danger: true,
      })
    )
      del.mutate(t);
  };
}

// ------------------------------------------------------------------ editor

interface Draft {
  name: string;
  url: string;
  enabled: boolean;
  intervalSeconds: number | null;
  timeoutMs: number | null;
  metricPrefix: string;
  tags: Record<string, string>;
  headers: Record<string, string>;
}

/** Mirrors the server: a prefix ending in `.`, `_` or `:` is used as-is, otherwise a `.` separates it. */
function prefixedName(prefix: string, name: string): string {
  return /[._:]$/.test(prefix) ? prefix + name : `${prefix}.${name}`;
}

const NEW_DRAFT: Draft = { name: '', url: '', enabled: true, intervalSeconds: 30, timeoutMs: 10_000, metricPrefix: '', tags: {}, headers: {} };

function draftOf(t: ScrapeTarget | null): Draft {
  if (!t) return NEW_DRAFT;
  return {
    name: t.name,
    url: t.url,
    enabled: t.enabled,
    intervalSeconds: t.intervalSeconds,
    timeoutMs: t.timeoutMs,
    metricPrefix: t.metricPrefix ?? '',
    tags: t.tags,
    headers: t.headers,
  };
}

function inputOf(d: Draft): ScrapeTargetInput {
  return {
    name: d.name.trim(),
    url: d.url.trim(),
    enabled: d.enabled,
    intervalSeconds: d.intervalSeconds ?? NEW_DRAFT.intervalSeconds!,
    timeoutMs: d.timeoutMs ?? NEW_DRAFT.timeoutMs!,
    metricPrefix: d.metricPrefix.trim() || null,
    tags: d.tags,
    headers: d.headers,
  };
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
const METRIC_PREFIX = /^(?:[a-zA-Z_:][a-zA-Z0-9_:.]*)?$/;

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function validate(d: Draft): Partial<Record<keyof Draft, string>> {
  const e: Partial<Record<keyof Draft, string>> = {};
  if (!d.name.trim()) e.name = 'Name is required';
  if (!d.url.trim()) e.url = 'URL is required';
  else if (!isHttpUrl(d.url.trim())) e.url = 'Enter an http:// or https:// URL';
  const [imin, imax] = SCRAPE_LIMITS.intervalSeconds;
  if (d.intervalSeconds === null || !Number.isInteger(d.intervalSeconds) || d.intervalSeconds < imin || d.intervalSeconds > imax)
    e.intervalSeconds = `Between ${imin} and ${imax} seconds`;
  const [tmin, tmax] = SCRAPE_LIMITS.timeoutMs;
  if (d.timeoutMs === null || !Number.isInteger(d.timeoutMs) || d.timeoutMs < tmin || d.timeoutMs > tmax) e.timeoutMs = `Between ${tmin} and ${tmax} ms`;
  if (!METRIC_PREFIX.test(d.metricPrefix.trim())) e.metricPrefix = 'Letters, digits, _ : and . only, not starting with a digit';
  const badHeader = Object.keys(d.headers).find((k) => !HEADER_NAME.test(k));
  if (badHeader) e.headers = `“${badHeader}” is not a valid header name`;
  return e;
}

function TargetDrawer({ target, onClose, onCreated }: { target: ScrapeTarget | null; onClose: () => void; onCreated: (t: ScrapeTarget) => void }) {
  const isAdmin = useCan('admin');
  const canScrape = useCan('responder');
  const [draft, setDraft] = useState<Draft>(() => draftOf(target));
  const [showErrors, setShowErrors] = useState(false);
  const [preview, setPreview] = useState<ScrapePreview | null>(null);
  const errors = validate(draft);
  const valid = Object.keys(errors).length === 0;
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const scrape = useScrapeNow();
  const remove = useDeleteTarget(onClose);
  const qc = useQueryClient();
  const save = useAction(() => (target ? intakeApi.updateScrapeTarget(target.id, inputOf(draft)) : intakeApi.createScrapeTarget(inputOf(draft))), {
    invalidate: ['scrape-targets'],
    success: target ? 'Scrape target saved' : 'Scrape target added — the first scrape runs in a few seconds',
    onSuccess: (t) => {
      // Saving schedules an immediate scrape; pick up its result without waiting for the next poll.
      setTimeout(() => void qc.invalidateQueries({ queryKey: ['scrape-targets'] }), 2500);
      if (target) onClose();
      else onCreated(t);
    },
  });
  const test = useAction(
    () => {
      const input = inputOf(draft);
      return intakeApi.testScrape({ url: input.url, headers: input.headers, timeoutMs: input.timeoutMs, intervalSeconds: input.intervalSeconds, id: target?.id });
    },
    { onSuccess: setPreview },
  );
  const submit = () => {
    setShowErrors(true);
    if (valid) save.mutate();
  };
  const err = (k: keyof Draft) => (showErrors ? errors[k] : undefined);
  const timeoutCapped = draft.intervalSeconds !== null && draft.timeoutMs !== null && draft.timeoutMs > draft.intervalSeconds * 1000;
  const hasMasked = Object.values(draft.headers).includes(SECRET_MASK);

  const footer = isAdmin ? (
    <>
      {target && (
        <Button variant="ghost" className="mr-auto text-rose-300 hover:text-rose-200" icon={<Trash2 />} onClick={() => void remove(target)}>
          Delete
        </Button>
      )}
      <Button icon={<FlaskConical />} loading={test.isPending} disabled={Boolean(errors.url || errors.headers || errors.timeoutMs)} onClick={() => test.mutate()}>
        Test scrape
      </Button>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" loading={save.isPending} onClick={submit}>
        {target ? 'Save changes' : 'Add target'}
      </Button>
    </>
  ) : (
    <>
      {target && canScrape && (
        <Button icon={<RefreshCw />} loading={scrape.isPending} onClick={() => scrape.mutate(target)}>
          Scrape now
        </Button>
      )}
      <Button variant="primary" onClick={onClose}>
        Close
      </Button>
    </>
  );

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={target ? target.name : 'Add scrape target'}
      description={target ? <span className="font-mono">{target.url}</span> : 'Scrape a Prometheus or OpenMetrics endpoint on a schedule.'}
      footer={footer}
    >
      {target && <TargetHealth target={target} onScrape={canScrape && isAdmin ? () => scrape.mutate(target) : undefined} scraping={scrape.isPending} />}
      {isAdmin ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <FormGrid>
            <Field label="Name" required htmlFor="scrape-name" error={err('name')} hint="Becomes the job tag on every series.">
              <Input id="scrape-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="node-exporter" maxLength={100} />
            </Field>
            <Field label="Status" hint="Paused targets keep their settings but are not scraped.">
              <div className="flex h-8 items-center">
                <Toggle checked={draft.enabled} onChange={(v) => set({ enabled: v })} label={draft.enabled ? 'Scraping enabled' : 'Paused'} />
              </div>
            </Field>
          </FormGrid>
          <Field
            label="URL"
            required
            htmlFor="scrape-url"
            error={err('url')}
            hint={
              <>
                Full URL of the metrics endpoint, e.g. <code className="font-mono text-zinc-400">http://10.0.0.12:9100/metrics</code>. Credentials in the URL (
                <code className="font-mono text-zinc-400">user:pass@</code>) are moved into an encrypted Authorization header.
              </>
            }
          >
            <Input id="scrape-url" mono value={draft.url} onChange={(e) => set({ url: e.target.value })} placeholder="http://host:9100/metrics" maxLength={2000} />
          </Field>
          <FormGrid cols={3}>
            <Field label="Interval" htmlFor="scrape-interval" error={err('intervalSeconds')} hint={draft.intervalSeconds ? `Every ${formatInterval(draft.intervalSeconds)}` : undefined}>
              <NumberInput
                id="scrape-interval"
                value={draft.intervalSeconds}
                onChange={(v) => set({ intervalSeconds: v })}
                min={SCRAPE_LIMITS.intervalSeconds[0]}
                max={SCRAPE_LIMITS.intervalSeconds[1]}
                step={5}
                suffix="sec"
              />
            </Field>
            <Field
              label="Timeout"
              htmlFor="scrape-timeout"
              error={err('timeoutMs')}
              hint={timeoutCapped ? <span className="text-amber-300">Capped at the interval ({formatInterval(draft.intervalSeconds!)})</span> : 'Per request'}
            >
              <NumberInput
                id="scrape-timeout"
                value={draft.timeoutMs}
                onChange={(v) => set({ timeoutMs: v })}
                min={SCRAPE_LIMITS.timeoutMs[0]}
                max={SCRAPE_LIMITS.timeoutMs[1]}
                step={500}
                suffix="ms"
              />
            </Field>
            <Field label="Metric prefix" htmlFor="scrape-prefix" error={err('metricPrefix')} hint={draft.metricPrefix.trim() ? `e.g. ${prefixedName(draft.metricPrefix.trim(), 'http_requests_total')}` : 'Optional'}>
              <Input id="scrape-prefix" mono value={draft.metricPrefix} onChange={(e) => set({ metricPrefix: e.target.value })} placeholder="billing" maxLength={100} />
            </Field>
          </FormGrid>
          <Field
            label="Tags"
            hint={
              <>
                Added to every series, e.g. <code className="font-mono text-zinc-400">env</code> = <code className="font-mono text-zinc-400">production</code>. A{' '}
                <code className="font-mono text-zinc-400">host</code> tag also sets the series host.
              </>
            }
          >
            <KeyValueEditor value={draft.tags} onChange={(tags) => set({ tags })} keyPlaceholder="Tag" valuePlaceholder="Value" addLabel="Add tag" />
          </Field>
          <Field
            label="Request headers"
            error={err('headers')}
            hint={
              hasMasked
                ? 'Masked values are kept unless you replace them. Authorization, cookie, token and key headers are encrypted at rest.'
                : 'Sent with every scrape. Authorization, cookie, token and key headers are encrypted at rest and masked afterwards.'
            }
          >
            <KeyValueEditor value={draft.headers} onChange={(headers) => set({ headers })} keyPlaceholder="Header" valuePlaceholder="Value" addLabel="Add header" />
          </Field>
          <button type="submit" hidden />
        </form>
      ) : (
        target && <TargetSummary target={target} />
      )}
      {preview && <PreviewPanel preview={preview} onClose={() => setPreview(null)} />}
    </Drawer>
  );
}

function MiniStat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 bg-zinc-950/60 px-3 py-2.5">
      <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular mt-1 truncate text-[13px] text-zinc-100">{children}</div>
    </div>
  );
}

function TargetHealth({ target, onScrape, scraping }: { target: ScrapeTarget; onScrape?: () => void; scraping: boolean }) {
  const health = healthOf(target);
  const instance = instanceOf(target.url);
  return (
    <div className="mb-6 overflow-hidden rounded-lg border border-zinc-800">
      <div className="grid grid-cols-2 gap-px bg-zinc-800 sm:grid-cols-4">
        <MiniStat label="Status">
          <HealthBadge target={target} />
        </MiniStat>
        <MiniStat label="Last scrape">
          <RelativeTime value={target.lastScrapeAt} fallback="Never" />
        </MiniStat>
        <MiniStat label="Duration">{formatMs(target.lastDurationMs)}</MiniStat>
        <MiniStat label="Samples">{target.lastSampleCount === null ? '—' : formatNumber(target.lastSampleCount)}</MiniStat>
      </div>
      {target.lastError && (
        <div
          className={clsx(
            'border-t px-3 py-2 font-mono text-[11px] break-words',
            health === 'down' ? 'border-rose-500/20 bg-rose-500/[0.07] text-rose-200' : 'border-amber-500/20 bg-amber-500/[0.06] text-amber-200',
          )}
        >
          {target.lastError}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-950/30 px-3 py-2 text-[11px] text-zinc-500">
        <span className="min-w-0 truncate font-mono">
          job=<span className="text-zinc-300">&quot;{target.name}&quot;</span> instance=<span className="text-zinc-300">&quot;{instance}&quot;</span>
        </span>
        <span className="flex items-center gap-2">
          {target.enabled && target.nextScrapeAt && (
            <span>
              Next <RelativeTime value={target.nextScrapeAt} />
            </span>
          )}
          {onScrape && (
            <Button size="xs" variant="subtle" icon={<RefreshCw className={clsx(scraping && 'animate-spin')} />} disabled={scraping} onClick={onScrape}>
              Scrape now
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

function TargetSummary({ target }: { target: ScrapeTarget }) {
  const tags = Object.entries(target.tags);
  const headers = Object.entries(target.headers);
  return (
    <DescriptionList
      items={[
        ['URL', <span className="font-mono text-xs break-all">{target.url}</span>],
        ['Interval', `Every ${formatInterval(target.intervalSeconds)}`],
        ['Timeout', formatMs(target.timeoutMs)],
        ['Metric prefix', target.metricPrefix ? <span className="font-mono text-xs">{target.metricPrefix}</span> : '—'],
        [
          'Tags',
          tags.length ? (
            <span className="flex flex-wrap gap-1">
              {tags.map(([k, v]) => (
                <Badge key={k} className="font-mono">
                  {k}:{v}
                </Badge>
              ))}
            </span>
          ) : (
            '—'
          ),
        ],
        ['Headers', headers.length ? <span className="font-mono text-xs whitespace-pre-line">{headers.map(([k, v]) => `${k}: ${v}`).join('\n')}</span> : '—'],
      ]}
    />
  );
}

const TYPE_TONES: Record<string, BadgeTone> = { counter: 'sky', gauge: 'emerald', histogram: 'violet', gaugehistogram: 'violet', summary: 'orange', info: 'slate', stateset: 'slate' };

function SampleLabels({ labels }: { labels: Record<string, string> }) {
  const entries = Object.entries(labels);
  if (!entries.length) return null;
  return (
    <span className="text-zinc-500">
      {'{'}
      {entries.map(([k, v], i) => (
        <span key={k}>
          {i > 0 && ', '}
          <span className="text-sky-300/90">{k}</span>=<span className="text-amber-200/90">&quot;{v}&quot;</span>
        </span>
      ))}
      {'}'}
    </span>
  );
}

function PreviewPanel({ preview, onClose }: { preview: ScrapePreview; onClose: () => void }) {
  return (
    <div className="mt-6 overflow-hidden rounded-lg border border-zinc-800">
      <div className={clsx('flex items-start gap-2.5 px-3 py-2.5 text-xs', preview.ok ? 'bg-emerald-500/[0.07]' : 'bg-rose-500/[0.07]')}>
        {preview.ok ? <CircleCheck className="mt-px size-4 shrink-0 text-emerald-400" /> : <CircleX className="mt-px size-4 shrink-0 text-rose-400" />}
        <div className="min-w-0 flex-1">
          <div className="font-medium text-zinc-100">
            {preview.ok
              ? `Test scrape found ${formatNumber(preview.sampleCount)} samples in ${pluralize(preview.familyCount, 'metric family', 'metric families')}`
              : 'Test scrape failed'}
          </div>
          {preview.error && <div className="mt-0.5 break-words text-rose-300">{preview.error}</div>}
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-zinc-500">
            {preview.statusCode !== null && <span>HTTP {preview.statusCode}</span>}
            <span>{formatMs(preview.durationMs)}</span>
            {preview.bytes > 0 && <span>{formatBytes(preview.bytes)}</span>}
            {preview.contentType && <span className="font-mono">{preview.contentType}</span>}
            <span>Nothing was stored</span>
          </div>
        </div>
        <button type="button" onClick={onClose} className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-200">
          Dismiss
        </button>
      </div>
      {preview.warnings.length > 0 && (
        <ul className="flex flex-col gap-0.5 border-t border-amber-500/20 bg-amber-500/[0.05] px-3 py-2 font-mono text-[11px] text-amber-200/90">
          {preview.warnings.map((w, i) => (
            <li key={i} className="break-words">
              {w}
            </li>
          ))}
        </ul>
      )}
      {preview.samples.length > 0 && (
        <div className="max-h-96 overflow-auto border-t border-zinc-800">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-zinc-900 text-[10px] tracking-wide text-zinc-500 uppercase">
              <tr>
                <th className="px-3 py-1.5 font-medium">Series</th>
                <th className="px-3 py-1.5 font-medium">Type</th>
                <th className="px-3 py-1.5 text-right font-medium">Value</th>
              </tr>
            </thead>
            <tbody className="font-mono text-[11px]">
              {preview.samples.map((s, i) => (
                <tr key={i} className="border-t border-zinc-800/60 align-top">
                  <td className="px-3 py-1.5 break-all text-zinc-200">
                    {s.name}
                    <SampleLabels labels={s.labels} />
                  </td>
                  <td className="px-3 py-1.5">
                    <Badge tone={TYPE_TONES[s.type] ?? 'neutral'}>{s.type}</Badge>
                  </td>
                  <td className="tabular px-3 py-1.5 text-right text-zinc-100">{s.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.sampleCount > preview.samples.length && (
            <div className="border-t border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-500">
              Showing the first {preview.samples.length} of {formatNumber(preview.sampleCount)} samples.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
